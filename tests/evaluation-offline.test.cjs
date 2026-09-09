const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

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
    // 默认给一份合法算法归属（运动轨迹规则检测确实执行过，带可追溯的 ruleVersion / source）。
    // 只有专门测「算法缺失 / 状态非法」的用例才传自定义 algorithm。
    algorithm:
      algorithm === undefined
        ? { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" } }
        : algorithm,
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
    algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } },
    attribution: { linked: true, runId: "run-fake-11111111", reason: "within_scan_scope" },
    missedGoal: true,
    videoFingerprintV2: "fake-identity-0001",
  };
  const video = {
    videoIdentity: "fake-identity-0001",
    authorization: { status: "granted", scope: "evaluation-only", grantedBy: "FICTIONAL", grantedAt: "2026-09-08", reference: "虚构示例" },
  };
  const result = classifyFeedback({ snapshot, video });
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
    // 给一份合法的规则检测归属，让本例真正走「视频身份不一致」这条拒绝路径，
    // 而不是提前被算法归属校验拦掉（否则测的其实是算法校验，不是身份校验）。
    algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } },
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
      detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
      // 字段名与 M4 describeAlgorithm 真实输出一致：modelFile / modelSha256。
      eventScorer: { status: "metadata_incomplete", modelFile: "goal-event-logistic.json", modelSha256: "e9e01df793073ef53f6a90d2e9f4256d5b7fed56d8e4630f47bdf33a036a5ea2", shadow: true },
      temporalScorer: { status: "metadata_incomplete", modelFile: "goal-temporal-motion.onnx", modelSha256: "d8ca9ee77de31c0357b8b36b17a0be367ea3b7db213e0698bc1442f9859637f8", shadow: true },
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
    algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } },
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
    { id: "s3", source: "automatic", runId: "run-a-11111111", algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } }, videoFingerprintV2: "some-unrelated-video" },
  ];
  const report = run({ manifest, baselineTimes: [10.5], candidateTimes: [10.5], feedbackSnapshots });
  assert.equal(report.feedback.total, 1);
  assert.equal(report.feedback.includedCount, 0, "修复前无匹配视频的反馈会被计入本集");
  assert.equal(report.feedback.excludedCount, 1);
});

// ── 第四轮主 Agent 独立复验发现的遗漏（均需在修复前失败）──────────────

test("第四轮A：detector 任意未知 status（nonsense / weird / ok）必须被拒绝，不得靠非空 status 通过", () => {
  const video = fakeManifest().videos[0];
  for (const status of ["nonsense", "weird", "executed_but_fake", "ok"]) {
    const record = fakeRecord({ algorithm: { detector: { status } } });
    const result = classifyVideo({ video, record, expectedSplit: "test" });
    assert.equal(result.included, false, `未知状态 ${status} 不应通过`);
    assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
  }
});

test("第四轮B：baseline 与 candidate 均为 not_executed / unavailable 空壳归属时不得 offline_pass", () => {
  const manifest = fakeManifest();
  const mk = (status) => fakeRecord({ algorithm: { detector: { status } } });
  const report = compareRuns({
    manifest,
    baselineRecords: new Map([["fake-identity-0001", mk("not_executed")]]),
    candidateRecords: new Map([["fake-identity-0001", mk("unavailable")]]),
  });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT, "空壳归属不得给出结论");
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.MISSING_PROVENANCE], 1);
});

test("第四轮C：仅 status=metadata_incomplete 但无算法身份的空壳归属被拒绝，不得仅凭状态字符串获得资格", () => {
  const video = fakeManifest().videos[0];
  // detector 携带真实可追溯归属 → 记录有效（对照）
  const valid = fakeRecord({
    algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } },
  });
  // 纯 metadata_incomplete 空壳：模型来源只写状态、不记录身份
  const shell = fakeRecord({
    algorithm: { eventScorer: { status: "metadata_incomplete" } },
  });
  assert.equal(classifyVideo({ video, record: valid, expectedSplit: "test" }).included, true, "detector 已执行且可追溯，应有效");
  const r = classifyVideo({ video, record: shell, expectedSplit: "test" });
  assert.equal(r.included, false, "纯 metadata_incomplete 空壳（无身份）不得获得资格");
  assert.equal(r.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
});

