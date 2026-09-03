const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");

test("未聚焦候选时原视频时间轴渲染三段式色块", () => {
  assert.match(app, /video && !previewClip && displayedSourceBlocks\.map/);
  assert.match(app, /className=\{`source-block \$\{block\.kind\}`\}/);
  assert.match(app, /className="source-block gap"/);
});

test("未导入或原视频移动时显示对应的可理解提示", () => {
  assert.match(app, /!video && <div className="timeline-empty">\{sourceStatus === "missing" \? "原视频已移动，请重新定位后继续编辑" : "导入视频后，时间轴会显示在这里"\}<\/div>/);
});

test("时间轴标题区展示自动识别 / 手动添加图例与缩放控件", () => {
  assert.match(app, /原视频时间轴/);
  assert.match(app, /className="source-legend"><i className="legend-dot automatic" \/>自动识别<\/span>/);
  assert.match(app, /className="source-legend"><i className="legend-dot manual" \/>手动添加<\/span>/);
  assert.match(app, /重置缩放/);
});

test("原视频时间轴具备横向滚动条", () => {
  assert.match(app, /className="source-scrollbar"/);
  assert.match(app, /className="source-scrollbar-thumb"/);
});

test("三段式色块与图例样式已定义", () => {
  assert.match(styles, /\.source-block \{/);
  assert.match(styles, /\.source-block\.automatic \{/);
  assert.match(styles, /\.source-block\.manual \{/);
  assert.match(styles, /\.source-block\.gap \{/);
  assert.match(styles, /repeating-linear-gradient\(45deg/);
  assert.match(styles, /\.source-legend \{/);
  assert.match(styles, /\.legend-dot\.automatic \{/);
  assert.match(styles, /\.legend-dot\.manual \{/);
  assert.match(styles, /\.source-scrollbar \{/);
  assert.match(styles, /\.source-scrollbar-thumb \{/);
});
