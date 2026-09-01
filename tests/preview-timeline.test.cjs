const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");

test("视频预览移除浏览器原生 controls 并使用统一控制栏", () => {
  assert.match(app, /className="preview-control-bar"/);
  assert.match(app, /aria-label="视频播放控制栏"/);
  assert.match(app, /aria-label="后退一秒"/);
  assert.match(app, /aria-label="前进一秒"/);
  assert.doesNotMatch(app, /controls=\{!previewClip\}/);
  assert.doesNotMatch(app, /片段播放进度条/);
});

test("主轴、悬停预览轴和最新 seek 合并均有独立状态", () => {
  assert.match(app, /const \[playheadSeconds, setPlayheadSeconds\]/);
  assert.match(app, /const \[hoverPreviewTime, setHoverPreviewTime\]/);
  assert.match(app, /hoverSeekFrameRef/);
  assert.match(app, /requestAnimationFrame/);
  assert.match(app, /onPointerLeave=\{handleTimelineLeave\}/);
  assert.match(app, /hoverPreviewTime !== null && !previewPlaying/);
});

test("时间轴以实际片段范围为编辑轴，并保留 AI 范围做左右恢复", () => {
  assert.match(app, /const previewRangeStart = previewPlaybackStart/);
  assert.match(app, /const aiRangeStart = previewClip\?\.aiStart/);
  assert.match(app, /function restoreAiSide/);
  assert.match(app, /trim-bubble left/);
  assert.match(app, /trim-bubble right/);
  assert.match(app, /aria-label=\{`恢复片段开头/);
  assert.match(app, /aria-label=\{`恢复片段结尾/);
  assert.match(app, /onPointerDown=\{\(event\) => event\.stopPropagation\(\)\}/);
  assert.match(app, /event\.preventDefault\(\); event\.stopPropagation\(\); restoreAiSide\("left"\)/);
  assert.match(app, /commitClipRanges/);
});

test("拖动使用草稿范围、AI 硬边界和松手提交，避免实时重排时间轴", () => {
  assert.match(app, /type TimelineDraft/);
  assert.match(app, /const \[timelineDraft, setTimelineDraft\]/);
  assert.match(app, /const aiStart = clip\.aiStart \?\? initialStart/);
  assert.match(app, /const aiEnd = aiStart \+ \(clip\.aiDuration \?\? initialDuration\)/);
  assert.match(app, /const resistance =/);
  assert.match(app, /visualStart = initialStart/);
  assert.match(app, /visualDuration = Math\.max\(0\.2, duration - resistance\(rawStart, start\)\)/);
  assert.match(app, /setTimelineDraft\(\{ clipId: clip\.id/);
  assert.match(app, /setTimelineDraft\(null\)/);
  assert.match(app, /const displayedTimelineClips = timelineClips\.map/);
});

test("候选时间轴使用 2 至 6 秒可见范围、刻度和横向浏览", () => {
  assert.match(app, /function buildTimelineTicks/);
  assert.match(app, /const \[timelineVisibleSeconds, setTimelineVisibleSeconds\]/);
  assert.match(app, /function setCandidateTimelineVisibleSeconds/);
  assert.match(app, /候选时间轴可见范围/);
  assert.match(app, /aria-label="缩放候选时间轴"/);
  assert.doesNotMatch(app, /秒可见<\/span>/);
  assert.match(app, /min="2" max=\{candidateMaximumVisibleSeconds\}/);
  assert.match(app, /timeline-tick-grid/);
  assert.match(styles, /\.visible-range-control/);
  assert.match(styles, /\.timeline-tick-grid i\.major/);
});

test("预估进球点改为上方居中标签，移除显示全片和撤销重做", () => {
  assert.match(app, /预估进球点已在片段外/);
  assert.match(app, /function handleTimelineWheel/);
  assert.match(app, /className=\{`goal-event-marker/);
  assert.match(app, /const activeGoalOutsideViewport/);
  assert.match(app, /label-\$\{activeGoalLabelAlignment\}/);
  assert.doesNotMatch(app, /showWholeTimeline/);
  assert.doesNotMatch(app, /undoClipRangeChange/);
  assert.doesNotMatch(app, /redoClipRangeChange/);
  assert.doesNotMatch(app, /Command\+Z/);
  assert.match(styles, /\.hover-preview-head/);
  assert.match(styles, /\.timeline-content \.playhead \{[^}]*#a579ff/s);
  assert.match(styles, /\.trim-handle::after \{[^}]*height: 20px/s);
  assert.match(styles, /\.goal-event-marker span \{[^}]*background: transparent/s);
  assert.match(styles, /\.goal-event-marker\.label-start span/);
  assert.match(styles, /\.trim-bubble \{ top: 1px; width: 32px; height: 32px/);
  assert.match(styles, /\.trim-bubble-content \{[^}]*rotate\(-45deg\)/s);
});
