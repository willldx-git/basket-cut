const test = require("node:test");
const assert = require("node:assert/strict");
const labels = require("./fixtures/regression-review-labels.json");
const regressionManifest = require("./fixtures/real-video-regression.json");
const { buildReviewItems } = require("../scripts/generate-false-positive-review.cjs");

test("真实回归误报会转换成稳定的批量复核队列", () => {
  const report = { videos: [{ id: "2", falsePositives: [12.5, 31.25] }] };
  const fixture = { videos: [{ id: "2", video: "测试用篮球视频/2.mp4" }] };
  assert.deepEqual(buildReviewItems(report, fixture), [
    { id: "2-001-12500", videoId: "2", eventTime: 12.5, sourceVideo: "测试用篮球视频/2.mp4", clipPath: "clips/2-001.mp4" },
    { id: "2-002-31250", videoId: "2", eventTime: 31.25, sourceVideo: "测试用篮球视频/2.mp4", clipPath: "clips/2-002.mp4" },
  ]);
});

test("用户完成的 57 条真实回归复核会作为困难样本保留", () => {
  assert.equal(labels.items.length, 57);
  assert.equal(labels.items.filter((item) => item.status === "false_positive").length, 50);
  assert.equal(labels.items.filter((item) => item.reason === "missed_shot").length, 39);
  assert.equal(labels.items.filter((item) => item.status === "confirmed_goal").length, 7);
});

test("调参视频和独立验证视频保持隔离", () => {
  assert.deepEqual(regressionManifest.videos.filter((item) => item.split === "tuning").map((item) => item.id), ["1", "2", "3"]);
  assert.deepEqual(regressionManifest.videos.filter((item) => item.split === "validation").map((item) => item.id), ["4", "5", "6"]);
});
