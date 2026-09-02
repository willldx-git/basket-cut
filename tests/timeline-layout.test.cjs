const test = require("node:test");
const assert = require("node:assert/strict");
const { fittedClipViewport, visibleEdgePosition } = require("../src/timeline-layout.ts");

test("恢复四秒片段重置缩放和横向起点，不沿用两秒旧视口", () => {
  assert.deepEqual(fittedClipViewport({ start: 11, duration: 4 }), { start: 11, visibleSeconds: 4 });
});
test("短片段完整显示、长片段保持六秒上限", () => {
  assert.deepEqual(fittedClipViewport({ start: 0, duration: 0.5 }), { start: 0, visibleSeconds: 2 });
  assert.deepEqual(fittedClipViewport({ start: 20, duration: 11 }), { start: 20, visibleSeconds: 6 });
});
test("气泡尖角准确位于左右边缘，缩放后视口外边缘隐藏", () => {
  assert.equal(visibleEdgePosition(10, 10, 4), 0);
  assert.equal(visibleEdgePosition(14, 10, 4), 100);
  assert.equal(visibleEdgePosition(10, 11, 2), null);
  assert.equal(visibleEdgePosition(14, 11, 2), null);
  assert.equal(visibleEdgePosition(12, 11, 2), 50);
});
