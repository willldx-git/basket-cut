const test = require('node:test');
const assert = require('node:assert/strict');

test('浏览器会话从 fragment 一次性接收并立即清除地址栏', async () => {
  const { captureLocalWebSession, LOCAL_WEB_STORAGE_KEY } = await import('../src/local-web-session.ts');
  const token = 'a'.repeat(43);
  const values = new Map();
  const replacements = [];
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const location = { hash: `#basketcut-session=${token}&panel=source`, pathname: '/index.html', search: '?local=1' };
  const history = { state: { kept: true }, replaceState(state, _unused, url) { replacements.push({ state, url }); } };
  assert.equal(captureLocalWebSession(location, history, storage), token);
  assert.equal(values.get(LOCAL_WEB_STORAGE_KEY), token);
  assert.deepEqual(replacements, [{ state: { kept: true }, url: '/index.html?local=1#panel=source' }]);

  assert.equal(captureLocalWebSession({ ...location, hash: '' }, history, storage), token);
  assert.equal(captureLocalWebSession({ ...location, hash: '#basketcut-session=' }, history, storage), token);
  assert.equal(captureLocalWebSession({ ...location, hash: '#basketcut-session=invalid%20token' }, history, storage), token);
  values.set(LOCAL_WEB_STORAGE_KEY, 'invalid token');
  assert.equal(captureLocalWebSession({ ...location, hash: '' }, history, storage), null);
  assert.equal(values.has(LOCAL_WEB_STORAGE_KEY), false);

  const blockedStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  assert.equal(captureLocalWebSession({ ...location, hash: `#basketcut-session=${token}` }, history, blockedStorage), token);
});

test('本地 Web API 客户端只请求同源版本化路径并携带内存会话', async () => {
  const { createLocalWebApiClient, LOCAL_SESSION_HEADER } = await import('../src/local-web-api.ts');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: url.toString(), init });
    return new Response(JSON.stringify({ active: true, apiVersion: 'v1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const client = createLocalWebApiClient('b'.repeat(43), { origin: 'http://127.0.0.1:4567', fetchImpl });
  await client.establishSession();
  assert.equal(calls[0].url, 'http://127.0.0.1:4567/api/v1/session');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.headers.get(LOCAL_SESSION_HEADER), 'b'.repeat(43));
  assert.equal(client.mediaUrl('asset_0123456789abcdef0123456789abcdef'), 'http://127.0.0.1:4567/api/v1/assets/asset_0123456789abcdef0123456789abcdef/media');
  assert.throws(() => client.mediaUrl('../secret'), /标识无效/);
  await assert.rejects(client.request('https://attacker.example/api/v1/session'), /路径无效/);
  await assert.rejects(client.request('/api/v1/../secret'), /路径无效/);

  await client.request('/api/v1/projects/current', { method: 'PATCH', body: { revision: 'revision-1', muted: true } });
  assert.equal(calls[1].init.body, JSON.stringify({ revision: 'revision-1', muted: true }));
  assert.equal(calls[1].init.headers.get('Content-Type'), 'application/json');

  const form = new FormData();
  form.set('value', 'kept-native');
  await client.request('/api/v1/projects/current', { method: 'POST', body: form });
  assert.equal(calls[2].init.body, form);
  assert.equal(calls[2].init.headers.has('Content-Type'), false);
});

test('本地 Web API 客户端用同源 SSE 接收任务快照并可关闭', async () => {
  const { createLocalWebApiClient } = await import('../src/local-web-api.ts');
  const listeners = new Map();
  let sourceUrl = null, closed = false, failed = 0;
  const client = createLocalWebApiClient('s'.repeat(43), {
    origin: 'http://127.0.0.1:4567',
    fetchImpl: async () => new Response('{}'),
    eventSourceFactory(url) {
      sourceUrl = url;
      return { addEventListener(type, listener) { listeners.set(type, listener); }, close() { closed = true; } };
    },
  });
  const snapshots = [];
  const unsubscribe = client.subscribeTaskSnapshots(value => snapshots.push(value), () => { failed += 1; });
  assert.equal(sourceUrl, 'http://127.0.0.1:4567/api/v1/tasks/events');
  listeners.get('snapshot')({ data: JSON.stringify({ revision: 'epoch:1', task: { id: 'task_1' } }) });
  assert.equal(snapshots[0].task.id, 'task_1');
  listeners.get('snapshot')({ data: '{broken' });
  assert.equal(failed, 1);
  unsubscribe();
  assert.equal(closed, true);
});

test('本地 Web API 错误只使用服务端稳定错误字段', async () => {
  const { createLocalWebApiClient, LocalWebApiError } = await import('../src/local-web-api.ts');
  const client = createLocalWebApiClient('c'.repeat(43), {
    origin: 'http://127.0.0.1:4567',
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'PROJECT_CONFLICT', message: '项目已变化', requestId: 'request-1', stack: '/private/path' } }), { status: 409, headers: { 'Content-Type': 'application/json' } }),
  });
  await assert.rejects(client.request('/api/v1/projects/current'), error => error instanceof LocalWebApiError && error.status === 409 && error.code === 'PROJECT_CONFLICT' && error.requestId === 'request-1' && !error.message.includes('/private/path'));
});

test('React 入口初始化运行容器但不在 W3.1 改写业务页面', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.tsx'), 'utf8');
  assert.match(main, /initializeLocalRuntime\(\);/);
  assert.doesNotMatch(main, /window\.basketCut\s*=/);
});
