const test = require("node:test");
const assert = require("node:assert/strict");
const { createDefaultProcessControl } = require("../electron/platform-process-control.cjs");

test("POSIX 默认进程控制保持暂停、继续和终止信号语义", () => {
  const signals = [];
  const processHandle = { pid: 12, kill: (signal) => { signals.push(signal); return true; } };
  const priorities = [];
  const control = createDefaultProcessControl({ platform: "darwin", setPriority: (...args) => priorities.push(args) });
  assert.equal(control.pause(processHandle), true);
  assert.equal(control.resume(processHandle), true);
  assert.equal(control.terminate(processHandle, { resumeFirst: true }), true);
  assert.equal(control.lowerPriority(processHandle), true);
  assert.deepEqual(signals, ["SIGSTOP", "SIGCONT", "SIGCONT", "SIGTERM"]);
  assert.deepEqual(priorities, [[12, 10]]);
});

test("Windows 默认能力不会伪装支持 POSIX 暂停与继续", () => {
  const signals = [];
  const processHandle = { pid: 9, kill: (signal) => { signals.push(signal); return true; } };
  const control = createDefaultProcessControl({ platform: "win32", setPriority: () => {} });
  assert.equal(control.pause(processHandle), false);
  assert.equal(control.resume(processHandle), false);
  assert.equal(control.terminate(processHandle, { resumeFirst: true }), true);
  assert.deepEqual(signals, ["SIGTERM"]);
});

test("无效或已退出进程返回 false 而不抛出", () => {
  const control = createDefaultProcessControl({ platform: "linux", setPriority: () => { throw new Error("gone"); } });
  assert.equal(control.pause(null), false);
  assert.equal(control.terminate({ kill: () => { throw new Error("gone"); } }), false);
  assert.equal(control.lowerPriority({ pid: 1 }), false);
});
