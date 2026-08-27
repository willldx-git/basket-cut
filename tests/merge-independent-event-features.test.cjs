const test = require("node:test");
const assert = require("node:assert/strict");
const { EVENT_FEATURE_NAMES } = require("../electron/vision/candidate-features.cjs");
const { mergeEventFeatures, sourceArgument } = require("../scripts/merge-independent-event-features.cjs");

const features = Object.fromEntries(EVENT_FEATURE_NAMES.map((name, index) => [name, index + 0.25]));

test("完全一致的隔离队列只补充精确事件字段", () => {
  const current = { valid: true, reportKey: "old", items: [{ id: "a", eventTime: 1, reviewState: "keep" }] };
  const exact = { valid: true, reportKey: "new", items: [{ id: "a", eventTime: 1, eventFeatures: features }] };
  const merged = mergeEventFeatures(current, exact);
  assert.equal(merged.reportKey, "old");
  assert.equal(merged.items[0].reviewState, "keep");
  assert.deepEqual(merged.items[0].eventFeatures, features);
  assert.equal(merged.eventFeatures.source, "exact_isolated_rescan");
});

test("候选数量、ID、时间或字段不一致时拒绝合并", () => {
  const current = { valid: true, items: [{ id: "a", eventTime: 1 }] };
  assert.throws(() => mergeEventFeatures(current, { valid: true, items: [] }), /数量/);
  assert.throws(() => mergeEventFeatures(current, { valid: true, items: [{ id: "b", eventTime: 1, eventFeatures: features }] }), /缺少候选/);
  assert.throws(() => mergeEventFeatures(current, { valid: true, items: [{ id: "a", eventTime: 2, eventFeatures: features }] }), /时间/);
  assert.throws(() => mergeEventFeatures(current, { valid: true, items: [{ id: "a", eventTime: 1, eventFeatures: {} }] }), /不完整/);
  assert.throws(() => sourceArgument([]), /必须提供/);
});
