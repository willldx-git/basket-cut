const test = require("node:test");
const assert = require("node:assert/strict");
const {
  GOAL_INTERVAL_METHOD,
  OCCLUSION_INTERVAL_METHOD,
  buildCrossingGoalInterval,
  buildOcclusionGoalInterval,
  sanitizeGoalInterval,
} = require("../electron/vision/goal-interval.cjs");
const { detectGoalEvents } = require("../electron/vision/yolox.cjs");
const { normalizeAutomaticCandidates, validateFinalClipRanges } = require("../electron/clip-rules.cjs");

const hoop = { x: 0.36, y: 0.18, width: 0.12, height: 0.24 };
const rimLine = hoop.y + hoop.height * 0.82;

function ball(trackId, centerX, centerY, confidence = 0.2) {
  return {
    classKey: "sports_ball", confidence,
    x: centerX - 0.01, y: centerY - 0.01, width: 0.02, height: 0.02,
    trackId, trackStable: true, trackMoving: true,
  };
}

test("常规穿筐区间取篮圈线前后真实观测加采样余量，包含 eventTime 且不确定为假", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.28)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.45)] },
  ];
  const events = detectGoalEvents(frames, hoop, 10);
  assert.equal(events.length, 1);
  const interval = events[0].goalInterval;
  assert.ok(interval, "应生成区间");
  assert.equal(interval.method, GOAL_INTERVAL_METHOD);
  assert.equal(interval.uncertain, false);
  // bracket 为 [7.1, 7.4]，采样间隔 0.3 秒，每侧余量 0.15 秒
  assert.ok(Math.abs(interval.start - 6.95) < 0.001, `start=${interval.start}`);
  assert.ok(Math.abs(interval.end - 7.55) < 0.001, `end=${interval.end}`);
  assert.ok(interval.start <= events[0].eventTime && events[0].eventTime <= interval.end);
  // 不做 crossingDuration/2 对称扩展，也不取整条轨迹起止
  assert.notEqual(interval.end - interval.start, events[0].crossingDuration);
  assert.equal(events[0].goalIntervalFailure, undefined);
});

test("穿筐前后观测跨断帧时保留区间但标记时间定位不确定", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.28)] },
    { time: 6.925, detections: [ball(1, 0.44, 0.3)] },
    { time: 7.05, detections: [ball(1, 0.44, 0.36)] },
    { time: 7.8, detections: [ball(1, 0.44, 0.45)] },
  ];
  const events = detectGoalEvents(frames, hoop, 12);
  assert.equal(events.length, 1);
  const interval = events[0].goalInterval;
  assert.ok(interval);
  assert.equal(interval.uncertain, true);
  assert.match(interval.reason, /断帧/);
});

test("遮挡且只有消失证据时不伪造区间，保留明确失败原因", () => {
  const frames = [
    { time: 6.1, detections: [ball(1, 0.42, 0.34)] },
    { time: 6.225, detections: [ball(1, 0.42, 0.348)] },
    { time: 6.35, detections: [ball(1, 0.42, 0.356)] },
    { time: 6.475, detections: [ball(1, 0.42, 0.364)] },
    { time: 6.6, detections: [ball(1, 0.42, 0.372)] },
  ];
  const events = detectGoalEvents(frames, hoop, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0].occludedAtRim, true);
  assert.equal(events[0].goalInterval, undefined);
  assert.match(events[0].goalIntervalFailure, /消失证据/);
});

test("轨迹在篮圈附近抖动导致 eventTime 落在 bracket 外时不扩宽证据区间", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.28)] },
    { time: 6.925, detections: [ball(1, 0.44, 0.3725)] },
    { time: 7.05, detections: [ball(1, 0.44, 0.36)] },
    { time: 7.3, detections: [ball(1, 0.44, 0.45)] },
  ];
  const events = detectGoalEvents(frames, hoop, 12);
  assert.equal(events.length, 1);
  assert.ok(Math.abs(events[0].eventTime - 6.925) < 0.001, `eventTime=${events[0].eventTime}`);
  const interval = events[0].goalInterval;
  assert.ok(interval);
  assert.equal(interval.uncertain, true);
  assert.match(interval.reason, /预估进球点不一致/);
  assert.ok(interval.end < events[0].eventTime || interval.start > events[0].eventTime, `interval=${interval.start}-${interval.end}`);
});

test("区间被限制在原视频时长内：起点不为负，终点不超过时长", () => {
  const nearStart = detectGoalEvents([
    { time: 0.1, detections: [ball(1, 0.44, 0.28)] },
    { time: 0.4, detections: [ball(1, 0.44, 0.44)] },
  ], hoop, 10);
  assert.equal(nearStart.length, 1);
  assert.equal(nearStart[0].goalInterval.start, 0);
  const nearEnd = detectGoalEvents([
    { time: 6.8, detections: [ball(1, 0.44, 0.28)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.45)] },
  ], hoop, 7.5);
  assert.equal(nearEnd.length, 1);
  assert.equal(nearEnd[0].goalInterval.end, 7.5);
});

