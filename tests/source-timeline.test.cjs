const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");
const stylesMain = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
const layout = fs.readFileSync(path.join(__dirname, "..", "src", "timeline-source-layout.ts"), "utf8");
const rules = fs.readFileSync(path.join(__dirname, "..", "electron", "clip-rules.cjs"), "utf8");

test("未聚焦候选时原视频时间轴渲染三段式色块", () => {
  assert.match(app, /video && !previewClip && displayedSourceBlocks\.map/);
  assert.match(app, /className=\{`source-block \$\{block\.kind\} \$\{draft \? "dragging" : ""\} \$\{manualAdd \? "blocked" : ""\}`\}/);
  assert.match(app, /className="source-block gap"/);
});

test("未导入或原视频移动时显示对应的可理解提示", () => {
  assert.match(app, /!video && <div className="timeline-empty">\{sourceStatus === "missing" \? "原视频已移动，请重新定位后继续编辑" : "导入视频后，时间轴会显示在这里"\}<\/div>/);
});

test("时间轴标题区展示自动识别 / 手动添加图例与缩放控件", () => {
  assert.match(app, /原视频时间轴/);
  assert.match(app, /className="source-legend"><i className="legend-dot automatic" \/>自动识别<\/span>/);
  assert.match(app, /className="source-legend"><i className="legend-dot manual" \/>手动添加<\/span>/);
});

test("原视频时间轴具备横向滚动条", () => {
  assert.match(app, /className="source-scrollbar"/);
  assert.match(app, /className="source-scrollbar-thumb"/);
});

test("新建、重新导入和恢复项目都会按当前视频重置原视频时间轴视口", () => {
  assert.match(app, /const sourceViewport = defaultSourceViewport\(result\.video\?\.duration \?\? restoredProject\.sourceVideo\?\.duration \?\? 0\);/);
  assert.match(app, /setSourceTimelineVisibleSeconds\(sourceViewport\.visibleSeconds\);/);
  assert.match(app, /setSourceTimelineScrollLeft\(sourceViewport\.scrollLeft\);/);
  assert.match(app, /setSourceTimelineVisibleSeconds\(300\);\s*setSourceTimelineScrollLeft\(0\);/);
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
  assert.match(app, /disabled=\{!manualDraftRange \|\| manualDraftOverlap\} onClick=\{confirmManualAdd\}>确认添加<\/button>/);
  assert.match(app, /className="manual-add-range"/);
  assert.match(app, /web\.addManualClip\(project, \{ start: range\.start, duration: range\.duration, name \}\)/);
  assert.doesNotMatch(app, /web\.addManualClip\(project, \{ \.\.\.range, name \}\)/);
});