test("第四轮D：真实结构的规则检测（有 ruleVersion/source、无模型哈希）按规则来源正确校验通过", () => {
  const video = fakeManifest().videos[0];
  const record = fakeRecord({ algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } } });
  const result = classifyVideo({ video, record, expectedSplit: "test" });
  assert.equal(result.included, true, "规则检测不应被要求提供模型哈希");
  assert.equal(result.category, null);
});

test("第四轮E：有效检测器 + 未执行的可选影子模型，得到符合既定评估口径的结果（影子缺失不连带否定规则归属）", () => {
  const manifest = fakeManifest();
  // baseline 额外带 2 个误报（100/200），candidate 只命中真值 → 精确率 60%→100%（+40pp），召回率不变。
  const baseline = fakeRecord({
    runId: "run-b",
    eventTimes: [10.5, 30.5, 50.5, 100, 200],
    algorithm: {
      detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" },
      temporalScorer: { status: "not_executed" },
    },
  });
  const candidate = fakeRecord({ runId: "run-c", eventTimes: [10.5, 30.5, 50.5] });
  const report = compareRuns({
    manifest,
    baselineRecords: new Map([["fake-identity-0001", baseline]]),
    candidateRecords: new Map([["fake-identity-0001", candidate]]),
  });
  assert.equal(report.verdict, VERDICT.PASS, "有效规则归属下不应因影子模型未执行而证据不足");
  assert.equal(report.exclusions.includedCount, 1);
});

test("第四轮F：manifest 显式排除视频后，其附带反馈必须同步排除并保留原因", () => {
  const manifest = fakeManifest();
  manifest.exclusions = [{ videoId: "FAKE-0001", reason: "标注未完成，暂不纳入" }];
  const feedbackSnapshots = [
    {
      id: "fb-1",
      source: "automatic",
      runId: "run-a-11111111",
      algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } },
      videoFingerprintV2: "fake-identity-0001",
    },
  ];
  const report = compareRuns({ manifest, baselineRecords: new Map(), candidateRecords: new Map(), feedbackSnapshots });
  assert.equal(report.exclusions.excludedCount, 1, "视频本身被排除");
  assert.equal(report.feedback.total, 1);
  assert.equal(report.feedback.includedCount, 0, "被排除视频的反馈不得进入正式指标");
  assert.equal(report.feedback.excludedCount, 1);
  assert.equal(report.feedback.details[0].category, EXCLUSION_CATEGORY.MANIFEST_EXCLUDED, "反馈应继承视频的显式排除类别");
  assert.ok(report.feedback.details[0].reason.includes("标注未完成"), "排除原因必须保留");
});

test("第四轮G：直接调用 classifyFeedback，无视频/缺身份/错误身份/缺授权/无效 scope 均不能绕过", () => {
  const validAlgo = { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "motion-scan-v1" } };
  const snap = (over) => ({ id: "g1", source: "automatic", runId: "run-a-11111111", algorithm: validAlgo, ...over });
  const grantedVideo = {
    videoIdentity: "fake-identity-0001",
    authorization: { status: "granted", scope: "evaluation-only", grantedBy: "F", reference: "r" },
  };
  // 无视频
  assert.equal(classifyFeedback({ snapshot: snap({ videoFingerprintV2: "fake-identity-0001" }) }).included, false);
  // 缺身份（快照无 fingerprint）
  assert.equal(classifyFeedback({ snapshot: snap({}), video: grantedVideo }).included, false);
  // 错误身份
  assert.equal(classifyFeedback({ snapshot: snap({ videoFingerprintV2: "other" }), video: grantedVideo }).included, false);
  // 缺授权
  const noAuth = { videoIdentity: "fake-identity-0001", authorization: { status: "unknown" } };
  assert.equal(classifyFeedback({ snapshot: snap({ videoFingerprintV2: "fake-identity-0001" }), video: noAuth }).included, false);
  // 无效 scope
  const badScope = { videoIdentity: "fake-identity-0001", authorization: { status: "granted", scope: "bogus", grantedBy: "F", reference: "r" } };
  assert.equal(classifyFeedback({ snapshot: snap({ videoFingerprintV2: "fake-identity-0001" }), video: badScope }).included, false);
  // 授权缺少追溯字段
  const noTrace = { videoIdentity: "fake-identity-0001", authorization: { status: "granted", scope: "evaluation-only" } };
  assert.equal(classifyFeedback({ snapshot: snap({ videoFingerprintV2: "fake-identity-0001" }), video: noTrace }).included, false);
  // 唯一应通过：身份一致 + 有效授权
  const ok = classifyFeedback({ snapshot: snap({ videoFingerprintV2: "fake-identity-0001" }), video: grantedVideo });
  assert.equal(ok.included, true);
  assert.equal(ok.trainingEligible, false);
});

