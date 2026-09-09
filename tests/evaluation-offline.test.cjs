const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { newRunId } = require("../electron/provenance.cjs");
const { MANIFEST_SCHEMA_VERSION, MATCH_TOLERANCE_SECONDS, validateManifest } = require("../evaluation/manifest.cjs");
const { compareRuns, VERDICT, THRESHOLDS } = require("../evaluation/compare.cjs");
const { classifyVideo, classifyFeedback, EXCLUSION_CATEGORY } = require("../evaluation/exclusions.cjs");
const { validateActivationRequest, planRollback, ACTIVATION } = require("../evaluation/model-version.cjs");

/**
 * 虚构数据工厂。所有 videoIdentity / 事件时间都是假的，
 * 不对应任何真实视频、真实反馈或真实 manifest。
 */
function fakeManifest({ datasetId = "fake-broad-isolated-v1", truthCompleteness = "complete", events = [10, 30, 50], split = "test", authorization = null } = {}) {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    datasetId,
    createdAt: "2026-09-08T00:00:00.000Z",
    split,
    matching: { toleranceSeconds: MATCH_TOLERANCE_SECONDS },
    videos: [
      {
        videoId: "FAKE-0001",
        videoIdentity: "fake-identity-0001",
        sourceGroup: "fake-group-a",
        split,
        durationSeconds: 200,
        truthCompleteness,
        groundTruthEvents: events,
        authorization: authorization ?? { status: "granted", scope: "evaluation-only", grantedBy: "FICTIONAL", grantedAt: "2026-09-08", reference: "虚构示例" },
      },
    ],
    exclusions: [],
    provenance: {},
  };
}

function fakeRecord({ runId = "run-fake-11111111", eventTimes = [], videoIdentity = "fake-identity-0001", status = "complete", algorithm } = {}) {
  return {
    schemaVersion: 1,
    recordId: `dr-${runId}`,
    runId,
    projectId: "fake-project",
    source: "automatic",
    videoIdentity,
    createdAt: "2026-09-08T00:00:00.000Z",
    status,
    // 默认给一份合法算法归属（运动轨迹规则检测确实执行过）。只有专门测「算法缺失」的用例才传 null/{}。
    algorithm: algorithm === undefined ? { detector: { status: "executed" } } : algorithm,
    config: null,
    candidateCount: eventTimes.length,
    candidates: eventTimes.map((time, index) => ({ candidateStableId: `fake.${index}`, eventTime: time, trackId: index, confidence: 0.7 })),
    summary: null,
  };
}

function run({ manifest, baselineTimes, candidateTimes, ...rest }) {
  const baselineRecords = new Map([["fake-identity-0001", fakeRecord({ runId: "run-fake-base-0001", eventTimes: baselineTimes })]]);
  const candidateRecords = new Map([["fake-identity-0001", fakeRecord({ runId: "run-fake-cand-0002", eventTimes: candidateTimes })]]);
  return compareRuns({ manifest, baselineRecords, candidateRecords, ...rest });
}

// ── 任务书 4~7：准入门槛 ──────────────────────────────────────

test("固定 66 核心真值集：损失一个 TP 即 offline_fail", () => {
  const manifest = fakeManifest({ datasetId: "core-truth-66-v1", events: [10, 30, 50, 70, 90] });
  const report = run({
    manifest,
    baselineTimes: [10.5, 30.5, 50.5, 70.5, 90.5], // TP=5
    candidateTimes: [10.5, 30.5, 50.5, 70.5], // TP=4，损失 1 个
  });
  assert.equal(report.verdict, VERDICT.FAIL);
  assert.equal(report.summary.delta.tpDelta, -1);
  assert.ok(report.reasons.some((reason) => reason.includes("损失 1 个真实进球")));
  assert.equal(report.modelEnabled, false, "失败时绝不启用模型");
});

test("固定 66 核心真值集：TP 不损失则通过（精确率提升再多也换不回一个漏检）", () => {
  const manifest = fakeManifest({ datasetId: "core-truth-66-v1", events: [10, 30, 50] });
  const report = run({
    manifest,
    baselineTimes: [10.5, 30.5, 50.5, 100], // TP=3 FP=1
    candidateTimes: [10.5, 30.5, 50.5], // TP=3 FP=0
  });
  assert.equal(report.verdict, VERDICT.PASS);
  assert.equal(report.summary.delta.tpDelta, 0);
  assert.equal(report.modelEnabled, false, "pass 也不等于启用");
});

test("大评估集：召回率下降超过 1pp 即 offline_fail", () => {
  const events = Array.from({ length: 100 }, (_, i) => i * 2);
  const manifest = fakeManifest({ datasetId: "fake-broad-isolated-v1", events });
  // baseline 全中：recall = 100%
  const baselineTimes = events.map((t) => t + 0.5);
  // candidate 漏掉 10 个：recall = 90%，下降 10pp
  const candidateTimes = events.slice(0, 90).map((t) => t + 0.5);
  const report = run({ manifest, baselineTimes, candidateTimes });
  assert.equal(report.verdict, VERDICT.FAIL);
  assert.equal(report.summary.delta.recallDeltaPp, -10);
  assert.ok(report.reasons.some((reason) => reason.includes("召回率绝对下降")));
});