test("手动添加：入口常驻时间轴上方操作栏、hover 实时预览、已有片段禁止设点并提示", () => {
  // 入口启动按钮常驻时间轴上方操作栏（heading-actions），而非下方
  assert.match(app, /onClick=\{startManualAdd\}>＋ 手动添加进球片段<\/button>/);
  // 下方操作栏仅在手动添加进行中渲染（取消 / 确认）
  assert.match(app, /\{manualAdd && \(\s*<div className="manual-add-operation-bar">/);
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
  // 手动片段创建时携带独立的 feedbackIdentity（D-9 漏检闭环），但仍不携带 confidence。
  assert.match(app, /selected: true,\s*source: "manual",[\s\S]*?feedbackIdentity: randomUUID\(\),[\s\S]*?\};/);
  assert.doesNotMatch(app, /feedbackIdentity: crypto\.randomUUID\(\)/, "手动片段必须经兼容封装生成身份，不得直接调用 Web Crypto randomUUID");
  assert.match(app, /review\.status === "confirmed_goal" \? "高可信进球" : "等待确认",/);
});

test("九点交互增强：刻度取整 / 编辑页手动蓝 / 滚动条拖拽 / 列表联动 / 重叠拦截", () => {
  // 9. 刻度尺改用整数 mm:ss（去 .0）
  assert.match(app, /function formatTimelineTick/);
  assert.match(app, /formatTimelineTick\(tick\.time\)/);
  // 4. 手动片段标签蓝色
  assert.match(stylesMain, /em\.manual-added\{color:#6f9cff/);
  // 6. 编辑页时间轴手动片段加 manual 类并蓝色
  assert.match(styles, /\.timeline-clip\.manual \{/);
  assert.match(app, /clip\.source === "manual" \? "manual" : ""/);
  // 3. 横向滚动条支持拖拽
  assert.match(app, /function startSourceScrollDrag/);
  assert.match(app, /onPointerDown=\{startSourceScrollDrag\}/);
  // 5. 点击片段列表联动滚动到顶端
  assert.match(app, /scrollIntoView\(\{ block: "start", behavior: "smooth" \}\)/);
  // 8. 范围重叠时红气泡拦截 + 确认拦截
  // 8b. manualDraftOverlap 必须基于 manualDraftStart/End（waiting-end 时用 pointerTime）
  assert.match(app, /const manualDraftOverlap = manualDraftStart !== null && manualDraftEnd !== null && manualDraftEnd > manualDraftStart && video/);
  assert.match(app, /clips\.some\(\(clip\) => !clip\.isDeleted && clip\.start < manualDraftEnd && clip\.start \+ clip\.duration > manualDraftStart\)/);
  // 8c. 滚动条纤细（8px）且按需悬浮：timeline-box 不再为它预留 padding-bottom
  assert.doesNotMatch(styles, /\.timeline-box \{[^}]*padding-bottom/);
  assert.match(styles, /\.source-scrollbar \{[^}]*height: 8px/);
  assert.match(app, /manualDraftOverlap && <div className="manual-add-bubble blocked"/);
  assert.match(app, /if \(manualDraftOverlap\) \{ setToast\("范围内存在其他片段/);
  // 7. 重叠提示样式（编辑页不渲染入口已由 manualAdd && 守卫）
  assert.match(styles, /\.manual-add-overlap \{/);
});

test("六点复查：把手锚点 / 缩放上限 40px / 刻度跳档 / 红轴体覆盖片段条 / 拖动预览", () => {
  // 1. 原视频片段左右把手：必须锚定片段两端（left:0 / left:100%）并垂直撑满片段条
  assert.match(styles, /\.source-trim-handle\.left \{ left: 0;/);
  assert.match(styles, /\.source-trim-handle\.right \{ left: 100%;/);
  assert.match(styles, /\.source-trim-handle \{\n[^}]*top: 0;\n[^}]*bottom: 0;/);
  // 0115：源视频把手与编辑页完全对齐（16px 命中区、细条 left 6px）。
  assert.match(styles, /\.source-trim-handle\s*\{[\s\S]*?width:\s*16px[\s\S]*?\}/);
  assert.match(styles, /\.source-trim-handle\.left \{ left: 0; transform: none; \}/);
  assert.match(styles, /\.source-trim-handle\.right \{ left: 100%; transform: translateX\(-100%\); \}/);
  assert.match(styles, /\.source-trim-handle::after\s*\{[\s\S]*?left:\s*6px[\s\S]*?\}/);
  // 确保编辑页把手保持同样的边距参数，作为视觉一致性锚点
  assert.match(styles, /\.trim-handle\s*\{[\s\S]*?width:\s*16px[\s\S]*?\}/);
  assert.match(styles, /\.trim-handle::after\s*\{[\s\S]*?left:\s*6px[\s\S]*?\}/);
  // 父级 .source-block 不能 overflow:hidden，否则把手被裁掉
  assert.doesNotMatch(styles, /\.source-block \{\n[^}]*overflow: hidden;/);
  assert.match(app, /className="source-trim-handle left"/);
  assert.match(app, /className="source-trim-handle right"/);
  // 手动添加态不渲染把手
  assert.match(app, /\{!manualAdd && <>/);
  // 拖拽边界：不越过相邻片段，允许在 gap 内移动，最短 0.2s
  assert.match(app, /const leftBound = index > 0 \? sorted\[index - 1\]\.start \+ sorted\[index - 1\]\.duration : 0;/);
  assert.match(app, /const rightBound = index >= 0 && index < sorted\.length - 1 \? sorted\[index \+ 1\]\.start : video\.duration;/);
  // 0098 升级：拖动边界防御，左邻/右邻太近时贴 maxStart/minEnd 保证 duration >= 0.2（不再简单 clamp）
  assert.match(app, /start = leftBound > maxStart \? maxStart : clamp\(clip\.start \+ delta, leftBound, maxStart\);/);
  assert.match(app, /const end = rightBound < minEnd \? minEnd : clamp\(desiredEnd, minEnd, rightBound\);/);

  // 2. 缩放上限：保证屏幕上最窄片段块 >= MIN_SOURCE_CLIP_PX(40) 像素
  assert.match(app, /const MIN_SOURCE_CLIP_PX = 40;/);
  assert.match(app, /function sourceMaxVisibleSeconds\(\)/);
  assert.match(app, /Math\.min\(\.\.\.active\.map\(\(clip\) => clip\.duration\)\)/);
  assert.match(app, /return clamp\(\(shortest \* width\) \/ MIN_SOURCE_CLIP_PX, MIN_VISIBLE_SECONDS, MAX_VISIBLE_SECONDS\);/);
  // 上限经由 clampVisibleSeconds 的 maxOverride 生效
  assert.match(layout, /maxOverride\?: number/);
  assert.match(app, /clampVisibleSeconds\(Number\(event\.target\.value\), video\.duration, undefined, sourceMaxVisibleSeconds\(\)\)/);
  assert.match(app, /clampVisibleSeconds\(next\.visibleSeconds, video\?\.duration \?\? 0, undefined, sourceMaxVisibleSeconds\(\)\)/);

  // 3. 刻度跳档：可见秒数越大，主刻度间隔越粗，避免数字堆叠
  assert.match(app, /duration <= 3 \? 0\.5/);
  assert.match(app, /: duration <= 240 \? 30/);

  // 4. 红色进球轴体精确覆盖片段条区域：容器 .timeline-box 生效高度 96px，片段条 27~83px → bottom: 13px
  assert.match(styles, /\.goal-event-marker \{[^}]*top: 27px; bottom: 13px;/);
  // 防回归：.timeline-box 有多条高度定义，生效值取最后一条 96px。
  // 若误按 112px 推算会得到 bottom:29px，红线只覆盖 27~67px（40px），反而比片段条更短。
  assert.match(styles, /\.timeline-box \{ height: 96px; \}/);

  // 5. 编辑页拖把手实时预览（start / end / move 三处）+ 不越 AI 范围
  assert.match(app, /previewVideoTemporarily\(start\);/);
  assert.match(app, /previewVideoTemporarily\(end\);/);
  assert.match(app, /previewVideoTemporarily\(timeAtClientX\(event\.clientX\)\);/);

  // 6. 原视频拖把手时画面跟随
  assert.match(app, /seekVideo\(drag\.kind === "source-trim-start" \? start : clip\.start \+ duration, true, true\);/);

  // 7. 把手 click 冒泡拦截：点把手不能跳到编辑页（必须在 source-block 的 onClick 中判断 event.target === currentTarget）
  assert.match(app, /if \(event\.target === event\.currentTarget\) focusSourceClip\(\);/);
  // 8. 拖动中把手不消失：.timeline-content.dragging 必须强制 .source-trim-handle opacity:1
  assert.match(styles, /\.timeline-content\.dragging \.source-trim-handle[\s\S]*?\{[\s\S]*?opacity: 1/);
  // 9. 把手 7px 越界不被裁：.tracks 容器不能再 overflow-x: hidden（主面板已 hidden）
  assert.doesNotMatch(styles, /\.tracks \{[^}]*overflow-x: hidden/);
  assert.match(styles, /\.tracks \{[^}]*overflow-x: visible/);

  // 10. 拖动中 clip 被删/不在 filtered 列表时必须清理 draft，防止 UI 卡在旧值
  assert.match(app, /if \(!clip\) \{ setSourceTrimDraft\(null\); return; \}/);
  // 11. startSourceTrimDrag 必须记录 returnPlayhead，blocked 路径可恢复
  assert.match(app, /returnPlayhead: playheadSeconds,/);
  // 12. duration 防御：左邻太近时贴 maxStart（保证 duration >= 0.2），不强行越过左邻
  assert.match(app, /start = leftBound > maxStart \? maxStart : clamp\(clip\.start \+ delta, leftBound, maxStart\);/);
  // 13. blocked 路径必须 seekVideo 恢复原 playhead
  assert.match(app, /seekVideo\(drag\.returnPlayhead \?\? playheadSeconds, true\)/);
});

test("0100 复查：邻居边界同口径、拖动异常路径统一恢复播放头", () => {
  // Bug1（高）：拖把手的邻居边界必须与 buildSourceBlocks（渲染）和后端 occupyingRanges 同口径。
  // 之前只过滤 isDeleted，被标记误报、时间轴上根本不显示的片段仍挡住拖动 → 看得见的空白拖不过去。
  assert.match(app, /const sorted = occupyingSourceClips\(clips\);/);
  assert.match(app, /import \{ buildSourceBlocks, occupyingSourceClips,/);
  assert.match(layout, /export function occupyingSourceClips/);
  assert.match(layout, /reviewStatus !== "false_positive"/);

  // Bug2（中）：编辑页 trim/move 拖动中 clip 消失要清 timelineDraft（0098 只修了 source-trim 分支）。
  assert.match(app, /if \(!clip\) \{ setTimelineDraft\(null\); return; \}/);
  assert.match(app, /if \(!clip\) \{ setSourceTrimDraft\(null\); return; \}/);

  // Bug3（中）：所有落盘前的异常/待确认路径都要回到拖动前的 playhead，
  // 否则取消时画面停在新位置或跳到片段中心，跟用户拖之前看到的不是一帧。
  assert.match(app, /if \(!current \|\| !video\) \{ setSourceTrimDraft\(null\); seekVideo\(drag\.returnPlayhead \?\? playheadSeconds, true\); return; \}/);
  assert.match(app, /if \(!current \|\| !video\) \{ setTimelineDraft\(null\); seekVideo\(drag\.returnPlayhead \?\? playheadSeconds, true\); return; \}/);
  // source-trim 的 needs-confirmation 分支：清 draft 后先回到原位再弹确认条。
  // 注意：plan.status === "needs-confirmation" 在 requestClipRangeChange 里也出现，
  // 必须从 finishTimelineDragByPointer 的 source-trim 分支起算，否则匹配到错误分支。
  const stBranch = app.indexOf('if (drag.kind === "source-trim-start" || drag.kind === "source-trim-end")', app.indexOf('async function finishTimelineDragByPointer'));
  assert.ok(stBranch > 0);
  const stConfirm = app.indexOf('plan.status === "needs-confirmation"', stBranch);
  const confirmWindow = app.slice(stConfirm, stConfirm + 260);
  assert.match(confirmWindow, /setSourceTrimDraft\(null\)/);
  assert.match(confirmWindow, /seekVideo\(drag\.returnPlayhead \?\? playheadSeconds, true\)/);
  assert.ok(confirmWindow.indexOf('seekVideo') > confirmWindow.indexOf('setSourceTrimDraft'));
  // 旧的裸 return 不应残留
  assert.doesNotMatch(app, /if \(!finalClip\) \{ setSourceTrimDraft\(null\); return; \}/);
});

test("0115 回归：原视频与片段编辑时间轴使用一致的内嵌把手", () => {
  assert.match(styles, /\.source-trim-handle\s*\{[\s\S]*?width:\s*16px/);
  assert.match(styles, /\.source-trim-handle::after\s*\{[\s\S]*?left:\s*6px[\s\S]*?background:\s*#fff6d2[\s\S]*?box-shadow:\s*0 0 0 1px #8a5b1b, 0 0 6px #ffbd5960/);
  assert.match(styles, /\.source-trim-handle\.left\s*\{[\s\S]*?left:\s*0/);
  assert.match(styles, /\.source-trim-handle\.right\s*\{[\s\S]*?left:\s*100%[\s\S]*?transform:\s*translateX\(-100%\)/);
  assert.match(styles, /\.trim-handle\s*\{[\s\S]*?width:\s*16px/);
  assert.match(styles, /\.trim-handle::after\s*\{[\s\S]*?left:\s*6px[\s\S]*?background:\s*#fff6d2[\s\S]*?box-shadow:\s*0 0 0 1px #8a5b1b, 0 0 6px #ffbd5960/);
});

test("0115 回归：原视频片段右缘保留自身边框与圆角，不使用深色压盖线", () => {
  assert.match(styles, /\.source-block\s*\{[\s\S]*?border-radius:\s*5px/);
  assert.doesNotMatch(styles, /\.source-block\.(?:automatic|manual)\s*\{[^}]*border-right:\s*2px solid #0c111a/s);
  assert.doesNotMatch(styles, /\.source-block\.(?:automatic|manual):(?:hover|focus-visible)[^}]*border-right-color:\s*#0c111a/s);
});

test("0102：拖动中被拖片段浮起，不再被其它片段压盖", () => {
  // 根因：source-block 是 position:absolute + z-index:2，会创建独立堆叠上下文，
  // 把手(z=10)只在该上下文内比较，无法盖过后渲染的兄弟块 —— 向左拖右把手时被后面的片段压住。
  // 修法：拖动中非拖动片段沉到 z=1、被拖片段升到 z=3；且 JSX 必须真的挂上 dragging
  // （此前 .source-block.dragging 这套 CSS 从未被匹配，是死代码）。
  assert.match(styles, /\.timeline-content\.dragging \.source-block \{ z-index: 1; \}/);
  assert.match(styles, /\.timeline-content\.dragging \.source-block\.dragging \{ z-index: 3;/);
  assert.match(app, /className=\{`source-block \$\{block\.kind\} \$\{draft \? "dragging" : ""\}/);
  // draft 必须在 map 内先算出来，才能驱动 dragging class
  assert.match(app, /const draft = sourceTrimDraft && sourceTrimDraft\.clipId === block\.clipId \? sourceTrimDraft : null;/);
});

test("0102：源视频拖动禁止联动相邻片段（不交叉、不合并）", () => {
  // Web 运行时必须把 source 上下文交给服务端权威规则；Electron 回退必须显式关闭邻段联动。
  // 越界由对应规则直接 blocked，绝不改动其它片段的边界。
  assert.match(app, /previewClipRangeChange\(before, current,[\s\S]*?, "source"\)/);
  assert.match(app, /allowNeighborShift: context === "clip"/);
  assert.match(rules, /const allowNeighborShift = options\.allowNeighborShift !== false;/);
  assert.match(rules, /已贴齐相邻片段/);
  // 后端邻居判定必须与渲染侧同口径：软删除 / 误报片段不挡路
  assert.match(rules, /function isOccupyingClip/);
  assert.match(rules, /clip\.reviewStatus !== "false_positive"/);
  assert.match(rules, /const nearestOccupying = \(offset\) =>/);
  // 旧的下标取邻居写法不能残留
  assert.doesNotMatch(rules, /const previous = next\[currentIndex - 1\];/);
  assert.doesNotMatch(rules, /const following = next\[currentIndex \+ 1\];/);
});

test("0102：源视频 trim 后同步编辑页视口（两处长度一致）", () => {
  // 此前 source-trim 落盘只 setClips，编辑页的时间轴视口仍是旧长度算出来的值，
  // 点进编辑页看到的还是调整前的范围 —— 表现为「源视频轴与编辑页不联动、长度不一致」。
  assert.match(app, /function applyClipViewport\(clip: Clip\)/);
  assert.match(app, /applyClipViewport\(clip\);\s*setManualAdd\(null\);/);
  assert.match(app, /if \(finalClip\.id === activeClipId\) applyClipViewport\(finalClip\);/);
  // focusClip 复用同一函数，保证「点进编辑页」与「源视频轴调整」走完全相同的口径
  const focus = app.slice(app.indexOf("function focusClip("), app.indexOf("function focusClip(") + 320);
  assert.match(focus, /applyClipViewport\(clip\)/);
  assert.doesNotMatch(focus, /setTimelineVisibleSeconds\(Math\.max\(2, Math\.min\(6, clip\.duration\)\)\);/);
});

test("0102：撤销 / 回退按钮", () => {
  assert.match(app, /function pushClipHistory\(\)/);
  assert.match(app, /function undoClipChange\(\)/);
  assert.match(app, /function redoClipChange\(\)/);
  // 按钮：图标按钮，沿用 .tool 样式，栈空时禁用
  assert.match(app, /className="tool history-button"[^>]*disabled=\{!clipHistoryPast\.length\} onClick=\{undoClipChange\}/);
  assert.match(app, /className="tool history-button"[^>]*disabled=\{!clipHistoryFuture\.length\} onClick=\{redoClipChange\}/);
  assert.match(stylesMain, /\.tool\.history-button \{/);
  assert.match(stylesMain, /\.tool\.history-button svg \{/);
  // 撤销 / 回退必须是双向对称的（进栈 / 出栈都带 toast 反馈）
  assert.match(app, /setToast\("已撤销上一步调整"\)/);
  assert.match(app, /setToast\("已恢复下一步调整"\)/);
  // 任何一次落盘都要入栈，并清空重做链
  assert.match(app, /function commitClipRanges\([\s\S]*?\) \{\s*pushClipHistory\(\);/);
  assert.match(app, /function pushClipHistory\(\) \{\s*setClipHistoryPast\([\s\S]*?\);\s*setClipHistoryFuture\(\[\]\);/);
  // 手动添加 / 删除 / 恢复片段同样要入栈
  assert.match(app, /async function removeActiveClip\(\) \{\s*if \(!activeClip\) return;/);
  assert.match(app, /web\.changeClipState\(project, activeClip\.id, "delete"\)/);
  assert.match(app, /pushClipHistory\(\);/);
  assert.match(app, /async function removeClipById\(id: Clip\["id"\]\)/);
  assert.match(app, /web\.changeClipState\(project, id, "delete"\)/);
  assert.match(app, /async function restoreDeletedClip\(clipId: Clip\["id"\]\)/);
  assert.match(app, /web\.changeClipState\(project, clipId, "restore"\)/);
  assert.match(app, /async function confirmManualAdd\(\)/);
  assert.match(app, /web\.addManualClip\(project, \{ start: range\.start, duration: range\.duration, name \}\)/);
  assert.match(app, /setClips\(\(items\) => sortClips\(\[\.\.\.items, clip\]\)\);/);
});

test("0102：所有可点击按钮补齐 hover 态 + 重新识别按钮改白字", () => {
  // 李总反馈：只有播放按钮有 hover，其余按钮鼠标移上去毫无反馈。
  // 重新识别按钮可点击时文字是灰的（#657184），应改为浅白，与 ready 态（橙底黑字）区分。
  assert.doesNotMatch(stylesMain, /\.setup-detect-button\{[^}]*color:#657184/);
  assert.match(stylesMain, /\.setup-detect-button\{[^}]*color:#c9d0da/);
  const required = [
    [stylesMain, ".setup-detect-button:hover"],
    [stylesMain, ".setup-detect-button.ready:hover"],
    [stylesMain, ".primary-button:hover"],
    [stylesMain, ".outline-button:hover"],
    [stylesMain, ".tool:hover"],
    [stylesMain, ".delete-button:hover"],
    [stylesMain, ".export-directory:hover"],
    [stylesMain, ".marking-guide button:hover"],
    [stylesMain, ".nudge-row button:hover"],
    [stylesMain, ".setup-step>button:hover"],
    [stylesMain, ".source-reimport:hover"],
    [stylesMain, ".text-button:hover"],
    [stylesMain, ".clip-primary-actions button:hover"],
    [styles, ".ball-mark-actions button:hover"],
    [styles, ".candidate-toolbar button:hover"],
    [styles, ".export-conflict button:hover"],
    [styles, ".export-destination button:hover"],
    [styles, ".export-dialog > footer button:hover"],
    [styles, ".export-dialog > header button:hover"],
    [styles, ".optional-correction button:hover"],
    [styles, ".region-actions button:hover"],
    [styles, ".regression-review-dialog > footer button:hover"],
    [styles, ".regression-review-dialog > header button:hover"],
    [styles, ".source-missing .source-info > button:hover"],
    [styles, ".viewer-empty button:hover"],
  ];
  for (const [source, selector] of required) {
    // 两种写法都要认：压缩格式 `.tool:hover{`、展开格式 `.tool:hover {`，
    // 以及逗号分组 `.setup-step>button:hover,.source-reimport:hover{`。
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.ok(new RegExp(escaped + "\\s*[,{]").test(source), `缺少 hover 规则：${selector}`);
  }
});

test("0102：拖动中 gap 块实时重算，缩短不露空白", () => {
  // 根因：buildSourceBlocks 若基于原始 clips 计算，拖动中被拖片段边界变了但 gap 块
  // 停在旧位置，缩短处露出父容器背景（空白）。修法：把 sourceTrimDraft 应用到对应
  // clip 后再算分块，gap 块实时重算、始终贴合被拖片段右缘，铺满整条轨道。
  assert.match(app, /const sourceBlocks = video/);
  assert.match(app, /sourceTrimDraft\s*\?\s*clips\.map/);
  assert.match(app, /clip\.id === sourceTrimDraft\.clipId/);
  assert.match(app, /start: sourceTrimDraft\.start, duration: sourceTrimDraft\.duration/);
  // 旧的「基于原始 clips」调用形式必须不存在，否则 gap 块不会跟着 draft 走
  assert.doesNotMatch(app, /buildSourceBlocks\(clips, video\.duration\)/);
});

test("0115：贴齐片段不合并且右缘不使用深色压盖线", () => {
  // 数据层：贴齐（gap=0）不合并，只有真正重叠才合并
  assert.doesNotMatch(layout, /range\.start <= last\.end \+ SOURCE_EPSILON/);
  assert.match(layout, /range\.start < last\.end/);
  // 视觉层保留色块自身 1px 边框与圆角；不再用 2px 深色线覆盖右缘。
  assert.match(styles, /\.source-block\.automatic \{[^}]*border: 1px solid #e8a331/);
  assert.match(styles, /\.source-block\.manual \{[^}]*border: 1px solid #8fb0ff/);
  assert.doesNotMatch(styles, /border-right: 2px solid #0c111a/);
  assert.doesNotMatch(styles, /border-right-color: #0c111a/);
});
