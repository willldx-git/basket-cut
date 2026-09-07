const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const styles = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");

test("篮球标记引导不复用画面篮球圆点类名", () => {
  assert.match(app, /className="marking-guide ball-guide"/);
  assert.doesNotMatch(app, /className="marking-guide ball"/);
  assert.match(styles, /\.marking-guide\.ball-guide\{/);
});

test("标记引导栏按中间工作区宽度换行且按钮不会被压缩", () => {
  assert.match(styles, /\.main-panel\{container-name:main-workspace;container-type:inline-size\}/);
  assert.match(styles, /\.marking-guide\{display:grid;grid-template-columns:minmax\(0,1fr\) auto;min-width:0\}/);
  assert.match(styles, /@container main-workspace \(max-width:760px\)/);
  assert.match(styles, /\.marking-guide>div:last-child\{width:100%;justify-self:start\}/);
  assert.match(styles, /\.marking-guide button\{white-space:nowrap\}/);
});

test("窄中间工作区的标题说明可以独占一行", () => {
  assert.match(styles, /\.viewer-heading\{height:auto;min-height:29px;align-items:flex-start;flex-wrap:wrap;padding-bottom:6px\}/);
  assert.match(styles, /\.viewer-heading span\{flex-basis:100%;text-align:left\}/);
});

test("顶部调试模式开关不属于 macOS 标题栏拖拽区，可真实点击", () => {
  assert.match(styles, /\.topbar input\{-webkit-app-region:no-drag\}/);
});