test("大评估集：召回率下降恰好 1pp 仍在门槛内（边界值）", () => {
  const events = Array.from({ length: 100 }, (_, i) => i * 2);
  const manifest = fakeManifest({ events });
  const baselineTimes = events.map((t) => t + 0.5); // recall 100%
  const candidateTimes = events.slice(0, 99).map((t) => t + 0.5); // recall 99%
  const report = run({ manifest, baselineTimes, candidateTimes });
  // 召回降 1pp（不超限），但精确率没提升（都是 100%）→ 精确率门槛不达标 → fail
  assert.equal(report.summary.delta.recallDeltaPp, -1);
  assert.equal(report.verdict, VERDICT.FAIL, "精确率未提升 5pp，仍然不能通过");
  assert.ok(report.reasons.some((reason) => reason.includes("精确率提升")));
});

test("大评估集：精确率提升不足 5pp 即 offline_fail", () => {
  const events = Array.from({ length: 100 }, (_, i) => i * 2);
  const manifest = fakeManifest({ events });
  const baselineTimes = [...events.map((t) => t + 0.5), ...Array.from({ length: 100 }, (_, i) => 500 + i * 3)];
  // baseline: TP=100 FP=100 → precision 50%, recall 100%
  // candidate: 去掉 2 个 FP → TP=100 FP=98 → precision 50.51%, recall 100%
  const candidateTimes = [...events.map((t) => t + 0.5), ...Array.from({ length: 98 }, (_, i) => 500 + i * 3)];
  const report = run({ manifest, baselineTimes, candidateTimes });
  assert.equal(report.summary.delta.recallDeltaPp, 0);
  assert.ok(report.summary.delta.precisionDeltaPp < THRESHOLDS.BROAD_MIN_PRECISION_GAIN_PP);
  assert.equal(report.verdict, VERDICT.FAIL);
});

test("满足双门槛得到 offline_pass，但仍不启用模型", () => {
  const events = Array.from({ length: 100 }, (_, i) => i * 2);
  const manifest = fakeManifest({ events });
  const baselineTimes = [...events.map((t) => t + 0.5), ...Array.from({ length: 100 }, (_, i) => 500 + i * 3)]; // P=50%
  const candidateTimes = events.map((t) => t + 0.5); // P=100%, R=100%
  const report = run({ manifest, baselineTimes, candidateTimes });
  assert.equal(report.verdict, VERDICT.PASS);
  assert.equal(report.summary.delta.recallDeltaPp, 0);
  assert.equal(report.summary.delta.precisionDeltaPp, 50);
  assert.equal(report.modelEnabled, false, "offline_pass 绝不等于模型已启用");
  assert.equal(report.trainingExecuted, false);
  assert.ok(report.reasons.some((reason) => reason.includes("不等于模型已启用")));
});

test("真值不完整时拒绝给结论（insufficient_evidence 不是 pass）", () => {
  const manifest = fakeManifest({ truthCompleteness: "candidates_only" });
  const report = run({ manifest, baselineTimes: [10.5], candidateTimes: [10.5] });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT, "证据不足必须明确报出，不能因为没发现坏事就判 pass");
  assert.equal(report.summary.baseline.recallPercent, null);
  assert.ok(report.reasons.some((reason) => reason.includes("禁止计算或宣称召回率")));
  assert.equal(report.exclusions.sideChannelCount, 1, "不完整真值应单列而非静默排除");
});

test("全部视频被排除时也是 insufficient_evidence，不能给出 pass", () => {
  const manifest = fakeManifest();
  const report = compareRuns({ manifest, baselineRecords: new Map(), candidateRecords: new Map() });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT);
  assert.equal(report.exclusions.includedCount, 0);
  assert.ok(report.reasons.some((reason) => reason.includes("无法得出评估结论")));
});

// ── 任务书 8：来源与授权排除 ────────────────────────────────

test("视频身份不一致被排除，且不静默纳入指标", () => {
  const manifest = fakeManifest();
  const baselineRecords = new Map([["fake-identity-0001", fakeRecord({ videoIdentity: "another-identity" })]]);
  const candidateRecords = new Map([["fake-identity-0001", fakeRecord({ videoIdentity: "another-identity" })]]);
  const report = compareRuns({ manifest, baselineRecords, candidateRecords });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT);
  assert.equal(report.exclusions.excludedCount, 1);
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH], 1);
  assert.ok(report.exclusions.excluded[0].reason.includes("不属于本视频"));
});

