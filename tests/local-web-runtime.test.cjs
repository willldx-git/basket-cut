const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  LOCK_FILE,
  acquireInstanceLock,
  requestLocalWebStop,
  startLocalWebRuntime,
  validateConfig,
} = require('../electron/local-web-runtime.cjs');
const { SESSION_HEADER } = require('../electron/local-web-server.cjs');
const { configArgument, defaultConfig, defaultDataDirectory, main, resolveConfig } = require('../electron/local-web-cli.cjs');

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-local-runtime-'));
  const data = path.join(root, 'data');
  const assets = path.join(root, 'assets');
  const output = path.join(root, 'output');
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(data); fs.mkdirSync(assets); fs.mkdirSync(output); fs.mkdirSync(path.join(projectRoot, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'dist', 'index.html'), '<main>BasketCut</main>');
  fs.writeFileSync(path.join(assets, 'game.mp4'), 'video');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, data, projectRoot,
    config: {
      schemaVersion: 1,
      dataDirectory: data,
      assetDirectories: [{ id: 'media', label: '比赛素材', path: assets }],
      outputDirectories: [{ id: 'exports', label: '导出目录', path: output }],
      port: 0,
    },
  };
}

function request(origin, pathname, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, origin);
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', reject); req.end();
  });
}

test('最小配置通过原生选择器登记视频，服务重启后仍只以脱敏对象恢复', async context => {
  const app = fixture(context);
  const video = path.join(app.root, 'picked-video.webm');
  fs.writeFileSync(video, 'picked-video');
  const config = { schemaVersion: 1, dataDirectory: app.data, port: 0 };
  let launchUrl = null;
  const runtime = await startLocalWebRuntime(config, {
    projectRoot: app.projectRoot,
    ffmpegPath: '/test/ffmpeg',
    filePicker: { selectVideo: async () => video, selectOutputDirectory: async () => app.root },
    openBrowser: value => { launchUrl = value; },
  });
  const token = decodeURIComponent(new URL(launchUrl).hash.slice('#basketcut-session='.length));
  const selected = await request(runtime.origin, '/api/v1/system/select-video', { [SESSION_HEADER]: token }, 'POST');
  assert.equal(selected.status, 200);
  const asset = JSON.parse(selected.body).asset;
  assert.match(asset.id, /^asset_[a-f0-9]{32}$/);
  assert.equal(asset.size, fs.statSync(video).size);
  assert.equal(selected.body.includes(app.root), false);
  await runtime.stop();

  let secondLaunch = null;
  const restored = await startLocalWebRuntime(config, {
    projectRoot: app.projectRoot,
    ffmpegPath: '/test/ffmpeg',
    filePicker: { selectVideo: async () => null, selectOutputDirectory: async () => null },
    openBrowser: value => { secondLaunch = value; },
  });
  context.after(async () => { try { await restored.stop(); } catch {} });
  const secondToken = decodeURIComponent(new URL(secondLaunch).hash.slice('#basketcut-session='.length));
  const assets = await request(restored.origin, '/api/v1/assets', { [SESSION_HEADER]: secondToken });
  assert.deepEqual(JSON.parse(assets.body).assets, [asset]);
  assert.equal(assets.body.includes(app.root), false);
});

test('启动配置拒绝额外字段、相对数据目录、错误目录类型与特权端口', () => {
  const base = { schemaVersion: 1, dataDirectory: '/tmp/data', assetDirectories: [{}], outputDirectories: [{}] };
  assert.throws(() => validateConfig({ ...base, surprise: true }), error => error.code === 'CONFIG_INVALID');
  assert.throws(() => validateConfig({ ...base, dataDirectory: 'relative' }), error => error.code === 'CONFIG_DATA_DIRECTORY');
  assert.throws(() => validateConfig({ ...base, assetDirectories: {} }), error => error.code === 'CONFIG_ASSET_DIRECTORIES');
  assert.throws(() => validateConfig({ ...base, outputDirectories: {} }), error => error.code === 'CONFIG_OUTPUT_DIRECTORIES');
  assert.throws(() => validateConfig({ ...base, port: 80 }), error => error.code === 'CONFIG_PORT');
  assert.deepEqual(validateConfig({ schemaVersion: 1, dataDirectory: '/tmp/data' }).assetDirectories, []);
  assert.deepEqual(validateConfig({ schemaVersion: 1, dataDirectory: '/tmp/data' }).outputDirectories, []);
});

