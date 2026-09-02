const test = require("node:test");
const assert = require("node:assert/strict");
const { EVENT_FEATURE_NAMES, cleanEventFeatures, eventFeatureVector, reconstructEventFeatures } = require("../electron/vision/candidate-features.cjs");

test("候选事件特征按固定顺序清理并转换", () => {
  const clean = cleanEventFeatures({ confidence: 0.4, verticalToHorizontalRatio: 9 });
  assert.deepEqual(Object.keys(clean), EVENT_FEATURE_NAMES);
  assert.equal(clean.crossingDuration, 0);
  assert.equal(eventFeatureVector(clean)[8], Math.log(10));
});

test("已有篮球轨迹能够确定性重建穿框事件特征", () => {
  const hoop = { x: 0.45, y: 0.3, width: 0.1, height: 0.12 };
  const track = [
    { time: 1, x: 0.485, y: 0.31, width: 0.02, height: 0.02, confidence: 0.2 },
    { time: 1.125, x: 0.49, y: 0.385, width: 0.02, height: 0.02, confidence: 0.3 },
    { time: 1.25, x: 0.495, y: 0.44, width: 0.02, height: 0.02, confidence: 0.25 },
  ];
  const first = reconstructEventFeatures(track, hoop);
  const second = reconstructEventFeatures(track, hoop);
  assert.deepEqual(first, second);
  assert.equal(first.crossingFrameCount, 3);
  assert.ok(first.downwardDistance > 0.1);
  assert.ok(first.verticalToHorizontalRatio > 5);
  assert.equal(eventFeatureVector(first).length, 11);
});

test("轨迹不足时不会伪造候选事件特征", () => {
  assert.equal(reconstructEventFeatures([], { x: 0, y: 0, width: 0.1, height: 0.1 }), null);
});