test("缺少检测记录（provenance 缺失）被排除", () => {
  const video = fakeManifest().videos[0];
  const result = classifyVideo({ video, record: null, expectedSplit: "test" });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.NO_DETECTION_RECORD);
});

test("检测记录缺少 runId 被排除", () => {
  const video = fakeManifest().videos[0];
  const record = fakeRecord({ runId: "" });
  const result = classifyVideo({ video, record, expectedSplit: "test" });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
});

test("跨 split 泄漏被排除", () => {
  const video = { ...fakeManifest().videos[0], split: "train" };
  const result = classifyVideo({ video, record: fakeRecord(), expectedSplit: "test" });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.CROSS_SPLIT_LEAK);
});

test("未授权数据被排除，即使有完整检测记录", () => {
  const video = {
    ...fakeManifest().videos[0],
    authorization: { status: "unknown", scope: "evaluation-only", grantedBy: "", reference: "" },
  };
  const result = classifyVideo({ video, record: fakeRecord(), expectedSplit: "test" });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.NOT_AUTHORIZED);
});

// ── 任务书 13：manual linked:false ────────────────────────────

test("manual 漏检 linked:false 保留反馈但不进指标，且无训练资格", () => {
  const snapshot = {
    id: "fake-manual-1",
    source: "manual",
    runId: "run-fake-11111111",
    algorithm: { detector: { status: "executed" } },
    attribution: { linked: false, runId: "run-fake-11111111", reason: "out_of_scan_scope" },
    missedGoal: true,
  };
  const result = classifyFeedback({ snapshot });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.MANUAL_UNLINKED);
  assert.equal(result.trainingEligible, false);
  assert.ok(result.reason.includes("保留反馈但排除出正式指标与训练"), "必须写明是保留而非丢弃");
});

test("manual 漏检已关联批次时可进候选级指标，但仍不自动取得训练资格", () => {
  const snapshot = {
    id: "fake-manual-2",
    source: "manual",
    runId: "run-fake-11111111",
    algorithm: { detector: { status: "executed" } },
    attribution: { linked: true, runId: "run-fake-11111111", reason: "within_scan_scope" },
    missedGoal: true,
  };
  const result = classifyFeedback({ snapshot });
  assert.equal(result.included, true);
  assert.equal(result.trainingEligible, false, "用户反馈不自动取得训练资格");
});

test("旧无 runId 快照单列为 legacy，不静默迁移、不进主指标", () => {
  const result = classifyFeedback({ snapshot: { id: "legacy-1", source: "automatic", missedGoal: false } });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
  assert.ok(result.reason.includes("不得静默迁移"));
});

test("反馈与评估集视频身份不一致时被排除", () => {
  const snapshot = {
    id: "s1",
    source: "automatic",
    runId: "run-fake-11111111",
    algorithm: { detector: {} },
    attribution: { linked: true, runId: "run-fake-11111111", reason: "candidate_from_run" },
    videoFingerprintV2: "some-other-video",
  };
  const video = { videoIdentity: "fake-identity-0001" };
  const result = classifyFeedback({ snapshot, video });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH);
});

// ── 任务书 15：模型版本校验失败保持当前版本 ────────────────────

const candidateModel = {
  modelVersion: "1.2.0",
  featureVersion: "motion-grid-v1",
  modelFile: "goal-temporal-motion.onnx",
  modelSha256: "a".repeat(64),
  schema: { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] },
};

test("SHA256 不匹配时拒绝启用，当前模型保持不变", () => {
  const result = validateActivationRequest({
    candidate: candidateModel,
    expectedSha256: "b".repeat(64),
    requiredFeatureVersion: "motion-grid-v1",
    expectedSchema: { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] },
    evaluationReport: { verdict: VERDICT.PASS, datasetId: "fake-broad-isolated-v1" },
    currentBaseline: { modelVersion: "1.1.0", datasetId: "fake-broad-isolated-v1" },
    authorization: { status: "granted", grantedBy: "X", reference: "r" },
  });
  assert.equal(result.state, ACTIVATION.REJECTED);
  assert.equal(result.currentModelUnchanged, true, "校验失败必须保持现有模型不变");
  assert.equal(result.modelEnabled, false);
  assert.ok(result.blocking.includes("sha256"));
});

test("featureVersion 不一致时拒绝启用（特征变了模型没重训 = 静默错误）", () => {
  const result = validateActivationRequest({
    candidate: candidateModel,
    expectedSha256: "a".repeat(64),
    requiredFeatureVersion: "motion-grid-v2",
    expectedSchema: { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] },
    evaluationReport: { verdict: VERDICT.PASS, datasetId: "fake-broad-isolated-v1" },
    currentBaseline: { modelVersion: "1.1.0", datasetId: "fake-broad-isolated-v1" },
    authorization: { status: "granted", grantedBy: "X", reference: "r" },
  });
  assert.equal(result.state, ACTIVATION.REJECTED);
  assert.equal(result.currentModelUnchanged, true);
  assert.ok(result.blocking.includes("feature_version"));
});

