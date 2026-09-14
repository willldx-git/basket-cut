const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createCoreServices } = require('./core-services.cjs');
const { createDetectionService } = require('./detection-service.cjs');
const { createLocalFileRegistry } = require('./local-file-registry.cjs');
const { createLocalProjectApi, ApiError } = require('./local-project-api.cjs');
const { createLocalWebServer, CONTROL_HEADER } = require('./local-web-server.cjs');
const { createMediaService } = require('./media-service.cjs');
const { createClipThumbnailService } = require('./clip-thumbnail-service.cjs');
const { createLocalPreviewService } = require('./local-preview-service.cjs');
const { createPlatformFilePicker } = require('./platform-file-picker.cjs');

const CONFIG_SCHEMA_VERSION = 1;
const LOCK_FILE = 'local-web-instance.json';
const SAFE_CONFIG_KEYS = new Set(['schemaVersion', 'dataDirectory', 'assetDirectories', 'outputDirectories', 'port']);

class RuntimeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function readConfig(configPath) {
  if (typeof configPath !== 'string' || !path.isAbsolute(configPath)) throw new RuntimeError('CONFIG_PATH_REQUIRED', '配置文件必须使用绝对路径');
  let raw;
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('invalid');
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    throw new RuntimeError('CONFIG_UNREADABLE', '无法读取本地服务配置');
  }
  return validateConfig(raw);
}

function validateConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !SAFE_CONFIG_KEYS.has(key))) {
    throw new RuntimeError('CONFIG_INVALID', '本地服务配置包含无效字段');
  }
  if (value.schemaVersion !== CONFIG_SCHEMA_VERSION) throw new RuntimeError('CONFIG_VERSION', '本地服务配置版本不受支持');
  if (typeof value.dataDirectory !== 'string' || !path.isAbsolute(value.dataDirectory)) throw new RuntimeError('CONFIG_DATA_DIRECTORY', '数据目录必须是绝对路径');
  if (value.assetDirectories !== undefined && !Array.isArray(value.assetDirectories)) throw new RuntimeError('CONFIG_ASSET_DIRECTORIES', '素材目录配置必须是数组');
  if (value.outputDirectories !== undefined && !Array.isArray(value.outputDirectories)) throw new RuntimeError('CONFIG_OUTPUT_DIRECTORIES', '导出目录配置必须是数组');
  const port = value.port === undefined ? 0 : value.port;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || (port > 0 && port < 1024)) throw new RuntimeError('CONFIG_PORT', '端口必须为 0 或 1024～65535');
  return { ...value, assetDirectories: value.assetDirectories || [], outputDirectories: value.outputDirectories || [], port };
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function acquireInstanceLock(dataDirectory, { processId = process.pid, isAlive = processAlive } = {}) {
  fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(dataDirectory);
  const lockPath = path.join(root, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      const nonce = crypto.randomBytes(24).toString('base64url');
      return {
        path: lockPath,
        nonce,
        write(value) {
          const payload = `${JSON.stringify({ schemaVersion: 1, pid: processId, nonce, ...value })}\n`;
          fs.ftruncateSync(fd, 0); fs.writeSync(fd, payload, 0, 'utf8'); fs.fsyncSync(fd);
        },
        release() {
          let owned = false;
          try {
            const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            owned = current.nonce === nonce;
          } catch {}
          try { fs.closeSync(fd); } catch {}
          if (owned) { try { fs.unlinkSync(lockPath); } catch {} }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
      if (isAlive(existing?.pid)) throw new RuntimeError('ALREADY_RUNNING', 'BasketCut 本地服务已经在运行');
      try { fs.unlinkSync(lockPath); } catch {
        throw new RuntimeError('LOCK_UNAVAILABLE', '无法清理已失效的本地服务锁');
      }
    }
  }
  throw new RuntimeError('LOCK_UNAVAILABLE', '无法取得本地服务单实例锁');
}

function defaultOpenBrowser(url, platform = process.platform) {
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.once('error', () => {});
  child.unref();
}

async function startLocalWebRuntime(configInput, options = {}) {
  const config = validateConfig(configInput);
  const projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '..'));
  const staticDirectory = path.join(projectRoot, 'dist');
  let lock;
  let webServer;
  try {
    lock = acquireInstanceLock(config.dataDirectory, options.lockOptions);
    const registry = (options.createFileRegistry || createLocalFileRegistry)({
      assetDirectories: config.assetDirectories,
      outputDirectories: config.outputDirectories,
      stateDirectory: config.dataDirectory,
    });
    registry.refreshAssets();
    const ffmpegPath = options.ffmpegPath || require('ffmpeg-static');
    if (typeof ffmpegPath !== 'string' || !ffmpegPath) throw new RuntimeError('FFMPEG_UNAVAILABLE', '本机 FFmpeg 不可用');
    const media = (options.createMediaService || createMediaService)({ ffmpegPath, createMediaUrl: () => '' });
    const thumbnailService = (options.createThumbnailService || createClipThumbnailService)({
      dataDirectory: config.dataDirectory,
      runFfmpeg: args => media.runFfmpeg(args, { errorLineCount: 2 }),
    });
    const previewService = (options.createPreviewService || createLocalPreviewService)({
      dataDirectory: config.dataDirectory,
      runFfmpeg: (args, runOptions) => media.runFfmpeg(args, { ...runOptions, errorLineCount: 3 }),
    });
    const services = (options.createCoreServices || createCoreServices)({ dataDirectory: config.dataDirectory, createVideoFile: media.createVideoFile });
    // A browser reconnect can follow a live task, but a service restart loses the
    // in-memory executor/process handle. Mark it honestly as interrupted instead
    // of exposing a resume action that cannot continue the original work.
    services.tasks.interruptAfterRestart();
    const projectApi = (options.createProjectApi || createLocalProjectApi)({
      services,
      fileRegistry: registry,
      createVideoFile: media.createVideoFile,
      detectionService: (options.createDetectionService || createDetectionService)(),
      thumbnailService,
      previewService,
      ffmpegPath,
    });
    function stopBlocker() {
      const task = services.tasks.get();
      if (task?.status === 'paused' && task.recoveryRequired) {
        services.tasks.cancel();
        return null;
      }
      return task && ['running', 'paused'].includes(task.status) ? task : null;
    }
    const controlToken = crypto.randomBytes(32).toString('base64url');
    let stopped = false;
    let runtime;
    webServer = (options.createWebServer || createLocalWebServer)({
      staticDirectory,
      fileRegistry: registry,
      taskController: services.tasks,
      projectApi,
      controlToken,
      filePicker: options.filePicker || (options.createFilePicker || createPlatformFilePicker)(),
      prepareStop() {
        if (stopBlocker()) throw new ApiError(409, 'TASK_ACTIVE', '请先取消当前任务或等待任务完成');
      },
      onStopRequested: () => runtime.stop(),
    });
    const address = await webServer.start(config.port);
    runtime = {
      ...address,
      services,
      async stop() {
        if (stopped) return;
        if (stopBlocker()) throw new RuntimeError('TASK_ACTIVE', '请先取消当前任务或等待任务完成');
        stopped = true;
        try { await webServer.stop(); } finally { lock.release(); }
      },
    };
    lock.write({ origin: address.origin, controlToken, startedAt: new Date().toISOString() });
    const launchUrl = `${address.origin}/#basketcut-session=${encodeURIComponent(webServer.sessionToken)}`;
    (options.openBrowser || defaultOpenBrowser)(launchUrl);
    return runtime;
  } catch (error) {
    try { await webServer?.stop(); } catch {}
    lock?.release();
    throw error;
  }
}

