const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function helpers() {
  const source = fs.readFileSync(path.join(__dirname, "../src/debug-panel-layout.ts"), "utf8");
  const js = source.replace(/: boolean/g, "").replace(/export function/g, "function");
  return import(`data:text/javascript;base64,${Buffer.from(`${js}\nexport { debugPanelLayout, debugModeToggleState };`).toString("base64")}`);
}

test("普通模式完全隐藏右侧面板和把手，并让主工作区铺满", async () => {
  const { debugPanelLayout } = await helpers();
  assert.deepEqual(debugPanelLayout(false, false), { showPanel: false, showHandle: false, workspaceCollapsed: true });
  assert.deepEqual(debugPanelLayout(false, true), { showPanel: false, showHandle: false, workspaceCollapsed: true });
});

test("开启调试自动展开专用面板，调试中仍允许用户折叠", async () => {
  const { debugPanelLayout, debugModeToggleState } = await helpers();
  assert.deepEqual(debugModeToggleState(true), { debugModeEnabled: true, rightPanelCollapsed: false });
  assert.deepEqual(debugPanelLayout(true, false), { showPanel: true, showHandle: true, workspaceCollapsed: false });
  assert.deepEqual(debugPanelLayout(true, true), { showPanel: true, showHandle: true, workspaceCollapsed: true });
});

test("App 不再渲染普通模式旧右栏，导出方式和目录仍由导出弹窗提供", () => {
  const app = fs.readFileSync(path.join(__dirname, "../src/App.tsx"), "utf8");
  assert.doesNotMatch(app, /!rightPanelCollapsed && !debugModeEnabled/);
  assert.match(app, /debugLayout\.showPanel && <aside/);
  assert.match(app, /className="export-dialog"/);
  assert.match(app, /<span>导出方式<\/span>/);
  assert.match(app, /<span>导出目录<\/span>/);
});