test("评估报告不是 offline_pass 时拒绝启用（insufficient_evidence 不是 pass）", () => {
  const result = validateActivationRequest({
    candidate: candidateModel,
    expectedSha256: "a".repeat(64),
    requiredFeatureVersion: "motion-grid-v1",
    expectedSchema: { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] },
    evaluationReport: { verdict: VERDICT.INSUFFICIENT, datasetId: "fake-broad-isolated-v1" },
    currentBaseline: { modelVersion: "1.1.0", datasetId: "fake-broad-isolated-v1" },
    authorization: { status: "granted", grantedBy: "X", reference: "r" },
  });
  assert.equal(result.state, ACTIVATION.REJECTED);
  assert.ok(result.blocking.includes("evaluation_report"));
});

test("评估报告来自别的评估集时拒绝启用（不得拿别的报告背书）", () => {
  const result = validateActivationRequest({
    candidate: candidateModel,
    expectedSha256: "a".repeat(64),
    requiredFeatureVersion: "motion-grid-v1",
    expectedSchema: { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] },
    evaluationReport: { verdict: VERDICT.PASS, datasetId: "another-dataset" },
    currentBaseline: { modelVersion: "1.1.0", datasetId: "fake-broad-isolated-v1" },
    authorization: { status: "granted", grantedBy: "X", reference: "r" },
  });
  assert.equal(result.state, ACTIVATION.REJECTED);
  assert.ok(result.blocking.includes("evaluation_report"));
});

test("全部校验通过但没有授权时，状态为待授权且当前模型不变", () => {
  const result = validateActivationRequest({
    candidate: candidateModel,
    expectedSha256: "a".repeat(64),
    requiredFeatureVersion: "motion-grid-v1",
    expectedSchema: { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] },
    evaluationReport: { verdict: VERDICT.PASS, datasetId: "fake-broad-isolated-v1" },
    currentBaseline: { modelVersion: "1.1.0", datasetId: "fake-broad-isolated-v1" },
    authorization: null,
  });
  assert.equal(result.state, ACTIVATION.APPROVED_PENDING_AUTHORIZATION);
  assert.equal(result.modelEnabled, false);
  assert.equal(result.currentModelUnchanged, true, "没授权就不能动模型");
});

