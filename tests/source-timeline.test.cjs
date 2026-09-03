const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");
const stylesMain = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");

test("未聚焦候选时原视频时间轴渲染三段式色块", () => {
  assert.match(app, /video && !previewClip && displayedSourceBlocks\.map/);
  assert.match(app, /className=\{`source-block \$\{block\.kind\} \$\{manualAdd \? "blocked" : ""\}`\}/);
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

test("手动添加模式渲染草稿选区、跟随光标轴与起终点气泡", () => {
  assert.match(app, /className="manual-add-draft"/);
  assert.match(app, /className="manual-add-cursor"/);
  assert.match(app, /className=\{`manual-add-bubble \$\{pointerInsideExisting \? "blocked" : ""\}`\}/);
  assert.match(app, /manualAdd\.phase === "waiting-start" \? "设置起点" : "设置终点"/);
  assert.match(app, /className="manual-add-handle start"/);
  assert.match(app, /className="manual-add-handle end"/);
});

test("手动添加操作栏含取消与确认按钮，确认仅在起终点确定后可用", () => {
  assert.match(app, /className="manual-add-operation-bar"/);
  assert.match(app, /onClick=\{cancelManualAdd\}>取消<\/button>/);
  assert.match(app, /disabled=\{!manualDraftRange\} onClick=\{confirmManualAdd\}>确认添加<\/button>/);
  assert.match(app, /className="manual-add-range"/);
});

test("手动添加：入口常驻时间轴下方操作栏、hover 实时预览、已有片段禁止设点并提示", () => {
  // 入口启动按钮常驻时间轴下方操作栏（不再位于左侧列表底部）
  assert.match(app, /<div className="manual-add-operation-bar">\s*\{manualAdd \? \(/);
  assert.match(app, /onClick=\{startManualAdd\}>＋ 手动添加进球片段<\/button>/);
  // hover 时间轴时上方画面实时预览
  assert.match(app, /function handleManualAddHover\([\s\S]*?\) \{\s*if \(!video\) return;\s*const time = timeAtClientX\(event\.clientX\);\s*setManualAddPointerTime\(time\);\s*setHoverPreviewTime\(time\);\s*previewVideoTemporarily\(time\);\s*\}/);
  // 已有片段判定与点击拦截
  assert.match(app, /function isTimeInsideExistingClip\(time: number\): boolean/);
  assert.match(app, /if \(isTimeInsideExistingClip\(time\)\) \{ setToast\("此处已有片段，请移到空白区域"\); return; \}/);
  // 已有片段在手动添加态需放开 pointerdown，使点击能冒泡到 handleManualAddClick 触发上述 toast 拦截（可达性锁定）
  assert.match(app, /onPointerDown=\{\(event\) => \{ if \(!manualAdd\) event\.stopPropagation\(\); \}\}/);
  // hover 到已有片段时气泡提示，而非设置起点/终点
  assert.match(app, /const pointerInsideExisting = isTimeInsideExistingClip\(manualAddPointerTime\);/);
  assert.match(app, /pointerInsideExisting \? "此处已有片段，请移到空白区域" : manualAdd\.phase === "waiting-start" \? "设置起点" : "设置终点"/);
});

test("手动添加交互样式已定义（光标轴/气泡/选区/拖拽手柄/操作栏）", () => {
  assert.match(styles, /\.timeline-content\.manual-adding \{/);
  assert.match(styles, /\.manual-add-cursor \{/);
  assert.match(styles, /\.manual-add-bubble \{/);
  assert.match(styles, /\.manual-add-draft \{/);
  assert.match(styles, /\.manual-add-handle \{/);
  assert.match(styles, /\.manual-add-operation-bar \{/);
  assert.match(styles, /\.manual-add-operation-actions \{/);
});

test("手动片段与自动候选重叠时在列表展示冲突提示", () => {
  assert.match(app, /const pendingManualConflicts = video \? computeManualConflicts\(clips, video\.duration\) : \[\];/);
  assert.match(app, /conflictedManualClipIds\.has\(String\(clip\.id\)\) && <em className="manual-conflict">与自动候选重叠<\/em>/);
  assert.match(app, /pendingManualConflicts: overrides\.pendingManualConflicts \?\? pendingManualConflicts/);
  assert.match(stylesMain, /\.clip-copy em\.manual-conflict\{/);
  assert.match(app, /clip\.source === "manual" \? <em className="manual-added">手动添加<\/em>/);
});

test("手动片段创建时不携带 confidence 字段（仅自动识别候选有可信度）", () => {
  assert.match(app, /selected: true,\s*source: "manual",\s*\};/);
  assert.match(app, /review\.status === "confirmed_goal" \? "高可信进球" : "等待确认",/);
});
