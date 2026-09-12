#!/usr/bin/env node
const path = require('node:path');
const { readConfig, requestLocalWebStop, startLocalWebRuntime } = require('./local-web-runtime.cjs');

function usage() {
  return '用法：npm run local:start -- --config /绝对路径/basketcut.local.json\n' +
    '停止：npm run local:stop -- --config /绝对路径/basketcut.local.json';
}

function configArgument(args) {
  const index = args.indexOf('--config');
  if (index < 0 || !args[index + 1] || args.length !== 3) throw new Error(usage());
  if (!path.isAbsolute(args[index + 1])) throw new Error('配置文件必须使用绝对路径');
  return args[index + 1];
}

async function main(args = process.argv.slice(2), io = console) {
  const command = args[0];
  if (command === '--help' || command === '-h') { io.log(usage()); return null; }
  if (command !== 'start' && command !== 'stop') throw new Error(usage());
  const config = readConfig(configArgument(args));
  if (command === 'stop') {
    await requestLocalWebStop(config);
    io.log('BasketCut 本地服务正在安全停止。');
    return null;
  }
  const runtime = await startLocalWebRuntime(config);
  io.log(`BasketCut 本地服务已启动：${runtime.origin}`);
  io.log('已请求系统打开浏览器；会话凭据不会写入终端。停止服务请使用 local:stop 命令。');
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
  process.on('SIGINT', stopFromTerminal);
  process.on('SIGTERM', stopFromTerminal);
  return runtime;
}

if (require.main === module) {
  main().catch(error => { console.error(error?.message || '本地服务启动失败'); process.exitCode = 1; });
}

module.exports = { configArgument, main, usage };