test("回退计划不删除当前版本、不要求重训重评", () => {
  const result = planRollback({
    current: { modelVersion: "1.2.0", modelSha256: "a".repeat(64) },
    previous: { modelVersion: "1.1.0", modelSha256: "c".repeat(64) },
    reason: "启用后推理连续失败",
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, ACTIVATION.ROLLED_BACK);
  assert.equal(result.deleteCurrentVersion, false, "回退是指针切回，不是删掉新版本");
  assert.equal(result.trainingRequired, false);
  assert.equal(result.evaluationRequired, false);
  assert.equal(result.fromVersion, "1.2.0");
  assert.equal(result.toVersion, "1.1.0");
});

test("回退缺少上一版本哈希时拒绝，保持当前版本", () => {
  const result = planRollback({ current: { modelVersion: "1.2.0" }, previous: { modelVersion: "1.1.0" }, reason: "x" });
  assert.equal(result.ok, false);
  assert.equal(result.state, ACTIVATION.REJECTED);
});

// ── 第二轮自查回归（均需在修复前失败）────────────────────────

const OK_SCHEMA = { featureCount: 96, inputNames: ["motion_grid"], outputNames: ["goal_score"] };
const baseActivation = {
  candidate: candidateModel,
  expectedSha256: "a".repeat(64),
  requiredFeatureVersion: "motion-grid-v1",
  expectedSchema: OK_SCHEMA,
  evaluationReport: { verdict: VERDICT.PASS, datasetId: "fake-broad-isolated-v1" },
  currentBaseline: { modelVersion: "1.1.0", datasetId: "fake-broad-isolated-v1" },
  authorization: { status: "granted", grantedBy: "X", reference: "r" },
};

test("回归：featureCount 不一致时拒绝启用（哈希一致不代表能吃当前特征）", () => {
  const result = validateActivationRequest({
    ...baseActivation,
    expectedSchema: { ...OK_SCHEMA, featureCount: 128 },
  });
  assert.equal(result.state, ACTIVATION.REJECTED, "修复前缺 schema 校验，会因哈希一致而误放行");
  assert.equal(result.currentModelUnchanged, true);
  assert.ok(result.blocking.includes("schema"));
  assert.ok(result.checks.find((c) => c.name === "schema").detail.includes("featureCount"));
});

test("回归：模型输出名不一致时拒绝启用", () => {
  const result = validateActivationRequest({
    ...baseActivation,
    expectedSchema: { ...OK_SCHEMA, outputNames: ["prob"] },
  });
  assert.equal(result.state, ACTIVATION.REJECTED);
  assert.ok(result.blocking.includes("schema"));
});

test("回归：未提供期望 schema 时拒绝启用，不得宣称校验通过", () => {
  const result = validateActivationRequest({ ...baseActivation, expectedSchema: null });
  assert.equal(result.state, ACTIVATION.REJECTED, "无法验证结构契约就必须拒绝，不能跳过当作通过");
  assert.ok(result.blocking.includes("schema"));
});

test("回归：schema 一致时该项通过（正向验证，避免校验写成一律拒绝）", () => {
  const result = validateActivationRequest(baseActivation);
  assert.equal(result.state, ACTIVATION.ACTIVE);
  assert.ok(result.checks.find((c) => c.name === "schema").passed);
});

test("回归：--out 指向输入文件时必须拒绝，不得覆盖输入", () => {
  const { main } = require("../scripts/run-offline-evaluation.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-out-guard-"));
  const manifestPath = path.join(dir, "m.json");
  const baselinePath = path.join(dir, "b.json");
  const candidatePath = path.join(dir, "c.json");
  fs.writeFileSync(manifestPath, JSON.stringify(fakeManifest()));
  fs.writeFileSync(baselinePath, JSON.stringify(fakeRecord({ eventTimes: [10.5, 30.5, 50.5] })));
  fs.writeFileSync(candidatePath, JSON.stringify(fakeRecord({ runId: "run-fake-cand-0002", eventTimes: [10.5, 30.5, 50.5] })));
  const manifestBefore = fs.readFileSync(manifestPath, "utf8");

  const code = main(["--manifest", manifestPath, "--baseline", baselinePath, "--candidate", candidatePath, "--out", manifestPath]);
  assert.equal(code, 2, "修复前会把私有评估集直接覆盖成评估报告");
  assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestBefore, "输入文件必须原样保留");
  assert.ok(!JSON.parse(fs.readFileSync(manifestPath, "utf8")).verdict, "输入里不得出现报告字段");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("回归：CLI 报告必须给出 FN / 真值总数 / 候选总数，不能只给百分比", () => {
  const { main } = require("../scripts/run-offline-evaluation.cjs");
  const chunks = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    main([
      "--manifest", path.resolve("evaluation/fixtures/manifest-fake-broad.json"),
      "--baseline", path.resolve("evaluation/fixtures/baseline-fake-broad.json"),
      "--candidate", path.resolve("evaluation/fixtures/candidate-fake-broad-pass.json"),
    ]);
  } finally {
    process.stdout.write = original;
  }
  const out = chunks.join("");
  assert.ok(out.includes("FN(漏报)"), "修复前表格没有 FN 行");
  assert.ok(out.includes("真值总数"), "修复前没有真值总数");
  assert.ok(out.includes("候选总数"), "修复前没有候选总数");
  assert.ok(/TP\(命中\)\s+8/.test(out), "必须给出 TP 绝对数");
});

test("回归：伪造 runId 时不得冒用 renderer 传入的归属，必须以不可变记录验证", () => {
  const { resolveFeedbackProvenance } = require("../electron/provenance.cjs");
  const realRun = newRunId();
  const record = { status: "complete", runId: realRun, videoIdentity: "vid-A", source: "automatic", candidates: [{ candidateStableId: "s1", eventTime: 10 }] };
  const findRecord = (runId) => (runId === realRun ? record : null);

  const forged = resolveFeedbackProvenance(
    { candidateStableId: "s1", source: "automatic", runId: newRunId(), videoFingerprintV2: "vid-A", algorithm: { detector: { modelVersion: "FAKE" } } },
    { findRecord },
  );
  assert.equal(forged.algorithm, null, "不得拿 renderer 传入的 algorithm 冒充历史归属");
  assert.equal(forged.attribution.reason, "record_missing");
  assert.equal(forged.detectionRecordId, null);

  const mismatch = resolveFeedbackProvenance({ candidateStableId: "s1", source: "automatic", runId: realRun, videoFingerprintV2: "vid-B" }, { findRecord });
  assert.equal(mismatch.attribution.reason, "video_identity_mismatch");

  const notMember = resolveFeedbackProvenance({ candidateStableId: "GHOST", source: "automatic", runId: realRun, videoFingerprintV2: "vid-A" }, { findRecord });
  assert.equal(notMember.attribution.reason, "candidate_not_in_record");
});