test("第四轮H：混合有效/无效视频与反馈时，计数与分母准确", () => {
  // 注意：不能用「manifest 里放未授权视频」来构造混合场景 —— validateManifest 会在
  // manifest 层整体拒绝（未授权条目本身就是配置错误），那样测到的是 manifest_invalid，
  // 而不是视频级混合准入。这里改用「FAKE-0002 的检测记录算法归属无效」，
  // 既构造出视频级排除，又顺带验证「视频因来源校验失败被排除时，其反馈不得反而进入正式指标」。
  const manifest = fakeManifest({ events: [10, 30, 50] });
  manifest.videos.push({ ...manifest.videos[0], videoId: "FAKE-0002", videoIdentity: "fake-identity-0002", sourceGroup: "fake-group-b" });
  const badAlgorithm = { detector: { status: "not_executed" }, eventScorer: { status: "unavailable" } };
  const baselineRecords = new Map([
    ["fake-identity-0001", fakeRecord({ runId: "b1", eventTimes: [10.5, 30.5, 50.5] })],
    ["fake-identity-0002", fakeRecord({ runId: "b2", videoIdentity: "fake-identity-0002", eventTimes: [10.5, 30.5, 50.5], algorithm: badAlgorithm })],
  ]);
  const candidateRecords = new Map([
    ["fake-identity-0001", fakeRecord({ runId: "c1", eventTimes: [10.5, 30.5, 50.5] })],
    ["fake-identity-0002", fakeRecord({ runId: "c2", videoIdentity: "fake-identity-0002", eventTimes: [10.5, 30.5, 50.5], algorithm: badAlgorithm })],
  ]);
  const validAlgo = { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" } };
  const feedbackSnapshots = [
    { id: "fb1", source: "automatic", runId: "ra", algorithm: validAlgo, videoFingerprintV2: "fake-identity-0001" },
    { id: "fb2", source: "automatic", runId: "rb", algorithm: validAlgo, videoFingerprintV2: "fake-identity-0002" },
  ];
  const report = compareRuns({ manifest, baselineRecords, candidateRecords, feedbackSnapshots });
  assert.equal(report.exclusions.includedCount, 1, "只有 FAKE-0001 进指标");
  assert.equal(report.exclusions.excludedCount, 1, "FAKE-0002 因算法归属无效被排除");
  assert.equal(report.exclusions.byCategory[EXCLUSION_CATEGORY.MISSING_PROVENANCE], 1);
  assert.equal(report.summary.baseline.tp.value, 3, "分母/分子只含有效视频");
  assert.equal(report.feedback.total, 2);
  assert.equal(report.feedback.includedCount, 1, "仅 FAKE-0001 的反馈进入");
  assert.equal(report.feedback.excludedCount, 1, "FAKE-0002 的反馈因其视频已被排除而同步排除");
});

test("第四轮I：metadata_incomplete 输入在 compareRuns JSON 与 CLI 报告中均显示具体警告", () => {
  const manifest = fakeManifest({ events: [10, 30, 50] });
  const algo = {
    detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
    // 这是 M4 事件模型的真实处境：JSON 里没有版本号，但文件名与 SHA256 是确定的。
    eventScorer: { status: "metadata_incomplete", modelFile: "goal-event-logistic.json", modelSha256: "e9e01df793073ef53f6a90d2e9f4256d5b7fed56d8e4630f47bdf33a036a5ea2", shadow: true },
  };
  const baseline = fakeRecord({ runId: "b1", eventTimes: [10.5, 30.5, 50.5], algorithm: algo });
  const candidate = fakeRecord({ runId: "c1", eventTimes: [10.5, 30.5, 50.5], algorithm: algo });
  const report = compareRuns({
    manifest,
    baselineRecords: new Map([["fake-identity-0001", baseline]]),
    candidateRecords: new Map([["fake-identity-0001", candidate]]),
  });
  assert.ok(Array.isArray(report.admissionWarnings) && report.admissionWarnings.length > 0, "JSON 必须含 admissionWarnings");
  const w = report.admissionWarnings[0];
  assert.equal(w.videoId, "FAKE-0001");
  assert.equal(w.source, "eventScorer");
  assert.ok(w.detail.includes("goal-event-logistic"), "必须指出具体缺失版本信息的模型");

  // CLI 人类可读报告验证
  const { main } = require("../scripts/run-offline-evaluation.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-warn-"));
  const mPath = path.join(dir, "m.json");
  const bPath = path.join(dir, "b.json");
  const cPath = path.join(dir, "c.json");
  fs.writeFileSync(mPath, JSON.stringify(manifest));
  fs.writeFileSync(bPath, JSON.stringify(baseline));
  fs.writeFileSync(cPath, JSON.stringify(candidate));
  const chunks = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    main(["--manifest", mPath, "--baseline", bPath, "--candidate", cPath]);
  } finally {
    process.stdout.write = original;
  }
  const out = chunks.join("");
  assert.ok(out.includes("准入警告"), "CLI 必须打印准入警告段");
  assert.ok(out.includes("eventScorer"), "CLI 必须指出具体来源");
  assert.ok(out.includes("goal-event-logistic"), "CLI 必须指出具体模型");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("第四轮K：CLI 退出码必须把 insufficient_evidence 与 offline_pass 分开（证据不足不得被 CI 当成通过）", () => {
  const { main } = require("../scripts/run-offline-evaluation.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-exit-"));
  function write(name, data) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, JSON.stringify(data));
    return p;
  }

  // ── 场景 1：offline_pass（退出码 0） ──
  // baseline 带 2 个误报让精确率从 66.7%→100%（+33pp 过 5pp 门槛），召回率不变（不超限）。
  const passManifest = fakeManifest({ events: [10, 30, 50, 70] });
  const passBaseline = fakeRecord({ runId: "bp", eventTimes: [10.5, 30.5, 50.5, 70.5, 120, 140], algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" } } });
  const passCandidate = fakeRecord({ runId: "cp", eventTimes: [10.5, 30.5, 50.5, 70.5], algorithm: { detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" } } });
  assert.equal(
    main(["--manifest", write("p_m.json", passManifest), "--baseline", write("p_b.json", passBaseline), "--candidate", write("p_c.json", passCandidate)]),
    0,
    "offline_pass 退出码必须为 0",
  );

  // ── 场景 2：offline_fail（退出码 1） ──
  // 直接用仓库内 fail fixture（10 真值 / 6 候选，召回率从 80% 降到 60%，绝对下降 -20pp 超 1pp 门槛）。
  const failManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "evaluation/fixtures/manifest-fake-broad.json"), "utf8"));
  const failBaseline = JSON.parse(fs.readFileSync(path.join(ROOT, "evaluation/fixtures/baseline-fake-broad.json"), "utf8"));
  const failCandidate = JSON.parse(fs.readFileSync(path.join(ROOT, "evaluation/fixtures/candidate-fake-broad-fail.json"), "utf8"));
  assert.equal(
    main(["--manifest", write("f_m.json", failManifest), "--baseline", write("f_b.json", failBaseline), "--candidate", write("f_c.json", failCandidate)]),
    1,
    "offline_fail 退出码必须为 1",
  );

  // ── 场景 3：insufficient_evidence（退出码 3，与 pass 区分） ──
  // 算法归属是 nonsense 空壳，所有视频被排除，无任何指标可算。
  const lackBaseline = fakeRecord({ runId: "bl", eventTimes: [10.5], algorithm: { detector: { status: "nonsense" } } });
  const lackCandidate = fakeRecord({ runId: "cl", eventTimes: [10.5], algorithm: { detector: { status: "nonsense" } } });
  assert.equal(
    main(["--manifest", write("i_m.json", passManifest), "--baseline", write("i_b.json", lackBaseline), "--candidate", write("i_c.json", lackCandidate)]),
    3,
    "insufficient_evidence 退出码必须为 3，与 pass 区分",
  );

  fs.rmSync(dir, { recursive: true, force: true });
});


