const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MATCH_TOLERANCE_SECONDS,
  MANIFEST_SCHEMA_VERSION,
  validateManifest,
  canReportRecall,
  summarizeManifest,
} = require("../evaluation/manifest.cjs");
const { matchEvents, videoMetrics, aggregateMetrics } = require("../evaluation/compare.cjs");

/** 一份合法的最小 manifest；每个用例只改自己关心的字段，避免互相污染。 */
function sampleManifest(overrides = {}, videoOverrides = {}) {
  const base = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    datasetId: "fake-broad-isolated-v1",
    createdAt: "2026-09-08T00:00:00.000Z",
    split: "test",
    matching: { toleranceSeconds: MATCH_TOLERANCE_SECONDS },
    videos: [
      {
        videoId: "FAKE-0001",
        videoIdentity: "fake-identity-0001",
        sourceGroup: "fake-group-a",
        split: "test",
        durationSeconds: 200,
        truthCompleteness: "complete",
        groundTruthEvents: [10, 30, 50],
        authorization: {
          status: "granted",
          scope: "evaluation-only",
          grantedBy: "FICTIONAL",
          grantedAt: "2026-09-08",
          reference: "虚构示例",
        },
        ...videoOverrides,
      },
    ],
    exclusions: [],
    provenance: {},
  };
  return { ...base, ...overrides };
}

test("合法 manifest 通过校验", () => {
  const result = validateManifest(sampleManifest());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
});

test("匹配容差固定为 2 秒，声明 3 秒被拒（不得通过改容差美化指标）", () => {
  const result = validateManifest(sampleManifest({ matching: { toleranceSeconds: 3 } }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "tolerance_immutable"));
});

test("缺少容差声明也被拒（必须显式声明）", () => {
  const manifest = sampleManifest();
  delete manifest.matching;
  const result = validateManifest(manifest);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "tolerance_missing"));
});

test("真值事件超出视频时长被拒", () => {
  const result = validateManifest(sampleManifest({}, { durationSeconds: 100, groundTruthEvents: [10, 30, 500] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "truth_event_out_of_range"));
});

test("真值事件间隔小于容差被判重复，拒绝计算（否则一个进球被数两次虚增召回）", () => {
  const result = validateManifest(sampleManifest({}, { groundTruthEvents: [10, 11.5, 30] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "truth_event_duplicate"));
});

test("声明完整真值却没有事件被拒（避免算出 recall=100% 的假象）", () => {
  const result = validateManifest(sampleManifest({}, { truthCompleteness: "complete", groundTruthEvents: [] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "truth_complete_but_empty"));
});

test("非法 split 被拒", () => {
  const result = validateManifest(sampleManifest({ split: "holdout" }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "split_invalid"));
});

test("schemaVersion 错误被拒", () => {
  const result = validateManifest(sampleManifest({ schemaVersion: 99 }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "schema_version_invalid"));
});

test("同一视频身份跨 split 视为来源泄漏，拒绝", () => {
  const manifest = sampleManifest();
  manifest.videos.push({
    ...manifest.videos[0],
    videoId: "FAKE-0002",
    split: "train",
    authorization: { ...manifest.videos[0].authorization, scope: "training" },
  });
  const result = validateManifest(manifest);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "source_leak_identity"), "同一 videoIdentity 跨 split 必须被拦下");
});

test("同一来源组跨 split 视为来源泄漏，拒绝（来源隔离在视频级别）", () => {
  const manifest = sampleManifest();
  manifest.videos.push({
    ...manifest.videos[0],
    videoId: "FAKE-0003",
    videoIdentity: "fake-identity-0003",
    sourceGroup: "fake-group-a",
    split: "train",
    authorization: { ...manifest.videos[0].authorization, scope: "training" },
  });
  const result = validateManifest(manifest);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "source_leak_group"));
});

test("未授权数据不得进入评估集", () => {
  const result = validateManifest(
    sampleManifest({}, { authorization: { status: "unknown", scope: "evaluation-only", grantedBy: "", reference: "" } }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "authorization_not_granted"));
});

test("test split 被授权训练会被拒（测试集一旦用于训练就永久失效）", () => {
  const result = validateManifest(
    sampleManifest({}, { authorization: { status: "granted", scope: "training", grantedBy: "X", reference: "r" } }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "authorization_scope_conflict"));
});

test("条目 split 与 manifest.split 不一致被拒", () => {
  const manifest = sampleManifest();
  manifest.videos[0].split = "validation";
  const result = validateManifest(manifest);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "split_mismatch"));
});

