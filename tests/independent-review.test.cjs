const test = require("node:test");
const assert = require("node:assert/strict");
const { reviewOutputDirectory, buildIndependentReviewItems, buildEvidenceFilters, evenlySpacedEvents, evaluatePreviewFeedback, selectFeedbackPreviewEvents } = require("../scripts/prepare-independent-temporal-review.cjs");
const { evaluateIndependentReview } = require("../scripts/evaluate-independent-temporal-review.cjs");
const { cleanEventFeatures } = require("../electron/vision/candidate-features.cjs");

test("独立扫描支持隔离输出目录而不覆盖当前复核队列", () => {
  assert.equal(reviewOutputDirectory(["--output-dir=/private/tmp/basketcut-scan"], false), "/private/tmp/basketcut-scan");
  assert.match(reviewOutputDirectory([], false), /artifacts\/independent-review$/);
  assert.throws(() => reviewOutputDirectory(["--output-dir="], false), /不能为空/);
});

test("独立视频候选转换为稳定复核条目并保留篮筐和篮球轨迹证据", () => {
  const source = { id: "new-source", title: "新视频", video: "local.mov", hoopRegion: { x: 0.5, y: 0.4, width: 0.1, height: 0.1 } };
  const events = [{ eventTime: 12.375, trackId: 7,
    confidence: 0.3, crossingDuration: 0.25, downwardDistance: 0.08, crossingXRatio: 0.1, crossingYRatio: 0.2,
    aboveHeightRatio: 0.5, belowDepthRatio: 0.4, horizontalTravel: 0.01, verticalToHorizontalRatio: 8,
    crossingFrameCount: 3, maximumFrameGap: 0.125,
    verifier: { score: 0.61 },
    visualVerifier: { score: 0.42, decision: "likely_goal" },
  }];
  const frames = [{ time: 12.375, detections: [{ classKey: "sports_ball", trackId: 7, x: 0.55, y: 0.45, width: 0.02, height: 0.03, confidence: 0.6 }] }];
  const items = buildIndependentReviewItems(source, events, frames);
  assert.deepEqual(items, [{
    id: "new-source-001-12375", videoId: "new-source", displayName: "新视频", eventTime: 12.375,
    sourceVideo: "local.mov", clipPath: "clips/new-source-001.mp4", eventScore: 0.61, eventFeatures: cleanEventFeatures(events[0]), visualScore: 0.42, visualDecision: "likely_goal",
    hoopRegion: source.hoopRegion,
    occludedAtRim: false,
    evidence: "",
    trackEvidence: [{ time: 12.375, x: 0.55, y: 0.45, width: 0.02, height: 0.03, confidence: 0.6 }],
  }]);
});

test("复核证据视频明确绘制目标篮筐、篮球候选、轨迹点和穿框时刻", () => {
  const filter = buildEvidenceFilters({
    eventTime: 12.375,
    trackEvidence: [{ time: 12.375, x: 0.55, y: 0.45, width: 0.02, height: 0.03 }],
  }, {
    width: 1280,
    height: 720,
    hoopRegion: { x: 0.548, y: 0.425, width: 0.052, height: 0.075 },
  });
  assert.match(filter, /color=red/);
  assert.match(filter, /color=cyan/);
  assert.match(filter, /color=yellow/);
  assert.match(filter, /color=lime/);
  assert.match(filter, /drawbox=x=701:y=306:w=67:h=54/);
});

test("纠偏预览从扫描区间均匀抽取候选而不是只取视频开头", () => {
  const events = Array.from({ length: 9 }, (_, index) => ({ eventTime: index * 60 }));
  assert.deepEqual(evenlySpacedEvents(events, 5).map((item) => item.eventTime), [0, 120, 240, 360, 480]);
});

test("纠偏反馈同时约束真进球召回和未进球排除", () => {
  const result = evaluatePreviewFeedback(
    [{ eventTime: 10.4 }, { eventTime: 30.2 }],
    { items: [
      { eventTime: 10, result: "confirmed_goal" },
      { eventTime: 20, result: "missed_shot" },
      { eventTime: 30, result: "confirmed_goal" },
    ] },
    1,
  );
  assert.equal(result.passed, 3);
  assert.equal(result.goalRecall, 1);
  assert.equal(result.missedShotRejection, 1);
});

test("纠偏预览优先包含用户确认的真进球候选", () => {
  const events = [10, 30, 50, 70, 90].map((eventTime) => ({ eventTime }));
  const selected = selectFeedbackPreviewEvents(events, { items: [
    { eventTime: 30.4, result: "confirmed_goal" },
    { eventTime: 70.2, result: "confirmed_goal" },
    { eventTime: 90, result: "missed_shot" },
  ] }, 3, 1);
  assert.equal(selected.length, 3);
  assert.ok(selected.some((item) => item.eventTime === 30));
  assert.ok(selected.some((item) => item.eventTime === 70));
});

test("独立复核只按同一报告标签计算候选级指标", () => {
  const manifest = { reportKey: "report-a", items: [
    { id: "a", visualScore: 0.8 }, { id: "b", visualScore: 0.7 }, { id: "c", visualScore: 0.2 }, { id: "d", visualScore: 0.1 },
  ] };
  const reviews = [
    { reportKey: "report-a", itemId: "a", status: "confirmed_goal" },
    { reportKey: "report-a", itemId: "b", status: "false_positive" },
    { reportKey: "report-a", itemId: "c", status: "confirmed_goal" },
    { reportKey: "report-a", itemId: "d", status: "false_positive" },
    { reportKey: "other", itemId: "a", status: "false_positive" },
  ];
  const result = evaluateIndependentReview(manifest, reviews, 0.35);
  assert.deepEqual({ tp: result.truePositive, fp: result.falsePositive, fn: result.falseNegative, tn: result.trueNegative }, { tp: 1, fp: 1, fn: 1, tn: 1 });
  assert.equal(result.candidateRecall, 0.5);
  assert.equal(result.candidatePrecision, 0.5);
  assert.equal(result.complete, true);
  assert.match(result.warning, /不能代表整段视频召回率/);
});

test("独立复核未完成时明确保持非最终状态", () => {
  const result = evaluateIndependentReview({ reportKey: "x", items: [{ id: "a", visualScore: 0.4 }, { id: "b", visualScore: 0.2 }] }, [{ reportKey: "x", itemId: "a", status: "confirmed_goal" }]);
  assert.equal(result.reviewed, 1);
  assert.equal(result.total, 2);
  assert.equal(result.complete, false);
});