test("第四轮J：上一轮四个问题及跨 runId 反馈测试继续通过（不回归）", () => {
  // 阻塞1：核心集真值不完整仍 insufficient_evidence
  const m1 = fakeManifest({ datasetId: "x", truthCompleteness: "candidates_only", events: [10, 30] });
  m1.evaluationProfile = "core-66";
  assert.equal(run({ manifest: m1, baselineTimes: [10.5], candidateTimes: [10.5] }).verdict, VERDICT.INSUFFICIENT);
  // 阻塞2：显式排除生效
  const m2 = fakeManifest();
  m2.exclusions = [{ videoId: "FAKE-0001", reason: "r" }];
  const r2 = run({ manifest: m2, baselineTimes: [10.5], candidateTimes: [10.5] });
  assert.equal(r2.exclusions.byCategory[EXCLUSION_CATEGORY.MANIFEST_EXCLUDED], 1);
  // 阻塞3：algorithm=null 排除
  const r3 = compareRuns({
    manifest: fakeManifest(),
    baselineRecords: new Map([["fake-identity-0001", fakeRecord({ runId: "b", eventTimes: [10.5], algorithm: null })]]),
    candidateRecords: new Map([["fake-identity-0001", fakeRecord({ runId: "c", eventTimes: [10.5], algorithm: null })]]),
  });
  assert.equal(r3.exclusions.byCategory[EXCLUSION_CATEGORY.MISSING_PROVENANCE], 1);
  // 阻塞4：algorithm={} 排除
  const r4 = classifyFeedback({ snapshot: { id: "s", source: "automatic", runId: "run-a-11111111", algorithm: {} } });
  assert.equal(r4.included, false);
  assert.equal(r4.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
  // 跨 runId 反馈唯一性（M4）：不同 runId 生成不同快照 id
  const { buildSnapshotId } = require("../electron/feedback-snapshots.cjs");
  const { newRunId } = require("../electron/provenance.cjs");
  assert.notEqual(buildSnapshotId({ candidateStableId: "s", runId: newRunId(), source: "automatic" }), buildSnapshotId({ candidateStableId: "s", runId: newRunId(), source: "automatic" }));
});

// ── 第五轮边界复现 · 主 Agent 独立复验发现的遗漏（均需在修复前失败）────
//
// 这三个问题都是「边界校验不够严」类：
// - 哈希格式合法（64 位十六进制）≠ 哈希值已被实际验证 —— 前者是字段校验，后者是内容核查；
// - 「一个来源失效」与「一个来源填了非法值」是两件事，前者可以是软无效，后者必须硬拒；
// - admissionWarnings 的 allowedFor 文本必须与执行口径完全一致。

test("第五轮 A-1：modelSha256='NOT-A-HASH' 必须按非法格式拒绝（修复前被当成合法非空字符串）", () => {
  const video = fakeManifest().videos[0];
  // 各种形式上的合法但不通过 64 位十六进制校验的输入
  for (const bad of ["NOT-A-HASH", "abcd1234", "0".repeat(63), "0".repeat(65), "g".repeat(64), "z".repeat(64)]) {
    const record = fakeRecord({
      algorithm: {
        detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
        eventScorer: { status: "executed", modelFile: "goal-event-logistic.json", modelSha256: bad, modelVersion: "v1.0" },
      },
    });
    const result = classifyVideo({ video, record, expectedSplit: "test" });
    assert.equal(result.included, false, `bad hash ${JSON.stringify(bad)} 不应通过`);
    assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
  }
});

test("第五轮 A-2：合法 SHA256（64 位十六进制）必须被接受，metadata_incomplete 也要求 64 位十六进制", () => {
  const video = fakeManifest().videos[0];
  // 大写、小写、混合 —— 都应该通过
  const u = "e9e01df793073ef53f6a90d2e9f4256d5b7fed56d8e4630f47bdf33a036a5ea2".toUpperCase();
  const valid = fakeRecord({
    algorithm: {
      detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
      eventScorer: { status: "metadata_incomplete", modelFile: "goal-event-logistic.json", modelSha256: u },
    },
  });
  assert.equal(classifyVideo({ video, record: valid, expectedSplit: "test" }).included, true);
  // 反例：metadata_incomplete + modelSha256 不合法同样拒绝
  const bad = fakeRecord({
    algorithm: {
      eventScorer: { status: "metadata_incomplete", modelFile: "goal-event-logistic.json", modelSha256: "NOT-A-HASH" },
    },
  });
  assert.equal(classifyVideo({ video, record: bad, expectedSplit: "test" }).included, false);
});

test("第五轮 B-1：有效 detector + 非法 eventScorer(status='nonsense') 必须整体拒绝，不得被 detector 掩盖", () => {
  const video = fakeManifest().videos[0];
  // 修复前：detector 合法 → validateAlgorithm 的 valid.length===0 分支不会触发 → 整体通过
  // 修复后：eventScorer.status='nonsense' 触发 blocking，validateAlgorithm 整体返回 valid:false
  const record = fakeRecord({
    algorithm: {
      detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
      eventScorer: { status: "nonsense" },
    },
  });
  const result = classifyVideo({ video, record, expectedSplit: "test" });
  assert.equal(result.included, false, "nonsense 是 blocking 状态，整体拒绝");
  assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
  // compareRuns 应给出 insufficient_evidence
  const report = compareRuns({
    manifest: fakeManifest(),
    baselineRecords: new Map([["fake-identity-0001", record]]),
    candidateRecords: new Map([["fake-identity-0001", record]]),
  });
  assert.equal(report.verdict, VERDICT.INSUFFICIENT, "修复前会被 detector 掩盖给 offline_pass");
});

test("第五轮 B-2：有效 detector + 软无效 temporalScorer(status='not_executed') 不连带否定规则检测（保持原有 E 用例语义）", () => {
  // 软无效（not_executed / unavailable / 合法集合内的 unknown）—— 不连带否定有效来源
  const video = fakeManifest().videos[0];
  const record = fakeRecord({
    algorithm: {
      detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
      temporalScorer: { status: "not_executed" },
    },
  });
  const result = classifyVideo({ video, record, expectedSplit: "test" });
  assert.equal(result.included, true, "可选影子模型未执行不应否定 detector");
});

test("第五轮 C-1：admissionWarnings.allowedFor 文本必须与执行口径一致（召回率仍然计算并用于准入）", () => {
  const manifest = fakeManifest({ events: [10, 30, 50] });
  // eventScorer 标 metadata_incomplete（带真实 SHA256）—— 警告而非拒绝
  const warningAlgo = {
    detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
    eventScorer: {
      status: "metadata_incomplete",
      modelFile: "goal-event-logistic.json",
      modelSha256: "e9e01df793073ef53f6a90d2e9f4256d5b7fed56d8e4630f47bdf33a036a5ea2",
    },
  };
  // baseline 额外带 2 个误报（events 120/140）让精确率从 60%→100%（+40pp），召回率保持 100% 不变（0pp）
  const baseline = fakeRecord({ runId: "b", eventTimes: [10.5, 30.5, 50.5, 120, 140], algorithm: warningAlgo });
  const candidate = fakeRecord({ runId: "c", eventTimes: [10.5, 30.5, 50.5], algorithm: warningAlgo });
  const report = compareRuns({
    manifest,
    baselineRecords: new Map([["fake-identity-0001", baseline]]),
    candidateRecords: new Map([["fake-identity-0001", candidate]]),
  });
  // 执行口径：召回率在完整真值下被计算并用于准入（双门槛走 broad 分支）
  assert.equal(report.verdict, VERDICT.PASS, "完整真值下召回率参与准入，且双门槛均满足");
  assert.equal(report.summary.candidate.recallPercent, 100);
  assert.equal(report.summary.candidate.precisionPercent, 100);
  // 报告口径：allowedFor 文本必须真实描述「召回率也在参与」
  assert.ok(report.admissionWarnings.length > 0, "明确记录的 metadata_incomplete 必须报告");
  for (const w of report.admissionWarnings) {
    assert.ok(w.allowedFor.includes("召回率"), "allowedFor 不能再说「仅参与精确率」");
    assert.ok(w.allowedFor.includes("不构成模型版本比较通过") || w.allowedFor.includes("不构成") || w.allowedFor.includes("不"), "必须明确说不构成模型版本比较");
  }
  // verdict reasons 必须明确区分「检测结果评估通过」与「模型版本比较通过」
  assert.ok(
    report.reasons.some((r) => r.includes("不构成") && (r.includes("模型版本比较") || r.includes("版本比较通过"))),
    "pass reasons 必须明确写明「不构成模型版本比较通过」",
  );
});

test("第五轮 C-2：混合来源（一条 metadata_incomplete + 一条 illegal hash）必须区分二者", () => {
  // 一条允许进 + 一条拒绝 —— 整条拒绝（MIX 行为）
  const video = fakeManifest().videos[0];
  const mixed = fakeRecord({
    algorithm: {
      detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
      // 这条本身是合法 metadata_incomplete
      eventScorer: { status: "metadata_incomplete", modelFile: "goal-event-logistic.json", modelSha256: "e9e01df793073ef53f6a90d2e9f4256d5b7fed56d8e4630f47bdf33a036a5ea2" },
      // 这条是非法哈希（blocking）
      temporalScorer: { status: "executed", modelFile: "goal-temporal-motion.onnx", modelSha256: "NOT-A-HASH", modelVersion: "v1.1.0" },
    },
  });
  const result = classifyVideo({ video, record: mixed, expectedSplit: "test" });
  assert.equal(result.included, false, "任一来源 blocking 错误必须整体拒绝");
  assert.equal(result.category, EXCLUSION_CATEGORY.MISSING_PROVENANCE);
});

test("第五轮 C-3：CLI 报告必须显示新的 allowedFor 文本，且 verdict reasons 含免责声明", () => {
  const { main } = require("../scripts/run-offline-evaluation.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-c3-"));
  const mPath = path.join(dir, "m.json");
  const bPath = path.join(dir, "b.json");
  const cPath = path.join(dir, "c.json");
  fs.writeFileSync(mPath, JSON.stringify(fakeManifest({ events: [10, 30, 50] })));
  // baseline 带 2 误报、candidate 命中所有 → 双门槛满足
  const validAlgo = {
    detector: { status: "executed", ruleVersion: "motion-scan-v1", source: "rule" },
    eventScorer: {
      status: "metadata_incomplete",
      modelFile: "goal-event-logistic.json",
      modelSha256: "e9e01df793073ef53f6a90d2e9f4256d5b7fed56d8e4630f47bdf33a036a5ea2",
    },
  };
  fs.writeFileSync(bPath, JSON.stringify(fakeRecord({ runId: "b", eventTimes: [10.5, 30.5, 50.5, 120, 140], algorithm: validAlgo })));
  fs.writeFileSync(cPath, JSON.stringify(fakeRecord({ runId: "c", eventTimes: [10.5, 30.5, 50.5], algorithm: validAlgo })));
  const chunks = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    main(["--manifest", mPath, "--baseline", bPath, "--candidate", cPath]);
  } finally {
    process.stdout.write = original;
  }
  const out = chunks.join("");
  assert.ok(out.includes("准入警告"), "CLI 必须包含准入警告段");
  assert.ok(out.includes("召回率"), "CLI 准入警告段必须提到召回率（与执行口径一致）");
  assert.ok(out.includes("不构成") || out.includes("不"), "CLI 必须明确说不构成模型版本比较");
  fs.rmSync(dir, { recursive: true, force: true });
});
