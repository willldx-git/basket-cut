const { randomUUID } = require('node:crypto');
const TYPES = new Set(['preview', 'detection', 'ball-tracking', 'hoop-location', 'export']);
const STATUSES = new Set(['running', 'paused', 'completed', 'cancelled', 'failed']);
const MESSAGES = { running: '任务处理中', paused: '任务已暂停', completed: '任务已完成', cancelled: '任务已取消', failed: '任务失败，请查看本地诊断记录' };
const RESTART_INTERRUPTED = '本地服务已重新启动，任务已中断，请重新执行';
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : null;
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;

// Transport DTO: never spread stored payload/result/message/error into HTTP or SSE.
function publicTask(task) {
  if (!task) return null;
  if (!safeId(task.id) || !TYPES.has(task.type) || !STATUSES.has(task.status)) throw new Error('Invalid task snapshot');
  const restartInterrupted = task.status === 'failed' && task.interruptionReason === 'service-restart';
  const message = restartInterrupted ? RESTART_INTERRUPTED : MESSAGES[task.status];
  return {
    id: task.id, type: task.type, status: task.status,
    projectId: safeId(task.payload?.projectId),
    progress: Math.min(100, number(task.progress)), stepIndex: number(task.stepIndex),
    foundClips: number(task.foundClips), elapsedSeconds: number(task.elapsedSeconds),
    processedVideoSeconds: number(task.processedVideoSeconds), processingSpeed: number(task.processingSpeed),
    estimatedRemainingSeconds: number(task.estimatedRemainingSeconds),
    retryCount: number(task.retryCount), recoveryRequired: task.recoveryRequired === true,
    createdAt: timestamp(task.createdAt), updatedAt: timestamp(task.updatedAt),
    message,
    error: task.status === 'failed' ? { code: restartInterrupted ? 'TASK_INTERRUPTED' : 'TASK_FAILED', message } : null,
    checkpoint: task.checkpoint ? {
      progress: Math.min(100, number(task.checkpoint.progress)),
      stepIndex: number(task.checkpoint.stepIndex), updatedAt: timestamp(task.checkpoint.updatedAt),
    } : null,
  };
}

// The controller remains the source of truth. Poll only while clients subscribe;
// never replay a potentially incomplete event history after reconnecting.
function createLocalTaskFeed(controller, { intervalMs = 250 } = {}) {
  if (typeof controller?.get !== 'function') throw new Error('Task controller required');
  if (!Number.isInteger(intervalMs) || intervalMs < 10) throw new Error('Invalid feed interval');
  const epoch = randomUUID();
  const listeners = new Set();
  let revision = 0, previous, latest, timer = null;
  function snapshot() {
    const task = publicTask(controller.get());
    const encoded = JSON.stringify(task);
    if (encoded !== previous) {
      previous = encoded;
      latest = { revision: `${epoch}:${++revision}`, task };
    }
    return structuredClone(latest);
  }
  function poll() {
    let value;
    try { value = snapshot(); } catch {
      for (const listener of [...listeners]) listener(null);
      return;
    }
    for (const listener of [...listeners]) listener(value);
  }
  function subscribe(listener) {
    listeners.add(listener);
    if (!timer) { timer = setInterval(poll, intervalMs); timer.unref(); }
    return () => {
      listeners.delete(listener);
      if (!listeners.size && timer) { clearInterval(timer); timer = null; }
    };
  }
  return { snapshot, subscribe };
}

module.exports = { createLocalTaskFeed, publicTask };
