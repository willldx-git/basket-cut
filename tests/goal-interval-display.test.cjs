const test = require("node:test");
const assert = require("node:assert/strict");
const { GOAL_INTERVAL_DISPLAY, resolveGoalMarker } = require("../src/goal-interval-display.ts");

const method = "crossing-bracket-v1";

function clip(overrides = {}) {
  return { start: 4, duration: 4, eventTime: 7.1, ...overrides };
}

test("展示约束为统一可配置常量", () => {
  assert.deepEqual({ ...GOAL_INTERVAL_DISPLAY }, { maxSeconds: 0.8, maxClipRatio: 0.25, pointFallbackClipSeconds: 1.2 });
});

test("正常片段展示区间，区间明显小于裁剪片段", () => {
  const marker = resolveGoalMarker(clip({ goalInterval: { start: 6.95, end: 7.55, method, uncertain: false } }));
  assert.equal(marker.mode, "interval");
  assert.deepEqual(marker.interval, { start: 6.95, end: 7.55 });
  assert.equal(marker.uncertain, false);
  assert.equal(marker.outsideClip, false);
  assert.ok(marker.interval.end - marker.interval.start < 4 * 0.25);
});

test("片段不超过 1.2 秒时使用预估进球点兜底（含边界值）", () => {
  const short = resolveGoalMarker(clip({ duration: 1.2, goalInterval: { start: 6.95, end: 7.15, method, uncertain: false } }));
  assert.equal(short.mode, "point");
  const boundary = resolveGoalMarker(clip({ duration: 1.21, goalInterval: { start: 7.0, end: 7.3, method, uncertain: false } }));
  assert.equal(boundary.mode, "interval");
});

test("短片段回退单点时仍保留已有时间定位不确定状态", () => {
  const marker = resolveGoalMarker(clip({
    duration: 1.2,
    goalInterval: { start: 6.95, end: 7.15, method, uncertain: true, reason: "穿筐前后观测跨断帧" },
  }));
  assert.equal(marker.mode, "point");
  assert.equal(marker.uncertain, true);
  assert.equal(marker.reason, "穿筐前后观测跨断帧");
});

test("0.8 秒上限与 25% 比例共同约束（含边界值）", () => {
  const atLimit = resolveGoalMarker(clip({ duration: 6, goalInterval: { start: 6.6, end: 7.4, method, uncertain: false } }));
  assert.equal(atLimit.mode, "interval");
  const overLimit = resolveGoalMarker(clip({ duration: 6, goalInterval: { start: 6.59, end: 7.4, method, uncertain: false } }));
  assert.equal(overLimit.mode, "point");
  assert.equal(overLimit.uncertain, true);
  const ratioLimit = resolveGoalMarker(clip({ duration: 2, goalInterval: { start: 6.9, end: 7.4, method, uncertain: false } }));
  assert.equal(ratioLimit.mode, "interval");
  const overRatio = resolveGoalMarker(clip({ duration: 2, goalInterval: { start: 6.89, end: 7.4, method, uncertain: false } }));
  assert.equal(overRatio.mode, "point");
  assert.equal(overRatio.uncertain, true);
});

test("证据区间超过允许长度时回退单点，不人为收窄证据", () => {
  const evidence = { start: 6.3, end: 7.9, method, uncertain: true, reason: "穿筐前后观测跨断帧" };
  const marker = resolveGoalMarker(clip({ goalInterval: evidence }));
  assert.equal(marker.mode, "point");
  assert.equal(marker.interval, undefined);
  assert.equal(marker.uncertain, true);
  assert.deepEqual(marker.evidence, { start: 6.3, end: 7.9 });
  assert.deepEqual(evidence, { start: 6.3, end: 7.9, method, uncertain: true, reason: "穿筐前后观测跨断帧" });
});

test("旧项目缺少区间字段时回退单点且不标记不确定", () => {
  const marker = resolveGoalMarker(clip());
  assert.equal(marker.mode, "point");
  assert.equal(marker.uncertain, false);
});

test("区间生成失败时回退单点并保留失败原因", () => {
  const marker = resolveGoalMarker(clip({ goalIntervalFailure: "穿筐轨迹观测不足" }));
  assert.equal(marker.mode, "point");
  assert.equal(marker.uncertain, true);
  assert.equal(marker.reason, "穿筐轨迹观测不足");
});

test("不确定的局部区间保留原始证据但展示时回退单点", () => {
  const marker = resolveGoalMarker(clip({ goalInterval: { start: 6.95, end: 7.55, method, uncertain: true, reason: "区间证据与预估进球点不一致" } }));
  assert.equal(marker.mode, "point");
  assert.equal(marker.uncertain, true);
  assert.deepEqual(marker.evidence, { start: 6.95, end: 7.55 });
});

test("区间部分或全部在片段外时保留真实时间并标记警告", () => {
  const partial = resolveGoalMarker(clip({ goalInterval: { start: 7.6, end: 8.2, method, uncertain: false } }));
  assert.equal(partial.mode, "interval");
  assert.equal(partial.outsideClip, true);
  assert.deepEqual(partial.interval, { start: 7.6, end: 8.2 });
  const fully = resolveGoalMarker(clip({ goalInterval: { start: 8.5, end: 8.9, method, uncertain: false } }));
  assert.equal(fully.outsideClip, true);
  const inside = resolveGoalMarker(clip({ goalInterval: { start: 6.95, end: 7.55, method, uncertain: false } }));
  assert.equal(inside.outsideClip, false);
});

test("没有事件时间的人工片段不生成任何标记", () => {
  assert.equal(resolveGoalMarker({ start: 4, duration: 4 }), null);
});

test("裁剪后仅重算展示模式，底层证据区间不变", () => {
  const evidence = { start: 6.95, end: 7.55, method, uncertain: false };
  const beforeTrim = resolveGoalMarker(clip({ duration: 4, goalInterval: evidence }));
  const afterTrim = resolveGoalMarker(clip({ duration: 1.1, goalInterval: evidence }));
  assert.equal(beforeTrim.mode, "interval");
  assert.equal(afterTrim.mode, "point");
  assert.deepEqual(evidence, { start: 6.95, end: 7.55, method, uncertain: false });
});