test("回归：重复读取旧快照不得改写文件，也不得补填 runId", () => {
  const { writeFeedbackSnapshot, readFeedbackSnapshots } = require("../electron/feedback-snapshots.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-legacy-read-"));
  const snapshot = writeFeedbackSnapshot(dir, "p", { candidateStableId: "old-1", source: "automatic", eventTime: 5, status: "confirmed_goal", projectId: "p" });
  const file = path.join(dir, "feedback", "p", `${snapshot.id}.json`);
  const before = fs.readFileSync(file, "utf8");
  readFeedbackSnapshots(dir, "p");
  readFeedbackSnapshots(dir, "p");
  const after = fs.readFileSync(file, "utf8");
  assert.equal(after, before, "读取不得产生任何写操作");
  assert.equal(JSON.parse(after).runId, undefined, "旧快照不得被补填 runId 而错误归属到某批次");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("回归：同一 runId 的快照 id 必须稳定可复现（跨批次提交依赖它）", () => {
  const { buildSnapshotId } = require("../electron/feedback-snapshots.cjs");
  const runA = newRunId();
  const runB = newRunId();
  const first = buildSnapshotId({ candidateStableId: "s1", runId: runA, source: "automatic" });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(buildSnapshotId({ candidateStableId: "s1", runId: runA, source: "automatic" }), first, "同输入必须得到同一个 id");
  }
  assert.notEqual(buildSnapshotId({ candidateStableId: "s1", runId: runB, source: "automatic" }), first);
  assert.ok(/^[A-Za-z0-9._-]+$/.test(first), "id 会拼进文件路径，必须只含安全字符");
});

// ── 任务书 16：不读取未显式传入的输入 ──────────────────────────

test("CLI 未提供输入路径时必须报错，不得偷偷扫描默认目录", () => {
  const { main, loadRecords } = require("../scripts/run-offline-evaluation.cjs");
  // 造一个「如果命令偷读默认目录就会找到东西」的环境
  const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-fake-userdata-"));
  fs.mkdirSync(path.join(fakeUserData, "feedback", "proj-1"), { recursive: true });
  fs.writeFileSync(path.join(fakeUserData, "feedback", "proj-1", "snap.json"), JSON.stringify({ id: "sneaky" }));

  assert.throws(() => loadRecords(undefined, "baseline"), /缺少 --baseline/, "缺路径必须显式报错");
  assert.throws(() => loadRecords("", "baseline"), /缺少 --baseline/);
  // 只给 manifest、不给检测记录 → 退出码 2，且不会生成结论
  const manifestPath = path.join(fakeUserData, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(fakeManifest()));
  assert.equal(main(["--manifest", manifestPath]), 2, "缺少 baseline/candidate 必须拒绝继续");
  // 不传任何参数
  assert.equal(main([]), 2);

  fs.rmSync(fakeUserData, { recursive: true, force: true });
});

test("evaluationProfile 显式声明优先于 datasetId 启发式（broad-66-clips 不该被当核心集）", () => {
  // datasetId 里带 66，但显式声明为 broad：必须走双门槛，而不是「零 TP 损失」
  const manifest = fakeManifest({ datasetId: "broad-66-clips-v1", events: [10, 30, 50] });
  manifest.evaluationProfile = "broad";
  const report = run({ manifest, baselineTimes: [10.5, 30.5, 50.5], candidateTimes: [10.5, 30.5] });
  assert.equal(report.verdict, VERDICT.FAIL);
  assert.ok(
    report.reasons.some((reason) => reason.includes("召回率绝对下降")),
    "显式 broad 时必须按召回门槛判定，而不是按核心集的 TP 损失判定",
  );
});

test("evaluationProfile=core-66 显式声明时按零 TP 损失判定", () => {
  const manifest = fakeManifest({ datasetId: "some-other-name", events: [10, 30, 50] });
  manifest.evaluationProfile = "core-66";
  const report = run({ manifest, baselineTimes: [10.5, 30.5, 50.5], candidateTimes: [10.5, 30.5] });
  assert.equal(report.verdict, VERDICT.FAIL);
  assert.ok(report.reasons.some((reason) => reason.includes("损失 1 个真实进球")));
});

test("回归：manifest 内重复 videoIdentity 被拒（否则同一批候选被数两遍虚增指标）", () => {
  const manifest = fakeManifest();
  manifest.videos.push({ ...manifest.videos[0], videoId: "FAKE-0002", sourceGroup: "fake-group-b" });
  const result = validateManifest(manifest);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.code === "video_identity_duplicate"),
    "同一 videoIdentity 即便同 split 也必须被拒：两条条目会共享同一份检测记录",
  );
  // 即便绕过校验直接调用比较器，也不得产出指标
  const report = compareRuns({
    manifest,
    baselineRecords: new Map([["fake-identity-0001", fakeRecord({ eventTimes: [10.5, 30.5] })]]),
    candidateRecords: new Map([["fake-identity-0001", fakeRecord({ eventTimes: [10.5, 30.5] })]]),
  });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT);
  assert.equal(report.summary, null, "非法 manifest 不得产出任何可被引用的数字");
});

