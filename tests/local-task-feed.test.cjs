const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createLocalTaskFeed, publicTask } = require('../electron/local-task-feed.cjs');
const { createLocalWebServer, SESSION_HEADER } = require('../electron/local-web-server.cjs');
const { createTaskController } = require('../electron/tasks.cjs');

async function fixture(t, custom) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-task-api-'));
  const controller = custom || createTaskController(root);
  const server = createLocalWebServer({ staticDirectory: root, taskController: controller, taskFeedOptions: { intervalMs: 10 } });
  const { origin } = await server.start();
  t.after(async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const headers = { [SESSION_HEADER]: server.sessionToken };
  return { root, controller, server, origin, headers };
}

function stream(app, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${app.origin}/api/v1/tasks/events`, { headers: { ...app.headers, ...extra } }, res => {
      let buffer = '';
      const queue = [], waiters = [];
      res.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = frame.split('\n').find(line => line.startsWith('data: '));
          if (!data) continue;
          const value = JSON.parse(data.slice(6));
          if (waiters.length) waiters.shift()(value); else queue.push(value);
        }
      });
      res.on('error', () => {});
      resolve({ res, close: () => req.destroy(), next: () => queue.length ? Promise.resolve(queue.shift()) : new Promise(done => waiters.push(done)) });
    });
    req.on('error', reject);
  });
}

test('task DTO excludes private payload, results and raw diagnostics', () => {
  const task = publicTask({ id: 'task_1', type: 'detection', status: 'failed', progress: Infinity,
    processedVideoSeconds: 30, processingSpeed: 2.5, estimatedRemainingSeconds: 12,
    payload: { projectId: 'project_1', path: '/private/secret' }, result: { path: '/private/secret' },
    message: '/private/secret', error: '/private/secret', checkpoint: { progress: 150, path: '/private/secret' } });
  assert.equal(JSON.stringify(task).includes('/private/secret'), false);
  assert.equal(task.progress, 0); assert.equal(task.checkpoint.progress, 100);
  assert.equal(task.processedVideoSeconds, 30); assert.equal(task.processingSpeed, 2.5); assert.equal(task.estimatedRemainingSeconds, 12);
  assert.equal(task.error.code, 'TASK_FAILED');
  assert.throws(() => publicTask({ id: '../bad', type: 'export', status: 'running' }));
});

test('service restart interruption exposes only a fixed actionable message', () => {
  const task = publicTask({
    id: 'task_1', type: 'detection', status: 'failed', recoveryRequired: false,
    interruptionReason: 'service-restart', error: '/private/secret', message: '/private/secret',
  });
  assert.equal(task.error.code, 'TASK_INTERRUPTED');
  assert.equal(task.message, '本地服务已重新启动，任务已中断，请重新执行');
  assert.equal(task.error.message, task.message);
  assert.equal(JSON.stringify(task).includes('/private/secret'), false);
});

test('snapshot revisions change only with public state and have independent epochs', () => {
  let task = null;
  const controller = { get: () => task };
  const feed = createLocalTaskFeed(controller);
  const initial = feed.snapshot(); assert.deepEqual(initial, feed.snapshot());
  task = { id: 'a', type: 'export', status: 'running' };
  const next = feed.snapshot(); assert.notEqual(next.revision, initial.revision);
  next.task.status = 'failed'; assert.equal(feed.snapshot().task.status, 'running');
  assert.notEqual(createLocalTaskFeed(controller).snapshot().revision, next.revision);
});

test('task queries enforce session, method, identity and return persisted state', { timeout: 5000 }, async t => {
  const app = await fixture(t);
  const query = (suffix, options = {}) => fetch(`${app.origin}/api/v1/tasks/${suffix}`, { headers: app.headers, ...options });
  assert.equal((await (await query('current')).json()).task, null);
  assert.equal((await query('current', { headers: {} })).status, 401);
  assert.equal((await query('events', { headers: { ...app.headers, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await query('current', { method: 'POST' })).status, 405);
  const task = app.controller.create('detection', { projectId: 'project_1', path: '/private/secret' });
  const value = await (await query(task.id)).json();
  assert.equal(value.task.id, task.id);
  assert.equal(value.task.projectId, 'project_1');
  assert.equal((await query('unknown')).status, 404);
  assert.equal(createTaskController(app.root).get().id, task.id);
});

test('SSE reconnect starts with latest snapshot and disconnect never cancels task', { timeout: 5000 }, async t => {
  const app = await fixture(t);
  const first = await stream(app); t.after(first.close);
  const empty = await first.next(); assert.equal(empty.task, null);
  app.controller.create('detection', { projectId: 'project_1' });
  assert.equal((await first.next()).task.status, 'running');
  app.controller.update({ progress: 25 });
  assert.equal((await first.next()).task.progress, 25);
  first.close(); app.controller.update({ progress: 81 });
  const second = await stream(app, { 'Last-Event-ID': empty.revision }); t.after(second.close);
  assert.equal((await second.next()).task.progress, 81);
  const closed = new Promise(resolve => second.res.once('close', resolve));
  await app.server.stop(); await closed;
  assert.equal(app.controller.get().status, 'running');
  const restored = createTaskController(app.root); restored.recoverAfterRestart();
  assert.equal(restored.get().status, 'paused');
  assert.equal(restored.get().recoveryRequired, true);
});

test('SSE bounds concurrent subscriptions and service errors do not leak paths', { timeout: 5000 }, async t => {
  const app = await fixture(t);
  const clients = [];
  t.after(() => clients.forEach(client => client.close()));
  for (let i = 0; i < 16; i++) { const client = await stream(app); clients.push(client); await client.next(); }
  const rejected = await fetch(`${app.origin}/api/v1/tasks/events`, { headers: app.headers });
  assert.equal(rejected.status, 429);
  const broken = await fixture(t, { get() { throw new Error('/private/secret'); } });
  const response = await fetch(`${broken.origin}/api/v1/tasks/current`, { headers: broken.headers });
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes('/private/secret'), false);
});

test('read failure closes existing SSE rather than inventing task completion', { timeout: 5000 }, async t => {
  let broken = false;
  const app = await fixture(t, { get() { if (broken) throw new Error('private'); return null; } });
  const client = await stream(app); t.after(client.close); await client.next();
  const closed = once(client.res, 'close'); broken = true;
  await closed.catch(error => { assert.equal(error.code, 'ECONNRESET'); });
});
