const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createTaskController, readTask } = require("../electron/tasks.cjs");

function temporaryUserData(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-tasks-test-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function controller(context) {
  let tick = 0;
  return createTaskController(temporaryUserData(context), { now: () => `2026-08-25T00:00:0${tick++}.000Z`, createId: () => `task-${tick}` });
}

test("任务创建和进度检查点会持久化", (context) => {
  const tasks = controller(context);
  tasks.create("detection", { projectId: "project-1" }, { steps: [{ id: "frame" }] });
  tasks.update({ progress: 42, stepIndex: 2, message: "正在分析" });
  const stored = readTask(path.dirname(path.dirname(tasks.filePath())));
  assert.equal(stored.progress, 42);
  assert.equal(stored.checkpoint.progress, 42);
  assert.equal(stored.payload.projectId, "project-1");
});

test("篮筐自动定位任务属于可持久化后台任务", (context) => {
  const tasks = controller(context);
  const created = tasks.create("hoop-location", { projectId: "project-1", video: { path: "/tmp/game.mp4" } });
  assert.equal(created.type, "hoop-location");
  assert.equal(readTask(path.dirname(path.dirname(tasks.filePath()))).payload.projectId, "project-1");
});

test("运行中的进程会收到真实暂停、继续和取消信号", (context) => {
  const tasks = controller(context);
  const signals = [];
  const processHandle = { killed: false, kill: (signal) => { signals.push(signal); return true; } };
  tasks.create("export", { outputDirectory: "/tmp" });
  tasks.attachProcess(processHandle);
  assert.equal(tasks.pause().status, "paused");
  assert.deepEqual(signals, ["SIGSTOP"]);
  assert.equal(tasks.resume().task.status, "running");
  assert.deepEqual(signals, ["SIGSTOP", "SIGCONT"]);
  assert.equal(tasks.cancel().status, "cancelled");
  assert.deepEqual(signals, ["SIGSTOP", "SIGCONT", "SIGTERM"]);
});

test("暂停期间新启动的子进程会立即保持暂停", (context) => {
  const tasks = controller(context);
  const firstSignals = [];
  const secondSignals = [];
  tasks.create("detection", {});
  tasks.attachProcess({ kill: (signal) => { firstSignals.push(signal); return true; } });
  tasks.pause();
  tasks.detachProcess();
  tasks.attachProcess({ kill: (signal) => { secondSignals.push(signal); return true; } });
  assert.deepEqual(firstSignals, ["SIGSTOP"]);
  assert.deepEqual(secondSignals, ["SIGSTOP"]);
});

test("任务控制器通过注入的平台能力控制进程，不直接依赖 POSIX 信号", (context) => {
  const calls = [];
  const processControl = {
    pause: (handle) => { calls.push(["pause", handle.pid]); return true; },
    resume: (handle) => { calls.push(["resume", handle.pid]); return true; },
    terminate: (handle, options) => { calls.push(["terminate", handle.pid, options]); return true; },
    lowerPriority: (handle) => { calls.push(["lowerPriority", handle.pid]); return true; },
  };
  const tasks = createTaskController(temporaryUserData(context), { processControl });
  const processHandle = { pid: 42 };
  tasks.create("detection", {});
  tasks.attachProcess(processHandle);
  assert.equal(tasks.lowerActiveProcessPriority(), true);
  tasks.pause();
  assert.equal(tasks.resume().restartRequired, false);
  tasks.pause();
  tasks.cancel();
  assert.deepEqual(calls, [
    ["lowerPriority", 42],
    ["pause", 42],
    ["resume", 42],
    ["pause", 42],
    ["terminate", 42, { resumeFirst: true }],
  ]);
});

test("平台无法暂停活动进程时保持运行状态而不伪造暂停", (context) => {
  const processControl = {
    pause: () => false,
    resume: () => false,
    terminate: () => true,
    lowerPriority: () => false,
  };
  const tasks = createTaskController(temporaryUserData(context), { processControl });
  tasks.create("detection", {});
  tasks.attachProcess({ pid: 7 });
  assert.equal(tasks.pause().status, "running");
  assert.equal(tasks.resume().restartRequired, false);
});

test("无活动子进程的实时任务可在安全边界暂停并等待继续", async (context) => {
  const tasks = controller(context);
  const task = tasks.create("detection", {});
  assert.equal(tasks.pause().status, "paused");
  let settled = false;
  const waiting = tasks.waitUntilRunning(task.id).then(value => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(tasks.resume({ allowWithoutProcess: true }).task.status, "running");
  assert.equal(await waiting, true);
});

test("等待安全边界期间取消任务会解除等待且不得继续提交", async (context) => {
  const tasks = controller(context);
  const task = tasks.create("export", {});
  tasks.pause();
  const waiting = tasks.waitUntilRunning(task.id);
  tasks.cancel();
  assert.equal(await waiting, false);
});

test("真实子进程暂停后不再推进，继续后恢复", { skip: process.platform === "win32" }, async (context) => {
  const tasks = controller(context);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>process.stdout.write('x'),25)"]);
  context.after(() => { if (!child.killed) child.kill("SIGKILL"); });
  let ticks = 0;
  child.stdout.on("data", (chunk) => { ticks += chunk.length; });
  tasks.create("export", {});
  tasks.attachProcess(child);
  await new Promise((resolve) => setTimeout(resolve, 140));
  tasks.pause();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const pausedTicks = ticks;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.ok(ticks - pausedTicks <= 1, `暂停期间仍推进了 ${ticks - pausedTicks} 次`);
  tasks.resume();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(ticks > pausedTicks);
  tasks.cancel();
});

test("应用重启后运行任务恢复为安全暂停状态", (context) => {
  const userData = temporaryUserData(context);
  const first = createTaskController(userData);
  first.create("ball-tracking", { projectId: "project-1" });
  first.update({ progress: 35, stepIndex: 2 });
  const restarted = createTaskController(userData);
  const recovered = restarted.recoverAfterRestart();
  assert.equal(recovered.status, "paused");
  assert.equal(recovered.recoveryRequired, true);
  assert.equal(recovered.checkpoint.progress, 35);
  assert.equal(restarted.resume().restartRequired, true);
});

test("本地 Web 服务重启后可将未完成任务明确标记为中断", (context) => {
  const userData = temporaryUserData(context);
  const first = createTaskController(userData);
  first.create("detection", { projectId: "project-1" });
  first.update({ progress: 35, stepIndex: 2 });
  const restarted = createTaskController(userData);
  const interrupted = restarted.interruptAfterRestart();
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.recoveryRequired, false);
  assert.equal(interrupted.interruptionReason, "service-restart");
  assert.equal(interrupted.checkpoint.progress, 35);
  assert.match(interrupted.message, /已中断，请重新执行/);
  assert.doesNotThrow(() => restarted.create("detection", { projectId: "project-1" }));
});