test("错误或缺失轨迹观测时生成失败原因，不伪造区间", () => {
  assert.equal(buildCrossingGoalInterval([{ time: 1, centerY: 0.3 }], rimLine, 10).interval, null);
  assert.equal(buildCrossingGoalInterval([{ time: 1, centerY: 0.3 }], rimLine, 10).failure, "穿筐轨迹观测不足");
  const noBelow = buildCrossingGoalInterval([
    { time: 1, centerY: 0.3 }, { time: 1.1, centerY: 0.32 }, { time: 1.2, centerY: 0.34 },
  ], rimLine, 10);
  assert.equal(noBelow.interval, null);
  assert.equal(noBelow.failure, "缺少跨越篮圈线的前后观测");
  const invalid = buildCrossingGoalInterval([
    { time: Number.NaN, centerY: 0.3 }, { time: 1.1, centerY: 0.45 },
  ], rimLine, 10);
  assert.equal(invalid.interval, null);
  assert.equal(invalid.failure, "穿筐轨迹时间或位置无效");
  assert.equal(buildOcclusionGoalInterval([1], 10).interval, null);
  assert.equal(buildOcclusionGoalInterval([1, Number.NaN], 10).interval, null);
});

test("sanitizeGoalInterval 拒绝非法区间并保留合法字段", () => {
  assert.equal(sanitizeGoalInterval({ start: 8, end: 7, method: GOAL_INTERVAL_METHOD }, 10), undefined);
  assert.equal(sanitizeGoalInterval({ start: Number.NaN, end: 7, method: GOAL_INTERVAL_METHOD }, 10), undefined);
  assert.equal(sanitizeGoalInterval({ start: 8, end: 10.5, method: GOAL_INTERVAL_METHOD }, 10), undefined);
  assert.equal(sanitizeGoalInterval({ start: 8, end: 10.005, method: GOAL_INTERVAL_METHOD }, 10), undefined);
  assert.equal(sanitizeGoalInterval({ start: 6, end: 7 }, 10), undefined);
  assert.equal(sanitizeGoalInterval({ start: "6", end: 7, method: GOAL_INTERVAL_METHOD }, 10), undefined);
  assert.equal(sanitizeGoalInterval(null, 10), undefined);
  assert.deepEqual(
    sanitizeGoalInterval({ start: 6.95, end: 7.55, method: GOAL_INTERVAL_METHOD, uncertain: true, reason: "穿筐前后观测跨断帧" }, 10),
    { start: 6.95, end: 7.55, method: GOAL_INTERVAL_METHOD, uncertain: true, reason: "穿筐前后观测跨断帧" },
  );
});

test("区间证据透传到候选片段，非法区间丢弃且失败原因保留", () => {
  const candidate = {
    eventTime: 7.1, confidence: 0.2,
    goalInterval: { start: 6.95, end: 7.55, method: GOAL_INTERVAL_METHOD, uncertain: false },
  };
  const clips = normalizeAutomaticCandidates([candidate], 10);
  assert.equal(clips.length, 1);
  assert.deepEqual(clips[0].goalInterval, { start: 6.95, end: 7.55, method: GOAL_INTERVAL_METHOD, uncertain: false });
  const invalid = normalizeAutomaticCandidates([{ eventTime: 7.1, confidence: 0.2, goalInterval: { start: 9.5, end: 10.5, method: GOAL_INTERVAL_METHOD } }], 10)[0];
  assert.equal(invalid.goalInterval, undefined);
  const failed = normalizeAutomaticCandidates([{ eventTime: 7.1, confidence: 0.2, goalIntervalFailure: "穿筐轨迹观测不足" }], 10)[0];
  assert.equal(failed.goalInterval, undefined);
  assert.equal(failed.goalIntervalFailure, "穿筐轨迹观测不足");
});

test("附加区间证据不改变候选 ID、eventTime、裁剪和导出范围", () => {
  const strip = (clip) => {
    const { goalInterval, goalIntervalFailure, ...rest } = clip;
    return rest;
  };
  const base = normalizeAutomaticCandidates([{ eventTime: 7.1, confidence: 0.2 }], 10);
  const enriched = normalizeAutomaticCandidates([{
    eventTime: 7.1, confidence: 0.2,
    goalInterval: { start: 6.95, end: 7.55, method: GOAL_INTERVAL_METHOD, uncertain: false },
  }], 10);
  assert.deepEqual(enriched.map(strip), base.map(strip));
  assert.deepEqual(
    validateFinalClipRanges(enriched).map((clip) => [clip.start, clip.duration]),
    validateFinalClipRanges(base).map((clip) => [clip.start, clip.duration]),
  );
});
