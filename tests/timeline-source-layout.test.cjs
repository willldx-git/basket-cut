const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MIN_VISIBLE_SECONDS,
  MAX_VISIBLE_SECONDS,
  clampVisibleSeconds,
  clampScrollLeft,
  defaultSourceViewport,
  zoomViewport,
  timeToX,
  xToTime,
} = require("../src/timeline-source-layout.ts");

const close = (a, b, eps = 0.001) => assert.ok(Math.abs(a - b) <= eps, `期望 ${a} ≈ ${b}`);

test("可视时长范围：2～300 秒，短于 2 秒显示实际长度", () => {
  assert.equal(clampVisibleSeconds(400, 500), 300);
  assert.equal(clampVisibleSeconds(1, 500), 2);
  assert.equal(clampVisibleSeconds(300, 10), 10); // 视频 10 秒上限即 10
  assert.equal(clampVisibleSeconds(2, 1.5), 1.5); // 视频不足 2 秒固定实际长度
  assert.equal(clampVisibleSeconds(300, 1.5), 1.5);
});

test("横向滚动边界：不越过视频末尾，短视口可滚到末尾", () => {
  assert.equal(clampScrollLeft(50, 300, 500), 50);
  assert.equal(clampScrollLeft(250, 300, 500), 200); // 500-300=200 上限
  assert.equal(clampScrollLeft(-5, 300, 500), 0);
  assert.equal(clampScrollLeft(100, 500, 500), 0); // 视频=视口时不可滚
});

test("默认视口：从头显示 min(视频时长, 300 秒)", () => {
  assert.deepEqual(defaultSourceViewport(500), { visibleSeconds: 300, scrollLeft: 0 });
  assert.deepEqual(defaultSourceViewport(10), { visibleSeconds: 10, scrollLeft: 0 });
  assert.deepEqual(defaultSourceViewport(1.5), { visibleSeconds: 1.5, scrollLeft: 0 });
});

test("缩放围绕锚点时间，保持锚点相对位置不变", () => {
  const current = { visibleSeconds: 100, scrollLeft: 200 }; // 视口 [200,300]
  const anchor = 250; // 视口内 50% 处
  const zoomed = zoomViewport(current, 500, 2, anchor); // 放大一倍 → 50 秒
  assert.equal(zoomed.visibleSeconds, 50);
  // 锚点新视口内相对位置仍 50%：scrollLeft = 250 - 0.5*50 = 225
  close(zoomed.scrollLeft, 225);
  close((anchor - zoomed.scrollLeft) / zoomed.visibleSeconds, 0.5);
});

test("无锚点时围绕视口中心缩放", () => {
  const current = { visibleSeconds: 100, scrollLeft: 200 }; // 中心 250
  const zoomed = zoomViewport(current, 500, 2, null);
  assert.equal(zoomed.visibleSeconds, 50);
  close(zoomed.scrollLeft, 225); // 250 - 0.5*50
});

test("缩放不改变片段固定起点（仅视口变化），且 clamp 到边界", () => {
  const current = { visibleSeconds: 300, scrollLeft: 0 };
  const zoomed = zoomViewport(current, 500, 0.5, 0); // 缩小 → 可视 600 → clamp 300
  assert.equal(zoomed.visibleSeconds, 300);
  assert.equal(zoomed.scrollLeft, 0);
});

test("时间↔像素映射：往返一致，视口左右缘对应边界时间", () => {
  const scrollLeft = 120;
  const visibleSeconds = 60;
  const width = 600;
  assert.equal(timeToX(120, scrollLeft, visibleSeconds, width), 0); // 左缘
  assert.equal(timeToX(180, scrollLeft, visibleSeconds, width), 600); // 右缘
  const t = 150;
  close(xToTime(timeToX(t, scrollLeft, visibleSeconds, width), scrollLeft, visibleSeconds, width), t);
});

test("像素映射：容器宽度为 0 时不产生 NaN（防御）", () => {
  assert.ok(Number.isFinite(timeToX(10, 0, 60, 0)));
  assert.ok(Number.isFinite(xToTime(0, 0, 60, 0)));
});

test("常量：2 秒下限 / 300 秒上限", () => {
  assert.equal(MIN_VISIBLE_SECONDS, 2);
  assert.equal(MAX_VISIBLE_SECONDS, 300);
});
