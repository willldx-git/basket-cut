const test = require("node:test");
const assert = require("node:assert/strict");
const { provenanceResultForClip, feedbackBatchRelation } = require("../src/feedback-provenance.ts");

const detectionResult = { runId: "run-auto-abcdef12", frames: [], goalCandidates: [], model: {} };
const ballTrackingResult = { runId: "run-ball-abcdef12", frames: [], goalCandidates: [], model: {}, mark: {}, start: 0, end: 1, summary: {} };

test("手动篮球候选使用局部篮球跟踪批次，其它片段使用整段识别批次", () => {
  assert.equal(provenanceResultForClip({ source: "manual-ball" }, detectionResult, ballTrackingResult), ballTrackingResult);
  assert.equal(provenanceResultForClip({ source: "automatic" }, detectionResult, ballTrackingResult), detectionResult);
  assert.equal(provenanceResultForClip({ source: "manual" }, detectionResult, ballTrackingResult), detectionResult);
});

test("旧无 runId 快照、历史批次和当前批次在 UI 中可明确区分", () => {
  assert.equal(feedbackBatchRelation(undefined, detectionResult.runId), "unknown");
  assert.equal(feedbackBatchRelation({ candidateStableId: "legacy" }, detectionResult.runId), "legacy");
  assert.equal(feedbackBatchRelation({ candidateStableId: "old", runId: "run-old-abcdef12" }, detectionResult.runId), "historical");
  assert.equal(feedbackBatchRelation({ candidateStableId: "current", runId: detectionResult.runId }, detectionResult.runId), "current");
});
