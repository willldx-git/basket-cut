const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");

test("未聚焦候选时显示完整原视频时间轴轨道", () => {
  assert.match(app, /video && !previewClip && <div className="timeline-source-track"/);
  assert.match(app, /完整原视频时间轴，总时长/);
  assert.match(app, /完整原视频<\/strong><small>/);
});

test("未导入或原视频移动时显示对应的可理解提示", () => {
  assert.match(app, /!video && <div className="timeline-empty">\{sourceStatus === "missing" \? "原视频已移动，请重新定位后继续编辑" : "导入视频后，时间轴会显示在这里"\}<\/div>/);
  assert.doesNotMatch(app, /点击时间轴定位；添加片段后可拖动调整/);
});

test("原视频轨道铺满当前时间轴并位于播放轴下方", () => {
  assert.match(styles, /\.timeline-source-track \{/);
  assert.match(styles, /width: 100%;/);
  assert.match(styles, /height: 70px;/);
  assert.match(styles, /z-index: 1;/);
});
