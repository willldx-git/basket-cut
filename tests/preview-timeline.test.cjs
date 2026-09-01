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
  assert.match(app, /commitClipRanges/);
});

test("预估进球点、缩放浏览与撤销重做文案和交互已接线", () => {
  assert.match(app, /预估进球点已在片段外/);
  assert.match(app, /function setZoomAt/);
  assert.match(app, /function handleTimelineWheel/);
  assert.match(app, /显示全片/);
  assert.match(app, /event\.metaKey && event\.key\.toLowerCase\(\) === "z"/);
  assert.match(styles, /\.hover-preview-head/);
  assert.match(styles, /\.timeline-content \.playhead \{[^}]*#a579ff/s);
  assert.match(styles, /\.trim-handle \{[^}]*opacity: 0/s);
});