test('统一启动和停止命令只接受显式绝对配置文件路径', () => {
  assert.throws(() => configArgument(['start', '--config', 'basketcut.local.json']), /绝对路径/);
  assert.throws(() => configArgument(['start']), /用法/);
  assert.equal(configArgument(['stop', '--config', '/tmp/basketcut.local.json']), '/tmp/basketcut.local.json');
});

test('默认 Web 入口按平台选择应用数据目录且不要求用户配置文件', () => {
  assert.equal(defaultDataDirectory('darwin', {}, '/Users/tester'), '/Users/tester/Library/Application Support/BasketCut');
  assert.equal(defaultDataDirectory('win32', { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }, 'C:\\Users\\tester'), 'C:\\Users\\tester\\AppData\\Roaming\\BasketCut');
  assert.equal(defaultDataDirectory('linux', { XDG_DATA_HOME: '/data/tester' }, '/home/tester'), '/data/tester/basketcut');
  assert.equal(defaultDataDirectory('linux', {}, '/home/tester'), '/home/tester/.local/share/basketcut');
  assert.deepEqual(defaultConfig({ platform: 'darwin', env: {}, homeDirectory: '/Users/tester' }), {
    schemaVersion: 1,
    dataDirectory: '/Users/tester/Library/Application Support/BasketCut',
    port: 0,
  });
  assert.deepEqual(resolveConfig(['start', '--default'], { platform: 'linux', env: {}, homeDirectory: '/home/tester' }), {
    schemaVersion: 1,
    dataDirectory: '/home/tester/.local/share/basketcut',
    port: 0,
  });
});

test('默认启动与停止使用同一配置并保留显式配置高级入口', async () => {
  const calls = [];
  const io = { log: value => calls.push(['log', value]), error: value => calls.push(['error', value]) };
  const runtime = { origin: 'http://127.0.0.1:43210', stop: async () => {} };
  await main(['start', '--default'], io, {
    platform: 'darwin', env: {}, homeDirectory: '/Users/tester',
    registerSignals: false,
    startRuntime: async config => { calls.push(['start', config]); return runtime; },
  });
  await main(['stop', '--default'], io, {
    platform: 'darwin', env: {}, homeDirectory: '/Users/tester',
    requestStop: async config => { calls.push(['stop', config]); },
  });
  assert.deepEqual(calls.find(([kind]) => kind === 'start')[1], calls.find(([kind]) => kind === 'stop')[1]);
  assert.ok(calls.some(([, value]) => typeof value === 'string' && value.includes('npm stop')));
});

test('单实例锁拒绝存活实例、回收失效锁且只删除自己的锁', context => {
  const app = fixture(context);
  const first = acquireInstanceLock(app.data, { processId: 41, isAlive: pid => pid === 41 });
  first.write({ origin: 'http://127.0.0.1:1234' });
  assert.throws(() => acquireInstanceLock(app.data, { processId: 42, isAlive: pid => pid === 41 }), error => error.code === 'ALREADY_RUNNING');
  first.release();
  fs.writeFileSync(path.join(app.data, LOCK_FILE), '{"pid":999,"nonce":"stale"}\n', { mode: 0o600 });
  const recovered = acquireInstanceLock(app.data, { processId: 42, isAlive: () => false });
  recovered.write({ origin: 'http://127.0.0.1:1235' });
  const state = JSON.parse(fs.readFileSync(path.join(app.data, LOCK_FILE), 'utf8'));
  assert.equal(state.pid, 42);
  recovered.release();
  assert.equal(fs.existsSync(path.join(app.data, LOCK_FILE)), false);
});