test("回归：未通过校验的 manifest 直接喂给比较器也必须拒绝产出指标", () => {
  const manifest = fakeManifest();
  manifest.matching = { toleranceSeconds: 5 }; // 非法：改容差
  const report = compareRuns({ manifest, baselineRecords: new Map(), candidateRecords: new Map() });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT);
  assert.equal(report.summary, null);
  assert.ok(report.reasons.some((reason) => reason.includes("tolerance_immutable")));
});

test("回归：旧无 runId 快照不得锁死新批次的提交入口（前后端口径必须一致）", () => {
  const { buildSnapshotId } = require("../electron/feedback-snapshots.cjs");
  const { newRunId } = require("../electron/provenance.cjs");
  // 前端与后端共用同一份批次判定逻辑，这里直接验证前端实现
  const { snapshotBelongsToBatch } = require("../src/feedback-provenance.ts");
  const identity = "fp.automatic.5000.1";
  const legacyId = buildSnapshotId({ candidateStableId: identity });
  const currentRunId = newRunId();
  const newId = buildSnapshotId({ candidateStableId: identity, runId: currentRunId, source: "automatic" });

  // 后端：新批次会生成不同的 id，因此可以另存一份
  assert.notEqual(legacyId, newId);
  // 前端：旧快照不属于任何批次，当前有批次时必须判定为「不属于本批次」，
  // 否则 UI 会显示「已提交」并锁死新批次提交入口，与后端行为矛盾。
  const legacySnapshot = { id: legacyId, candidateStableId: identity, source: "automatic", runId: undefined };
  assert.equal(
    snapshotBelongsToBatch(legacySnapshot, currentRunId),
    false,
    "旧快照在当前有批次时不得被当成已提交（修复前这里返回 true，导致跨 runId 提交不可达）",
  );
  // 没有当前批次时（旧数据场景），旧快照仍应匹配，保证 legacy 状态不丢失
  assert.equal(snapshotBelongsToBatch(legacySnapshot, undefined), true);
  // 同批次快照必须匹配
  assert.equal(snapshotBelongsToBatch({ ...legacySnapshot, runId: currentRunId }, currentRunId), true);
  // 跨批次快照不得互相匹配
  assert.equal(snapshotBelongsToBatch({ ...legacySnapshot, runId: "run-other-22222222" }, currentRunId), false);
});

test("比较器是纯函数：不读文件系统，只吃传入的记录对象", () => {
  // 用一个不存在的 videoIdentity 构造 manifest，如果 compareRuns 偷偷去读 userData/artifacts 就会找到别的东西；
  // 这里断言它只会报「缺少检测记录」，而不是凭空算出指标。
  const manifest = fakeManifest();
  const report = compareRuns({
    manifest,
    baselineRecords: new Map([["fake-identity-0001", fakeRecord({ status: "incomplete" })]]),
    candidateRecords: new Map([["fake-identity-0001", fakeRecord({ status: "incomplete" })]]),
  });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT);
  assert.equal(report.exclusions.excludedCount, 1);
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.NO_DETECTION_RECORD], 1);
  assert.equal(report.summary.baseline.tp.value, 0, "不得从不完整记录里算出任何指标");
});

// ── 主 Agent 独立复核发现的 4 个验收阻塞（均需在修复前失败）──────────

test("阻塞1回归：核心集真值不完整必须 insufficient_evidence，不得绕过完整性检查判 pass", () => {
  const manifest = fakeManifest({ datasetId: "some-other-name", truthCompleteness: "candidates_only" });
  manifest.evaluationProfile = "core-66";
  const report = run({ manifest, baselineTimes: [10.5, 30.5], candidateTimes: [10.5, 30.5] });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT, "修复前核心集 candidates_only 会被判 offline_pass");
  assert.equal(report.summary.candidate.recallPercent, null);
  assert.ok(report.reasons.some((reason) => reason.includes("真值不完整")));
});

test("阻塞2回归：manifest.exclusions 显式排除的视频必须真正排除并保留原因", () => {
  const manifest = fakeManifest();
  manifest.exclusions = [{ videoId: "FAKE-0001", reason: "标注未完成，暂不纳入评估" }];
  const report = run({ manifest, baselineTimes: [10.5, 30.5, 50.5], candidateTimes: [10.5, 30.5, 50.5] });
  assert.equal(report.exclusions.excludedCount, 1, "修复前 excludedCount=0，人工排除被当摆设");
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.MANIFEST_EXCLUDED], 1);
  assert.ok(report.exclusions.excluded[0].reason.includes("标注未完成"), "排除原因必须保留，不得静默丢弃");
  assert.equal(report.summary.baseline.tp.value, 0, "被排除视频不得贡献任何指标");
  assert.equal(report.verdict, VERDICT.INSUFFICIENT);
});

