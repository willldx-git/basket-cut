const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize, validate } = require("../scripts/build-candidate-fusion-dataset.cjs");

function row(id, videoId, split, label, eventFeatureSource = "exact_detection_event") {
  return { id, videoId, split, label, eventTime: 1, sequencePath: "sequence", eventFeatures: { confidence: 0.2 }, eventFeatureSource, reconstructionScoreDelta: eventFeatureSource.startsWith("reconstructed") ? 0.02 : null };
}

test("候选融合数据严格按来源视频隔离", () => {
  const rows = [
    row("a", "1", "train", 1),
    row("b", "2", "train", 0),
    row("c", "2026-08-25-143930-full-session", "train", 1, "reconstructed_track_evidence"),
    row("d", "3", "validation", 0),
  ];
  assert.equal(validate(rows).leakageCheck, "passed");
  assert.deepEqual(summarize(rows).splits.train, { total: 3, positive: 2, negative: 1, videos: ["1", "2", "2026-08-25-143930-full-session"], exact: 2, reconstructed: 1 });
});

test("候选来源跨集合或缺少冻结训练来源时拒绝构建", () => {
  assert.throws(() => validate([row("a", "1", "train", 1), row("b", "1", "validation", 0)]), /跨集合/);
  assert.throws(() => validate([row("a", "1", "train", 1), row("b", "3", "validation", 0)]), /训练候选来源/);
});
