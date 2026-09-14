const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createDefaultProcessControl } = require("./platform-process-control.cjs");

const TASK_SCHEMA_VERSION = 1;
const TASK_TYPES = new Set(["preview", "detection", "ball-tracking", "hoop-location", "export"]);
const TASK_STATUSES = new Set(["running", "paused", "completed", "cancelled", "failed"]);

function taskFilePath(userDataPath) {
  return path.join(userDataPath, "tasks", "current.json");
}

function atomicWriteTask(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
  }
}

function readTask(userDataPath) {
  try {
    const task = JSON.parse(fs.readFileSync(taskFilePath(userDataPath), "utf8"));
    if (!task || task.schemaVersion !== TASK_SCHEMA_VERSION || !TASK_TYPES.has(task.type) || !TASK_STATUSES.has(task.status)) return null;
    return task;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return null;
  }
}

function createTaskController(userDataPath, {
  now = () => new Date().toISOString(),
  createId = () => crypto.randomUUID(),
  processControl = createDefaultProcessControl(),
} = {}) {
  let task = readTask(userDataPath);
  let activeProcess = null;
  const stateWaiters = new Set();

  function notifyStateWaiters() {
    for (const waiter of [...stateWaiters]) waiter();
  }

  function persist() {
    if (task) atomicWriteTask(taskFilePath(userDataPath), task);
    notifyStateWaiters();
    return task;
  }

  function update(patch) {
    if (!task) return null;
    task = {
      ...task,
      ...patch,
      updatedAt: now(),
      checkpoint: {
        progress: Number.isFinite(patch.progress) ? patch.progress : task.progress,
        stepIndex: Number.isFinite(patch.stepIndex) ? patch.stepIndex : task.stepIndex,
        updatedAt: now(),
      },
    };
    return persist();
  }

  function create(type, payload, initial = {}) {
    if (!TASK_TYPES.has(type)) throw new Error("不支持的任务类型");
    if (task && ["running", "paused"].includes(task.status)) throw new Error("已有任务正在运行或暂停，请先完成或取消当前任务");
    const timestamp = now();
    task = {
      schemaVersion: TASK_SCHEMA_VERSION,
      id: createId(),
      type,
      status: "running",
      payload,
      result: null,
      error: null,
      retryCount: Number(initial.retryCount || 0),
      recoveryRequired: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      progress: 0,
      stepIndex: 0,
      foundClips: 0,
      elapsedSeconds: 0,
      message: "任务已创建",
      step: initial.step || null,
      steps: initial.steps || [],
      checkpoint: { progress: 0, stepIndex: 0, updatedAt: timestamp },
      ...initial,
    };
    return persist();
  }

  function attachProcess(processHandle) {
    activeProcess = processHandle || null;
    if (activeProcess && task?.status === "paused") {
      if (!processControl.pause(activeProcess)) {
        processControl.terminate(activeProcess);
        activeProcess = null;
        update({ status: "failed", error: "当前平台无法安全暂停此任务", recoveryRequired: false, message: "任务暂停失败" });
      }
    }
  }

  function detachProcess(processHandle) {
    if (!processHandle || activeProcess === processHandle) activeProcess = null;
  }

  function lowerActiveProcessPriority() {
    return processControl.lowerPriority(activeProcess);
  }

  function pause() {
    if (!task || task.status !== "running") return task;
    if (activeProcess && !processControl.pause(activeProcess)) return task;
    return update({ status: "paused", message: "任务已暂停，点击继续后从当前步骤恢复" });
  }

  function resume({ allowWithoutProcess = false } = {}) {
    if (!task || task.status !== "paused") return { task, restartRequired: false };
    if (activeProcess) {
      if (!processControl.resume(activeProcess)) return { task, restartRequired: true };
      return { task: update({ status: "running", recoveryRequired: false, message: "任务已继续" }), restartRequired: false };
    }
    if (allowWithoutProcess && !task.recoveryRequired) {
      return { task: update({ status: "running", recoveryRequired: false, message: "任务已继续" }), restartRequired: false };
    }
    return { task, restartRequired: true };
  }

  function waitUntilRunning(taskId) {
    const ready = () => task?.id !== taskId || task.status !== "paused";
    if (ready()) return Promise.resolve(task?.id === taskId && task.status === "running");
    return new Promise((resolve) => {
      const check = () => {
        if (!ready()) return;
        stateWaiters.delete(check);
        resolve(task?.id === taskId && task.status === "running");
      };
      stateWaiters.add(check);
    });
  }

  function cancel() {
    if (!task || !["running", "paused"].includes(task.status)) return task;
    if (activeProcess) {
      processControl.terminate(activeProcess, { resumeFirst: task.status === "paused" });
    }
    activeProcess = null;
    return update({ status: "cancelled", message: "任务已取消，已完成的项目结果会保留" });
  }

  function complete(result) {
    activeProcess = null;
    return update({ status: "completed", progress: 100, result, error: null, recoveryRequired: false });
  }

  function fail(error) {
    activeProcess = null;
    return update({ status: "failed", error: String(error?.message || error || "未知错误"), recoveryRequired: false });
  }

  function recoverAfterRestart() {
    if (!task || !["running", "paused"].includes(task.status)) return task;
    activeProcess = null;
    return update({ status: "paused", recoveryRequired: true, message: "应用重新启动，任务已停在安全检查点，可点击继续" });
  }

  function interruptAfterRestart() {
    if (!task || !["running", "paused"].includes(task.status)) return task;
    activeProcess = null;
    return update({
      status: "failed",
      recoveryRequired: false,
      interruptionReason: "service-restart",
      error: "本地服务已重新启动，未完成任务需要重新执行",
      message: "本地服务已重新启动，任务已中断，请重新执行",
    });
  }

  function beginRetry() {
    if (!task || !["failed", "cancelled"].includes(task.status)) return null;
    const previous = task;
    return create(previous.type, previous.payload, { retryCount: Number(previous.retryCount || 0) + 1, steps: previous.steps, step: previous.steps?.[0] || previous.step });
  }

  function restartFromSafeCheckpoint() {
    if (!task || task.status !== "paused" || !task.recoveryRequired) return null;
    activeProcess = null;
    return update({ status: "running", progress: 0, stepIndex: 0, recoveryRequired: false, result: null, error: null, message: "正在从安全检查点重新执行任务" });
  }

  return {
    get: () => task,
    create,
    update,
    attachProcess,
    detachProcess,
    lowerActiveProcessPriority,
    pause,
    resume,
    waitUntilRunning,
    cancel,
    complete,
    fail,
    recoverAfterRestart,
    interruptAfterRestart,
    beginRetry,
    restartFromSafeCheckpoint,
    filePath: () => taskFilePath(userDataPath),
  };
}

module.exports = { TASK_SCHEMA_VERSION, taskFilePath, readTask, createTaskController };
