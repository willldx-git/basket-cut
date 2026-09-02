const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { resolveTrimPlayhead } = require("../src/timeline-playhead.ts");

test("左侧裁剪越过主播放轴，松手吸附到最终新起点", () => {
  assert.equal(resolveTrimPlayhead(0.5, { start: 1.5, duration: 2.5 }), 1.5);
});

test("右侧裁剪越过主播放轴，松手吸附到最终新终点", () => {
  assert.equal(resolveTrimPlayhead(3.5, { start: 0, duration: 2.5 }), 2.5);
});

test("播放轴仍在裁剪范围内或正好在边界时保持原位", () => {
  const range = { start: 1.5, duration: 2.5 };
  for (const time of [1.5, 2, 4]) assert.equal(resolveTrimPlayhead(time, range), time);
});

test("恢复扩大范围及连续裁剪不把范围内播放轴重置到起点", () => {
  assert.equal(resolveTrimPlayhead(2, { start: 0, duration: 4 }), 2);
  const first = resolveTrimPlayhead(0.5, { start: 1.5, duration: 2.5 });
  assert.equal(resolveTrimPlayhead(first, { start: 2.25, duration: 1.25 }), 2.25);
});

test("裁剪提交及冲突确认使用最终计划范围，取消恢复原位置并防止悬停覆盖", () => {
  const app = fs.readFileSync(path.join(__dirname, "../src/App.tsx"), "utf8");
  assert.match(app, /const finalClip = plan\.clips\.find/);
  assert.match(app, /resolveTrimPlayhead\(originalPlayhead, finalClip\)/);
  assert.match(app, /seekVideo\(finalPlayhead, true\)/);
  assert.match(app, /seekTo: finalPlayhead, cancelSeekTo: originalPlayhead/);
  assert.match(app, /seekVideo\(pendingClipChange\.cancelSeekTo, true\)/);
  assert.match(app, /seekVideo\(pendingClipChange\.seekTo, true\)/);
  assert.match(app, /function seekVideo[\s\S]*?cancelAnimationFrame\(hoverSeekFrameRef\.current\)/);
  assert.doesNotMatch(app, /seekVideo\(drag\.returnPlayhead \?\? playheadSeconds, true\)/);
});
