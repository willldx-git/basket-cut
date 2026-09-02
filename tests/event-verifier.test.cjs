const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreGoalEvent, verifierMetadata } = require("../electron/vision/event-verifier.cjs");

const plausibleGoal = {
  confidence: 0.24,
  crossingDuration: 0.4,
  downwardDistance: 0.14,
  crossingXRatio: 0.1,
  crossingYRatio: 0.12,
  aboveHeightRatio: 0.5,
  belowDepthRatio: 0.45,
  horizontalTravel: 0.02,
  verticalToHorizontalRatio: 7,
  crossingFrameCount: 5,
  maximumFrameGap: 0.25,
};

test("本地事件小模型输出稳定的零到一分数", () => {
  const result = scoreGoalEvent(plausibleGoal);
  assert.ok(result.score >= 0 && result.score <= 1);
  assert.equal(result.mode, "shadow");
  assert.equal(result.decision, "likely_goal");
});

test("偏离篮圈且横向运动过大的候选分数更低", () => {
  const plausible = scoreGoalEvent(plausibleGoal);
  const implausible = scoreGoalEvent({
    ...plausibleGoal,
    confidence: 0.14,
    crossingXRatio: 0.4,
    belowDepthRatio: 0.8,
    horizontalTravel: 0.08,
  });
  assert.ok(implausible.score < plausible.score);
  assert.equal(implausible.decision, "needs_review");
});

test("事件小模型在影子模式下不会自动过滤候选", () => {
  const metadata = verifierMetadata();
  assert.equal(metadata.mode, "shadow");
  assert.equal(metadata.positiveEvents, 52);
  assert.equal(metadata.negativeEvents, 37);
});