test("阻塞2混合：显式排除项不得污染总指标，剩余有效项单独计", () => {
  const manifest = fakeManifest({ events: [10, 30, 50] });
  manifest.videos.push({ ...manifest.videos[0], videoId: "FAKE-0002", videoIdentity: "fake-identity-0002", sourceGroup: "fake-group-b" });
  manifest.exclusions = [{ videoId: "FAKE-0002", reason: "标注未完成" }];
  const baselineRecords = new Map([
    ["fake-identity-0001", fakeRecord({ runId: "run-b1", eventTimes: [10.5, 30.5, 50.5] })],
    ["fake-identity-0002", fakeRecord({ runId: "run-b2", videoIdentity: "fake-identity-0002", eventTimes: [10.5, 30.5, 50.5] })],
  ]);
  const candidateRecords = new Map([
    ["fake-identity-0001", fakeRecord({ runId: "run-c1", eventTimes: [10.5, 30.5, 50.5] })],
    ["fake-identity-0002", fakeRecord({ runId: "run-c2", videoIdentity: "fake-identity-0002", eventTimes: [10.5, 30.5, 50.5] })],
  ]);
  const report = compareRuns({ manifest, baselineRecords, candidateRecords });
  assert.equal(report.exclusions.excludedCount, 1);
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.MANIFEST_EXCLUDED], 1);
  // 只有 FAKE-0001 进指标：TP 应为 3（修复前被排除的 FAKE-0002 也计入，会变成 6）
  assert.equal(report.summary.baseline.tp.value, 3);
  assert.equal(report.summary.candidate.tp.value, 3);
});

test("阻塞3回归：检测记录 algorithm=null 必须排除，不得靠空归属通过", () => {
  const manifest = fakeManifest();
  const baselineRecords = new Map([["fake-identity-0001", fakeRecord({ runId: "run-b", eventTimes: [10.5], algorithm: null })]]);
  const candidateRecords = new Map([["fake-identity-0001", fakeRecord({ runId: "run-c", eventTimes: [10.5], algorithm: null })]]);
  const report = compareRuns({ manifest, baselineRecords, candidateRecords });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT, "修复前 algorithm=null 仍能算出指标并给结论");
  assert.equal(report.exclusions.excludedCount, 1);
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.MISSING_PROVENANCE], 1);
});

test("阻塞3回归：algorithm 为空对象 {} 也必须排除（任意非空对象不得冒充归属）", () => {
  const video = fakeManifest().videos[0];
  const result = classifyVideo({ video, record: fakeRecord({ algorithm: {} }), expectedSplit: "test" });
  assert.equal(result.included, false);
  assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
});

test("阻塞3回归：metadata_incomplete 是明确记录，允许进指标但必须注明（与完全缺失区分）", () => {
  const video = fakeManifest().videos[0];
  const record = fakeRecord({
    algorithm: {
      detector: { status: "executed" },
      eventScorer: { status: "metadata_incomplete" },
      temporalScorer: { status: "metadata_incomplete" },
    },
  });
  const result = classifyVideo({ video, record, expectedSplit: "test" });
  assert.equal(result.included, true, "明确记录的 metadata_incomplete 不得被当成完全缺失而误排除");
  assert.ok(result.algorithmIncomplete && result.algorithmIncomplete.length > 0, "必须把版本未知的来源单列注明");
});

test("阻塞4回归：反馈 algorithm 为空对象 {} 必须排除（不得靠任意非空对象通过）", () => {
  const result = classifyFeedback({ snapshot: { id: "s1", source: "automatic", runId: "run-a-11111111", algorithm: {} } });
  assert.equal(result.included, false, "修复前 algorithm={} 会被判 included=true");
  assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
  assert.equal(result.trainingEligible, false);
});

test("阻塞4回归：反馈所属视频未授权时必须排除（显式评估授权核验）", () => {
  const snapshot = {
    id: "s2",
    source: "automatic",
    runId: "run-a-11111111",
    algorithm: { detector: { status: "executed" } },
    videoFingerprintV2: "fake-identity-0001",
  };
  const video = { videoIdentity: "fake-identity-0001", authorization: { status: "denied" } };
  const result = classifyFeedback({ snapshot, video });
  assert.equal(result.included, false, "修复前只看视频身份一致，未授权视频的反馈仍被纳入");
  assert.equal(result.category, EXCLUSION_CATEGORY.NOT_AUTHORIZED);
  assert.equal(result.trainingEligible, false);
});

test("阻塞4回归：反馈所属视频不在评估集内时必须排除，不得混入本集统计", () => {
  const manifest = fakeManifest();
  const feedbackSnapshots = [
    { id: "s3", source: "automatic", runId: "run-a-11111111", algorithm: { detector: { status: "executed" } }, videoFingerprintV2: "some-unrelated-video" },
  ];
  const report = run({ manifest, baselineTimes: [10.5], candidateTimes: [10.5], feedbackSnapshots });
  assert.equal(report.feedback.total, 1);
  assert.equal(report.feedback.includedCount, 0, "修复前无匹配视频的反馈会被计入本集");
  assert.equal(report.feedback.excludedCount, 1);
});