test('运行时只绑定回环、通过 fragment 交付会话且锁文件不含素材路径', async context => {
  const app = fixture(context);
  let launched = null;
  const runtime = await startLocalWebRuntime(app.config, {
    projectRoot: app.projectRoot,
    ffmpegPath: '/test/ffmpeg',
    openBrowser: url => { launched = url; },
  });
  context.after(async () => { try { await runtime.stop(); } catch {} });
  assert.equal(runtime.host, '127.0.0.1');
  const launch = new URL(launched);
  assert.equal(`${launch.origin}/`, `${runtime.origin}/`);
  assert.equal(launch.search, '');
  assert.match(launch.hash, /^#basketcut-session=/);
  const sessionToken = decodeURIComponent(launch.hash.slice('#basketcut-session='.length));
  assert.ok(sessionToken.length >= 32);
  const accepted = await request(runtime.origin, '/api/v1/session', { [SESSION_HEADER]: sessionToken });
  assert.equal(accepted.status, 200);
  const lockText = fs.readFileSync(path.join(app.data, LOCK_FILE), 'utf8');
  assert.equal(lockText.includes(app.config.assetDirectories[0].path), false);
  assert.equal(lockText.includes(app.config.outputDirectories[0].path), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(app.data, LOCK_FILE)).mode & 0o077, 0);
});

test('停止命令拒绝活跃任务，任务取消后安全停止并释放单实例锁', async context => {
  const app = fixture(context);
  const runtime = await startLocalWebRuntime(app.config, { projectRoot: app.projectRoot, ffmpegPath: '/test/ffmpeg', openBrowser() {} });
  runtime.services.tasks.create('detection', { projectId: 'p1' });
  await assert.rejects(requestLocalWebStop(app.config), error => error.code === 'TASK_ACTIVE');
  assert.equal(fs.existsSync(path.join(app.data, LOCK_FILE)), true);
  runtime.services.tasks.cancel();
  await requestLocalWebStop(app.config);
  for (let index = 0; index < 50 && fs.existsSync(path.join(app.data, LOCK_FILE)); index += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(fs.existsSync(path.join(app.data, LOCK_FILE)), false);
  await assert.rejects(request(runtime.origin, '/api/v1/health'));
});

test('停止服务不等待残留连接超时，并及时释放单实例锁', async context => {
  const app = fixture(context);
  const runtime = await startLocalWebRuntime(app.config, { projectRoot: app.projectRoot, ffmpegPath: '/test/ffmpeg', openBrowser() {} });
  const url = new URL(runtime.origin);
  const stalled = net.createConnection({ host: url.hostname, port: Number(url.port) });
  context.after(() => stalled.destroy());
  await new Promise((resolve, reject) => {
    stalled.once('connect', resolve);
    stalled.once('error', reject);
  });
  stalled.write(`GET /api/v1/health HTTP/1.1\r\nHost: ${url.host}\r\n`);

  await requestLocalWebStop(app.config);
  const lockPath = path.join(app.data, LOCK_FILE);
  for (let index = 0; index < 100 && fs.existsSync(lockPath); index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(fs.existsSync(lockPath), false);
  if (!stalled.destroyed) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('残留连接未及时关闭')), 500);
      stalled.once('close', () => { clearTimeout(timer); resolve(); });
    });
  }
  assert.equal(stalled.destroyed, true);
  await assert.rejects(request(runtime.origin, '/api/v1/health'));
});

test('服务重启后未完成任务明确中断且允许直接停止服务', async context => {
  const app = fixture(context);
  const seed = require('../electron/tasks.cjs').createTaskController(app.data);
  seed.create('detection', { projectId: 'p1' });
  seed.update({ progress: 37, stepIndex: 2 });
  const runtime = await startLocalWebRuntime(app.config, { projectRoot: app.projectRoot, ffmpegPath: '/test/ffmpeg', openBrowser() {} });
  assert.equal(runtime.services.tasks.get().status, 'failed');
  assert.equal(runtime.services.tasks.get().recoveryRequired, false);
  assert.equal(runtime.services.tasks.get().interruptionReason, 'service-restart');
  assert.equal(runtime.services.tasks.get().checkpoint.progress, 37);
  await requestLocalWebStop(app.config);
  for (let index = 0; index < 50 && fs.existsSync(path.join(app.data, LOCK_FILE)); index += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(require('../electron/tasks.cjs').readTask(app.data).status, 'failed');
  assert.equal(fs.existsSync(path.join(app.data, LOCK_FILE)), false);
});