test("完成结果、失败错误和失败重试会保留", (context) => {
  const tasks = controller(context);
  tasks.create("detection", { projectId: "project-1" });
  assert.equal(tasks.complete({ goalCandidates: [1] }).result.goalCandidates.length, 1);
  tasks.create("export", { outputDirectory: "/tmp" });
  assert.equal(tasks.fail(new Error("磁盘不足")).error, "磁盘不足");
  const retry = tasks.beginRetry();
  assert.equal(retry.status, "running");
  assert.equal(retry.retryCount, 1);
  assert.equal(retry.payload.outputDirectory, "/tmp");
});

test("同一时间只允许一个运行或暂停任务", (context) => {
  const tasks = controller(context);
  tasks.create("detection", {});
  assert.throws(() => tasks.create("export", {}), /已有任务/);
  tasks.cancel();
  assert.doesNotThrow(() => tasks.create("export", {}));
});

test("损坏的任务状态不会阻止应用启动", (context) => {
  const userData = temporaryUserData(context);
  const tasksDirectory = path.join(userData, "tasks");
  fs.mkdirSync(tasksDirectory, { recursive: true });
  fs.writeFileSync(path.join(tasksDirectory, "current.json"), "{broken", "utf8");
  const tasks = createTaskController(userData);
  assert.equal(tasks.get(), null);
  assert.doesNotThrow(() => tasks.create("preview", { video: { path: "/tmp/a.mp4" } }));
});
