const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const regressionManifest = require("./fixtures/real-video-regression.json");
const reviewLabels = require("./fixtures/regression-review-labels.json");
const { DATASET_CONFIG, parseTimestamp, reviewEventTime, temporalCrop, buildIndependentReviewSamples, buildSamples, validateDataset, summarize } = require("../scripts/build-temporal-dataset.cjs");

const ROOT = path.resolve(__dirname, "..");

test("时序样本包含 66 个核心进球、3 个独立进球和 50 个确认误报", () => {
  const samples = buildSamples(regressionManifest, reviewLabels, ROOT);
  assert.deepEqual(summarize(samples), {
    total: 119,
    positive: 69,
    primaryPositive: 66,
    independentPositive: 3,
    negative: 50,
    primaryNegative: 50,
    reviewedIndependentPositive: 0,
    reviewedIndependentNegative: 0,
    splits: {
      train: { videos: ["1", "2"], positive: 35, negative: 28, total: 63 },
      validation: { videos: ["3"], positive: 31, negative: 22, total: 53 },
      test: { videos: ["4", "5", "6"], positive: 3, negative: 0, total: 3 },
    },
  });
});

test("完整独立复核按单一视频来源整组加入训练数据", () => {
  const reportKey = "independent-review:test";
  const manifest = {
    valid: true, kind: "independent_temporal", reportKey, sourceGroup: "long-session", sourceVideo: "videos/long.mov",
    hoopRegion: { x: 0.5, y: 0.3, width: 0.08, height: 0.1 },
    items: [
      { id: "candidate-1", eventTime: 15 },
      { id: "candidate-2", eventTime: 30 },
    ],
  };
  const reviews = [
    { reportKey, itemId: "candidate-1", status: "confirmed_goal" },
    { reportKey, itemId: "candidate-2", status: "false_positive", reason: "missed_shot", ballCorrection: { time: 30, kind: "correct_ball", region: { x: 0.52, y: 0.35, width: 0.03, height: 0.04 } } },
  ];
  const independent = buildIndependentReviewSamples(manifest, reviews, { width: 1280, height: 720, duration: 60 });
  const samples = [...buildSamples(regressionManifest, reviewLabels, ROOT), ...independent];
  const result = validateDataset(samples);
  assert.equal(result.videoSplits["long-session"], "train");
  assert.equal(result.summary.reviewedIndependentPositive, 1);
  assert.equal(result.summary.reviewedIndependentNegative, 1);
  assert.deepEqual(independent[1].ballCorrection, reviews[1].ballCorrection);
  assert.throws(() => buildIndependentReviewSamples(manifest, reviews.slice(0, 1), { width: 1280, height: 720, duration: 60 }), /缺少 1 条/);
});

test("来源视频不会跨训练验证和测试分组", () => {
  const result = validateDataset(buildSamples(regressionManifest, reviewLabels, ROOT));
  assert.deepEqual(result.videoSplits, { "1": "train", "2": "train", "3": "validation", "4": "test", "5": "test", "6": "test" });
});

test("误报复核 ID、时间格式和篮筐裁剪区域可确定复现", () => {
  assert.equal(parseTimestamp("02:08"), 128);
  assert.equal(parseTimestamp("0733"), 453);
  assert.deepEqual(reviewEventTime("3-025-557250"), { videoId: "3", eventTime: 557.25 });
  const crop = temporalCrop(regressionManifest.videos[0]);
  assert.deepEqual(crop, { x: 907, y: 202, width: 422, height: 367 });
  assert.equal(DATASET_CONFIG.frameCount, 24);
});

test("重复 ID、跨分组视频和超出视频的时间会阻止构建", () => {
  const samples = buildSamples(regressionManifest, reviewLabels, ROOT);
  assert.throws(() => validateDataset([...samples, { ...samples[0] }]), /样本 ID 重复/);
  const crossed = samples.map((sample, index) => index === 0 ? { ...sample, split: "validation" } : sample);
  assert.throws(() => validateDataset(crossed), /同时出现在/);
  const outside = samples.map((sample, index) => index === 0 ? { ...sample, eventTime: sample.videoDuration + 1 } : sample);
  assert.throws(() => validateDataset(outside), /超出视频时长/);
});