test("exclusions 缺少 reason 被拒（排除必须可审计）", () => {
  const result = validateManifest(sampleManifest({ exclusions: [{ videoId: "FAKE-0001" }] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "exclusion_invalid"));
});

test("空 videos 被拒", () => {
  const result = validateManifest(sampleManifest({ videos: [] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "videos_empty"));
});

// ── 匹配与指标 ──────────────────────────────────────────────

test("2 秒容差内的命中算 TP，超出不算", () => {
  const truth = [10, 30, 50];
  const candidates = [
    { time: 11.5, index: 0, candidateStableId: "a" }, // 距离 1.5 → 命中
    { time: 33.0, index: 1, candidateStableId: "b" }, // 距离 3.0 → 不命中
    { time: 49.5, index: 2, candidateStableId: "c" }, // 距离 0.5 → 命中
  ];
  const { matched, usedCandidate } = matchEvents(truth, candidates);
  assert.equal(matched.length, 2);
  assert.equal(usedCandidate.size, 2);
  assert.deepEqual(matched.map((item) => item.truthTime), [10, 50]);
});

test("多候选只能匹配一个真值，且按最近距离配对（一对一）", () => {
  const truth = [10];
  const candidates = [
    { time: 11.9, index: 0, candidateStableId: "far" },
    { time: 10.1, index: 1, candidateStableId: "near" },
  ];
  const { matched } = matchEvents(truth, candidates);
  assert.equal(matched.length, 1, "一个真值最多匹配一个候选");
  assert.equal(matched[0].candidateStableId, "near", "必须匹配时间最近的那个");
});

test("匹配结果确定可复现：打乱候选顺序结果不变", () => {
  const truth = [10, 20, 30];
  const forward = [
    { time: 10.5, index: 0, candidateStableId: "a" },
    { time: 20.5, index: 1, candidateStableId: "b" },
    { time: 30.5, index: 2, candidateStableId: "c" },
  ];
  const shuffled = [
    { time: 30.5, index: 2, candidateStableId: "c" },
    { time: 10.5, index: 0, candidateStableId: "a" },
    { time: 20.5, index: 1, candidateStableId: "b" },
  ];
  const first = matchEvents(truth, forward).matched;
  const second = matchEvents(truth, shuffled).matched;
  assert.deepEqual(first, second, "同样的输入必须得到同样的匹配，否则评估结论不可复现");
});

test("完整真值下 TP/FP/FN 与精确率召回率带分子分母", () => {
  const metrics = videoMetrics({
    video: { videoId: "V", truthCompleteness: "complete", groundTruthEvents: [10, 30, 50] },
    record: { candidates: [{ eventTime: 10.5 }, { eventTime: 30.5 }, { eventTime: 99 }] },
  });
  assert.equal(metrics.tp.value, 2);
  assert.deepEqual(metrics.tp, { value: 2, numerator: 2, denominator: 3 });
  assert.equal(metrics.fp.value, 1);
  assert.equal(metrics.fn.value, 1);
  assert.equal(metrics.precision.numerator, 2);
  assert.equal(metrics.precision.denominator, 3, "精确率分母必须是候选总数，且必须带出来");
  assert.equal(metrics.recall.denominator, 3, "召回率分母必须是真值总数");
  assert.equal(metrics.recallReportable, true);
});

test("不完整真值拒绝计算召回率（只有候选真假标签不能算 recall）", () => {
  const metrics = videoMetrics({
    video: { videoId: "V", truthCompleteness: "candidates_only", groundTruthEvents: [10, 30] },
    record: { candidates: [{ eventTime: 10.5 }] },
  });
  assert.equal(metrics.recall, null, "recall 必须是 null，不能是 0 或 100%");
  assert.equal(metrics.fn, null);
  assert.equal(metrics.recallReportable, false);
  // 精确率仍可报（候选级），但同样要带分母
  assert.equal(metrics.precision.denominator, 1);
  assert.equal(canReportRecall({ truthCompleteness: "candidates_only" }), false);
});

test("汇总时只要有一个视频不可报召回，整体召回就不可报（不能拿部分冒充整段）", () => {
  const totals = aggregateMetrics([
    { tp: { value: 5, numerator: 5, denominator: 10 }, fp: { value: 1, numerator: 1, denominator: 6 }, fn: { value: 5, numerator: 5, denominator: 10 }, recallReportable: true },
    { tp: { value: 2, numerator: 2, denominator: 4 }, fp: { value: 0, numerator: 0, denominator: 2 }, fn: null, recallReportable: false },
  ]);
  assert.equal(totals.recall, null);
  assert.equal(totals.recallReportable, false);
  assert.equal(totals.tp.value, 7, "TP 仍可汇总，但不能据此推出 recall");
});

test("脱敏摘要不含真值内容与视频身份", () => {
  const summary = summarizeManifest(sampleManifest());
  assert.equal(summary.datasetId, "fake-broad-isolated-v1");
  assert.equal(summary.videoCount, 1);
  assert.equal(summary.groundTruthEventCount, 3);
  assert.equal(summary.sourceGroupCount, 1);
  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes("fake-identity-0001"), "摘要不得泄漏视频身份");
  assert.ok(!serialized.includes("10"), "摘要不得包含真值时间点", );
});
