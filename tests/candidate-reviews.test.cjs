const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readCandidateReviews, saveCandidateReview, readRegressionReviews, saveRegressionReview } = require("../electron/reviews.cjs");

test("候选复核结果会写入本地并按视频读取", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-reviews-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storagePath = path.join(directory, "candidate-reviews.json");
  const saved = saveCandidateReview(storagePath, { videoPath: "/videos/game.mp4", eventTime: 31.2514, source: "automatic", status: "false_positive", reason: "net_motion" });
  assert.equal(saved.eventTime, 31.251);
  assert.equal(saved.reason, "net_motion");
  assert.deepEqual(readCandidateReviews(storagePath), [saved]);
});

test("同一候选重新复核会覆盖旧结论", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-reviews-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storagePath = path.join(directory, "candidate-reviews.json");
  saveCandidateReview(storagePath, { videoPath: "/videos/game.mp4", eventTime: 31.251, source: "manual-ball", status: "false_positive", reason: "wrong_track" });
  saveCandidateReview(storagePath, { videoPath: "/videos/game.mp4", eventTime: 31.251, source: "manual-ball", status: "confirmed_goal" });
  const reviews = readCandidateReviews(storagePath);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].status, "confirmed_goal");
  assert.equal(reviews[0].reason, undefined);
});

test("误报缺少原因或候选数据非法时拒绝保存", () => {
  assert.throws(() => saveCandidateReview("/tmp/reviews.json", { videoPath: "/videos/game.mp4", eventTime: 10, source: "automatic", status: "false_positive" }), /误报需要选择原因/);
  assert.throws(() => saveCandidateReview("/tmp/reviews.json", { videoPath: "relative.mp4", eventTime: 10, source: "automatic", status: "confirmed_goal" }), /无效的视频路径/);
});

test("批量回归复核按报告和条目覆盖保存", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-regression-reviews-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storagePath = path.join(directory, "regression-reviews.json");
  saveRegressionReview(storagePath, { reportKey: "baseline-1", itemId: "2-001", status: "false_positive", reason: "player_motion" });
  saveRegressionReview(storagePath, { reportKey: "baseline-1", itemId: "2-001", status: "confirmed_goal" });
  const reviews = readRegressionReviews(storagePath);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].status, "confirmed_goal");
  assert.equal(reviews[0].reason, undefined);
});

test("篮球位置修正直接随普通复核保存，不依赖客户端训练功能", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-review-corrections-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storagePath = path.join(directory, "regression-reviews.json");
  const correction = { time: 18.126, kind: "correct_ball", region: { x: 0.52, y: 0.31, width: 0.03, height: 0.04 } };
  const saved = saveRegressionReview(storagePath, { reportKey: "independent-1", itemId: "candidate-1", status: "false_positive", reason: "wrong_track", ballCorrection: correction });
  assert.deepEqual(saved.ballCorrection, correction);
  assert.deepEqual(readRegressionReviews(storagePath)[0].ballCorrection, correction);
  assert.throws(() => saveRegressionReview(storagePath, { reportKey: "independent-1", itemId: "candidate-2", status: "confirmed_goal", ballCorrection: { ...correction, region: { ...correction.region, x: 0.99 } } }), /越界/);
});