function stopRequest(origin, controlToken) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/v1/service/stop', origin);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') return reject(new RuntimeError('LOCK_INVALID', '本地服务锁内容无效'));
    const request = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { [CONTROL_HEADER]: controlToken } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (response.statusCode === 202) resolve(body);
        else reject(new RuntimeError(body?.error?.code || 'STOP_FAILED', body?.error?.message || '本地服务停止失败'));
      });
    });
    request.once('error', () => reject(new RuntimeError('SERVICE_UNREACHABLE', '无法连接正在运行的 BasketCut 本地服务')));
    request.end();
  });
}

async function requestLocalWebStop(configInput) {
  const config = validateConfig(configInput);
  const lockPath = path.join(path.resolve(config.dataDirectory), LOCK_FILE);
  let state;
  try { state = JSON.parse(fs.readFileSync(lockPath, 'utf8')); }
  catch { throw new RuntimeError('NOT_RUNNING', 'BasketCut 本地服务没有运行'); }
  if (!processAlive(state.pid)) throw new RuntimeError('NOT_RUNNING', 'BasketCut 本地服务没有运行；失效锁会在下次启动时清理');
  if (typeof state.controlToken !== 'string' || state.controlToken.length < 32) throw new RuntimeError('LOCK_INVALID', '本地服务锁内容无效');
  return stopRequest(state.origin, state.controlToken);
}

module.exports = {
  CONFIG_SCHEMA_VERSION,
  LOCK_FILE,
  RuntimeError,
  acquireInstanceLock,
  defaultOpenBrowser,
  processAlive,
  readConfig,
  requestLocalWebStop,
  startLocalWebRuntime,
  validateConfig,
};
