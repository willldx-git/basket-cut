#!/usr/bin/env node
const os = require('node:os');
const path = require('node:path');
const { readConfig, requestLocalWebStop, startLocalWebRuntime } = require('./local-web-runtime.cjs');

function usage() {
  return '用法：\n' +
    '启动 BasketCut：npm start\n' +
    '停止 BasketCut：npm stop\n' +
    '高级启动：npm run local:start -- --config /绝对路径/basketcut.local.json\n' +
    '高级停止：npm run local:stop -- --config /绝对路径/basketcut.local.json';
}

function defaultDataDirectory(platform = process.platform, env = process.env, homeDirectory = os.homedir()) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(homeDirectory)) throw new Error('无法确定 BasketCut 数据目录');
  if (platform === 'darwin') return pathApi.join(homeDirectory, 'Library', 'Application Support', 'BasketCut');
  if (platform === 'win32') {
    const appData = typeof env.APPDATA === 'string' && pathApi.isAbsolute(env.APPDATA)
      ? env.APPDATA
      : pathApi.join(homeDirectory, 'AppData', 'Roaming');
    return pathApi.join(appData, 'BasketCut');
  }
  const dataHome = typeof env.XDG_DATA_HOME === 'string' && pathApi.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : pathApi.join(homeDirectory, '.local', 'share');
  return pathApi.join(dataHome, 'basketcut');
}

function defaultConfig(options = {}) {
  return { schemaVersion: 1, dataDirectory: defaultDataDirectory(options.platform, options.env, options.homeDirectory), port: 0 };
}

function configArgument(args) {
  const index = args.indexOf('--config');
  if (index < 0 || !args[index + 1] || args.length !== 3) throw new Error(usage());
  if (!path.isAbsolute(args[index + 1])) throw new Error('配置文件必须使用绝对路径');
  return args[index + 1];
}

function resolveConfig(args, options = {}) {
  if (args.length === 2 && args[1] === '--default') return defaultConfig(options);
  return readConfig(configArgument(args));
}

async function main(args = process.argv.slice(2), io = console, options = {}) {
  const command = args[0];
  if (command === '--help' || command === '-h') { io.log(usage()); return null; }
  if (command !== 'start' && command !== 'stop') throw new Error(usage());
  const config = resolveConfig(args, options);
  if (command === 'stop') {
    await (options.requestStop || requestLocalWebStop)(config);
    io.log('BasketCut 本地服务正在安全停止。');
    return null;
  }
  const runtime = await (options.startRuntime || startLocalWebRuntime)(config);
  io.log(`BasketCut 本地服务已启动：${runtime.origin}`);
  io.log(`已请求系统打开浏览器；会话凭据不会写入终端。停止服务请使用${args[1] === '--default' ? ' npm stop' : ' local:stop 命令'}。`);
  let closing = false;
  async function stopFromTerminal() {
    if (closing) return;
    try {
      await runtime.stop();
      closing = true;
      io.log('BasketCut 本地服务已停止。');
    } catch (error) {
      io.error(error?.message || '停止失败');
    }
  }
  if (options.registerSignals !== false) {
    process.on('SIGINT', stopFromTerminal);
    process.on('SIGTERM', stopFromTerminal);
  }
  return runtime;
}

if (require.main === module) {
  main().catch(error => { console.error(error?.message || '本地服务启动失败'); process.exitCode = 1; });
}

module.exports = { configArgument, defaultConfig, defaultDataDirectory, main, resolveConfig, usage };
