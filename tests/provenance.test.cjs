const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  PROVENANCE_SCHEMA_VERSION,
  MOTION_RULE_VERSION,
  PROVENANCE_STATUS,
  newRunId,
  resolveRunId,
  isRunId,
  configSummary,
  fileSha256,
  __resetFileHashCache,
  detectorProvenance,
  eventScorerProvenance,
  temporalScorerProvenance,
  describeAlgorithm,
  candidatesForDetectionRecord,
  buildDetectionRecord,
  attributeMissedGoal,
  resolveFeedbackProvenance,
} = require("../electron/provenance.cjs");
const {
  writeDetectionRecord,
  readDetectionRecords,
  readDetectionRecord,
  latestDetectionRecord,
  countTempArtifacts,
} = require("../electron/detection-records.cjs");
const {
  FEEDBACK_SCHEMA_VERSION,
  buildSnapshotId,
  buildFeedbackSnapshot,
  writeFeedbackSnapshot,
  readFeedbackSnapshots,
  deleteFeedbackSnapshot,
} = require("../electron/feedback-snapshots.cjs");

function tmpUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-provenance-"));
}

function sampleAlgorithm(overrides = {}) {
  return describeAlgorithm({
    performanceMode: "均衡",
    sampleFps: 8,
    scanCrop: { x: 1, y: 2, width: 3, height: 4, source: "full-video-hoop-roi" },
    trackingOptions: { minimumGapSeconds: 0.5 },
    ...overrides,
  });
}

function sampleRecord(runId, overrides = {}) {
  return buildDetectionRecord({
    runId,
    projectId: "proj-1",
    videoIdentity: "fp-v2-abc",
    source: "automatic",
    algorithm: sampleAlgorithm(),
    config: { performanceMode: "均衡", sampleFps: 8 },
    candidates: [{ eventTime: 12.5, trackId: 3, confidence: 0.71, candidateStableId: "fp-v2-abc.automatic.12500.3" }],
    summary: { sampledFrames: 100, evidenceFrames: 20, ballDetections: 5, trackCount: 2, stableTrackCount: 1, scanDurationSeconds: 60 },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// 1. 检测批次身份 runId
// ---------------------------------------------------------------------------

test("newRunId 产出合法且互不相同的批次标识", () => {
  const a = newRunId();
  const b = newRunId();
  assert.ok(isRunId(a));
  assert.ok(isRunId(b));
  assert.notEqual(a, b);
});

test("resolveRunId：带合法 runId 时沿用（恢复/重试不漂移），否则新建", () => {
  const original = newRunId();
  assert.equal(resolveRunId(original), original, "任务恢复与失败重试必须沿用同一批次");
  // 真正重新识别时 payload 不带 runId，必须生成新批次
  const fresh = resolveRunId(null);
  assert.ok(isRunId(fresh));
  assert.notEqual(fresh, original);
  assert.notEqual(resolveRunId(undefined), resolveRunId(undefined), "两次新建不应撞车");
});

test("resolveRunId 拒绝伪造或被污染的 runId，退回新建而不是照抄", () => {
  for (const dirty of ["", "run-abc", "../../etc/passwd", "run-1-2", 42, {}, "RUN-x-abcdef12"]) {
    const resolved = resolveRunId(dirty);
    assert.ok(isRunId(resolved), `非法输入 ${String(dirty)} 应退回新建`);
    assert.notEqual(resolved, dirty);
  }
});

test("失败重试语义被固定为「延续同一批次」：payload 继承即沿用", () => {
  // tasks.cjs 的 beginRetry 用 previous.payload 重建任务，runId 随 payload 一起继承。
  const first = newRunId();
  const payload = { projectId: "p", detectionRunId: first };
  const retried = { ...payload };
  // retryCount 递增但 runId 不动 —— 重试是同一意图、同一配置的重算
  assert.equal(resolveRunId(retried.detectionRunId), first);
});

test("重新识别产生新 runId，两条检测记录并存互不覆盖", () => {
  const userData = tmpUserData();
  const first = sampleRecord(newRunId());
  const second = sampleRecord(newRunId());
  assert.equal(writeDetectionRecord(userData, "proj-1", first).ok, true);
  assert.equal(writeDetectionRecord(userData, "proj-1", second).ok, true);
  const records = readDetectionRecords(userData, "proj-1");
  assert.equal(records.length, 2, "重新识别替换当前结果，但旧批次记录必须保留");
  assert.ok(records.some((item) => item.runId === first.runId));
  assert.ok(records.some((item) => item.runId === second.runId));
  fs.rmSync(userData, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 2. 实际模型与算法归属
// ---------------------------------------------------------------------------

test("规则检测器没有模型权重：modelVersion/modelSha256 一律为 null，只记规则版本", () => {
  const detector = detectorProvenance({ performanceMode: "均衡", sampleFps: 8 });
  assert.equal(detector.source, "rule");
  assert.equal(detector.ruleVersion, MOTION_RULE_VERSION);
  assert.equal(detector.modelVersion, null, "规则检测器不得伪造模型版本");
  assert.equal(detector.modelFile, null);
  assert.equal(detector.modelSha256, null);
  assert.equal(detector.status, PROVENANCE_STATUS.EXECUTED);
});

test("事件评分元数据缺 modelVersion 时标记 metadata_incomplete，不拿 trainedAt 或文件名冒充", () => {
  const scorer = eventScorerProvenance({ executed: true });
  assert.equal(scorer.kind, "event-scorer");
  // 当前 goal-event-logistic.json 确实没有 modelVersion 字段：必须如实标记
  if (scorer.modelVersion === null) {
    assert.equal(scorer.status, PROVENANCE_STATUS.METADATA_INCOMPLETE);
  } else {
    assert.equal(scorer.status, PROVENANCE_STATUS.EXECUTED);
  }
  assert.ok(scorer.modelFile.endsWith(".json"));
});

test("视觉时序评分记录真实模型版本、featureVersion 与 shadow 状态", () => {
  const scorer = temporalScorerProvenance({ executed: true });
  assert.equal(scorer.kind, "temporal-scorer");
  assert.equal(scorer.status, PROVENANCE_STATUS.EXECUTED);
  assert.equal(scorer.modelVersion, "1.1.0");
  assert.equal(scorer.featureVersion, "motion-grid-v1");
  assert.equal(scorer.shadow, true, "时序模型当前是影子模式，必须如实记录");
  assert.ok(/^[0-9a-f]{64}$/.test(scorer.modelSha256), "应产出完整的模型文件 SHA256");
});

test("评分未执行时明确 not_executed，不继承上一次的模型版本", () => {
  const notRun = temporalScorerProvenance({ executed: false });
  assert.equal(notRun.status, PROVENANCE_STATUS.NOT_EXECUTED);
  assert.equal(notRun.modelVersion, null);
  assert.equal(notRun.modelSha256, null);
  const eventNotRun = eventScorerProvenance({ executed: false });
  assert.equal(eventNotRun.status, PROVENANCE_STATUS.NOT_EXECUTED);
});

test("模型文件缺失时标 unavailable 而不是崩，也不填猜测值", () => {
  assert.equal(fileSha256(path.join(os.tmpdir(), "basketcut-definitely-missing-file")), null);
  assert.equal(fileSha256(""), null);
  assert.equal(fileSha256(null), null);
});

test("fileSha256 能辨认文件内容变化，且缓存不会返回陈旧结果", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-hash-")), "model.bin");
  fs.writeFileSync(file, "version-a");
  const first = fileSha256(file);
  assert.ok(/^[0-9a-f]{64}$/.test(first));
  assert.equal(fileSha256(file), first, "同一内容重复读取结果一致（命中缓存）");
  // 内容变化后必须拿到新哈希：缓存 key 含 size + mtimeMs，不会把旧值当新值返回
  fs.writeFileSync(file, "version-b-content-longer");
  const second = fileSha256(file);
  assert.notEqual(second, first, "模型文件变化必须产生可辨认的来源差异");
  __resetFileHashCache();
  assert.equal(fileSha256(file), second, "清缓存后重算应得到相同结果");
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test("配置变化产生不同的配置摘要，配置相同则摘要稳定", () => {
  const a = configSummary({ performanceMode: "均衡", sampleFps: 8, hoopRegion: { x: 0.1 } });
  const b = configSummary({ performanceMode: "均衡", sampleFps: 8, hoopRegion: { x: 0.1 } });
  const c = configSummary({ performanceMode: "高性能", sampleFps: 8, hoopRegion: { x: 0.1 } });
  assert.equal(a, b, "相同配置摘要必须稳定");
  assert.notEqual(a, c, "性能模式变化必须能被辨认");
  // 键顺序不影响摘要
  assert.equal(configSummary({ sampleFps: 8, performanceMode: "均衡" }), configSummary({ performanceMode: "均衡", sampleFps: 8 }));
  // 嵌套规则参数与裁剪区域也必须真实参与摘要；旧实现只排序顶层键，会把嵌套对象序列化成 {}。
  assert.notEqual(
    configSummary({ trackingOptions: { maximumFrameGap: 2 }, scanCrop: { x: 1 } }),
    configSummary({ trackingOptions: { maximumFrameGap: 9 }, scanCrop: { x: 7 } }),
  );
  assert.equal(
    configSummary({ trackingOptions: { maximumFrameGap: 2, distance: 0.1 } }),
    configSummary({ trackingOptions: { distance: 0.1, maximumFrameGap: 2 } }),
    "嵌套键顺序不应造成伪配置差异",
  );
});

test("describeAlgorithm 一次给出三个来源，且各自独立", () => {
  const algorithm = sampleAlgorithm();
  assert.equal(algorithm.detector.kind, "motion-tracking");
  assert.equal(algorithm.eventScorer.kind, "event-scorer");
  assert.equal(algorithm.temporalScorer.kind, "temporal-scorer");
  // 关掉视觉复核只影响时序那一路，检测器与事件评分不受影响
  const withoutTemporal = sampleAlgorithm({ temporalScorerExecuted: false });
  assert.equal(withoutTemporal.temporalScorer.status, PROVENANCE_STATUS.NOT_EXECUTED);
  assert.equal(withoutTemporal.detector.status, PROVENANCE_STATUS.EXECUTED);
});

// ---------------------------------------------------------------------------
// 3. 不可变检测记录
// ---------------------------------------------------------------------------

test("buildDetectionRecord 只保留候选级精简证据，不复制整段逐帧", () => {
  const record = sampleRecord(newRunId(), {
    candidates: [{ eventTime: 1, trackId: 1 }, { eventTime: 2, trackId: 2 }, { bogus: true }],
  });
  assert.equal(record.schemaVersion, PROVENANCE_SCHEMA_VERSION);
  assert.equal(record.status, "complete");
  // 传入 3 个，其中 { bogus: true } 没有 eventTime，应被丢弃
  assert.equal(record.candidateCount, 2, "没有 eventTime 的非法候选应被丢弃");
  assert.ok(!("frames" in record), "检测记录不得携带逐帧数组");
  // 每个候选只留追溯必需字段
  const keys = Object.keys(record.candidates[0]).sort();
  assert.deepEqual(keys, ["candidateStableId", "confidence", "eventScore", "eventTime", "goalInterval", "trackId", "visualVerifier"]);
});

test("项目规范化后生成的稳定候选 ID 会回填进真实检测记录", () => {
  const raw = [{ eventTime: 7.625, trackId: 15, confidence: 0.63, verifier: { score: 0.58 } }];
  // 真实 ProjectClip 不保存 trackId；仍应按毫秒 eventTime 找回原始候选证据。
  const normalized = [{ eventTime: 7.625, candidateStableId: "video-v2.automatic.7625.15", eventConfidence: 0.58 }];
  const candidates = candidatesForDetectionRecord(raw, normalized);
  const record = buildDetectionRecord({ runId: newRunId(), videoIdentity: "video-v2", candidates });
  assert.equal(record.candidateCount, 1);
  assert.equal(record.candidates[0].candidateStableId, "video-v2.automatic.7625.15");
  assert.equal(record.candidates[0].eventTime, 7.625);
  assert.equal(record.candidates[0].trackId, 15);
  assert.equal(record.candidates[0].eventScore, 0.58, "真实候选的事件评分位于 verifier.score，不得在记录中丢成 null");
});

test("检测记录 id 由 runId 派生，非法 runId 也会被兜底成合法记录", () => {
  const record = buildDetectionRecord({ runId: "not-a-run-id" });
  assert.ok(isRunId(record.runId));
  assert.equal(record.recordId, `dr-${record.runId}`);
});

test("同一 runId 重复写入被拒绝，旧批次记录不被覆盖", () => {
  const userData = tmpUserData();
  const record = sampleRecord(newRunId());
  assert.equal(writeDetectionRecord(userData, "proj-1", record).ok, true);
  const again = writeDetectionRecord(userData, "proj-1", { ...record, candidateCount: 999 });
  assert.equal(again.ok, false);
  assert.equal(again.reason, "exists");
  const stored = readDetectionRecord(userData, "proj-1", record.runId);
  assert.equal(stored.candidateCount, 1, "已存在的记录内容必须原样保留");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("只允许写入 complete 状态的记录，半成品一律拒绝", () => {
  const userData = tmpUserData();
  const record = sampleRecord(newRunId());
  assert.throws(() => writeDetectionRecord(userData, "proj-1", { ...record, status: "partial" }), /complete/);
  assert.throws(() => writeDetectionRecord(userData, "proj-1", { ...record, status: "running" }), /complete/);
  assert.throws(() => writeDetectionRecord(userData, "proj-1", null), /检测记录为空/);
  assert.throws(() => writeDetectionRecord(userData, "proj-1", { ...record, recordId: "hack" }), /记录标识/);
  assert.equal(readDetectionRecords(userData, "proj-1").length, 0, "被拒绝的写入不得留下任何记录");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("非法 projectId / runId 被路径白名单挡下，不越界写盘", () => {
  const userData = tmpUserData();
  const record = sampleRecord(newRunId());
  for (const bad of ["../escape", "a/b", "..", "", ".hidden", "x".repeat(200), null]) {
    assert.throws(() => writeDetectionRecord(userData, bad, record), /无效的/, `projectId=${String(bad)} 应被拒绝`);
  }
  // recordId 第一道：不以 dr- 开头直接拒
  assert.throws(() => writeDetectionRecord(userData, "proj-1", { ...record, recordId: "../evil" }), /记录标识/);
  // recordId 第二道：即使以 dr- 开头，含 ".." 也必须被路径白名单挡下（不能绕过第一道）
  assert.throws(() => writeDetectionRecord(userData, "proj-1", { ...record, recordId: "dr-../evil" }), /无效的/);
  // 越界写入不应在 userData 之外产生文件
  assert.equal(fs.existsSync(path.join(os.tmpdir(), "escape.json")), false);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("写入中断留下的临时残片不会被当成有效记录", () => {
  const userData = tmpUserData();
  const record = sampleRecord(newRunId());
  writeDetectionRecord(userData, "proj-1", record);
  // 模拟崩溃/中断：手工放一个 .tmp- 残片
  const directory = path.join(userData, "detection-runs", "proj-1");
  fs.writeFileSync(path.join(directory, ".tmp-999-deadbeef.json"), JSON.stringify({ ...record, runId: newRunId() }));
  const records = readDetectionRecords(userData, "proj-1");
  assert.equal(records.length, 1, "临时残片不得被读成完整记录");
  assert.equal(records[0].runId, record.runId);
  assert.equal(countTempArtifacts(userData, "proj-1"), 1, "残片应可被统计出来以便清理");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("latestDetectionRecord 取时间上最后一条完整记录", () => {
  const userData = tmpUserData();
  const older = sampleRecord(newRunId(), { createdAt: "2026-09-01T00:00:00.000Z" });
  const newer = sampleRecord(newRunId(), { createdAt: "2026-09-08T00:00:00.000Z" });
  writeDetectionRecord(userData, "proj-1", newer);
  writeDetectionRecord(userData, "proj-1", older);
  assert.equal(latestDetectionRecord(userData, "proj-1").runId, newer.runId);
  assert.equal(latestDetectionRecord(userData, "missing-project"), null);
  fs.rmSync(userData, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 4. 反馈关联
// ---------------------------------------------------------------------------

test("反馈快照携带 runId、检测记录 id 与冻结的算法归属", () => {
  const runId = newRunId();
  const algorithm = sampleAlgorithm();
  const snapshot = buildFeedbackSnapshot({
    candidateStableId: "fp.automatic.1000.1",
    runId,
    detectionRecordId: `dr-${runId}`,
    algorithm,
    source: "automatic",
    eventTime: 1,
    status: "confirmed_goal",
    projectId: "proj-1",
  });
  assert.equal(snapshot.schemaVersion, FEEDBACK_SCHEMA_VERSION);
  assert.equal(snapshot.runId, runId);
  assert.equal(snapshot.detectionRecordId, `dr-${runId}`);
  assert.equal(snapshot.algorithm.temporalScorer.modelVersion, algorithm.temporalScorer.modelVersion);
  assert.equal(snapshot.algorithm.detector.ruleVersion, MOTION_RULE_VERSION);
  // 只留短哈希，避免每条快照背一份 64 位哈希
  assert.equal(snapshot.algorithm.temporalScorer.modelSha256Short.length, 16);
});

test("非法 runId 不会进快照；缺失归属时留空而不是补一个假的", () => {
  const snapshot = buildFeedbackSnapshot({
    candidateStableId: "fp.automatic.1000.1",
    runId: "../evil",
    detectionRecordId: "nope",
    source: "automatic",
    eventTime: 1,
    status: "confirmed_goal",
  });
  assert.equal(snapshot.runId, undefined);
  assert.equal(snapshot.detectionRecordId, undefined);
  assert.equal(snapshot.algorithm, null);
  assert.equal(snapshot.attribution, null);
});

test("历史反馈不会被关联到新批次：重新识别后旧快照内容不变", () => {
  const userData = tmpUserData();
  const firstRun = newRunId();
  const stableId = "fp.automatic.5000.1";
  // 第一次检测后提交反馈
  const first = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId: firstRun, source: "automatic", eventTime: 5,
    status: "confirmed_goal", algorithm: sampleAlgorithm(), projectId: "proj-1",
  });
  assert.equal(first.runId, firstRun);
  // 重新识别：新批次落新记录
  const secondRun = newRunId();
  writeDetectionRecord(userData, "proj-1", sampleRecord(secondRun));
  // 旧快照读出来仍然是旧批次，没有被悄悄改写
  const stored = readFeedbackSnapshots(userData, "proj-1");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].runId, firstRun);
  assert.notEqual(stored[0].runId, secondRun);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("同一 runId 内重复提交仍被拒（不同结论也不允许留两份矛盾快照）", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  const stableId = "fp.automatic.7000.9";
  writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId, source: "automatic", eventTime: 7, status: "false_positive", projectId: "proj-1",
  });
  // 同一批次内改判：唯一键相同 → 拒绝，避免同一批次留下互相矛盾的两份快照
  assert.throws(() => writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId, source: "automatic", eventTime: 7, status: "confirmed_goal", projectId: "proj-1",
  }), /已存在/);
  assert.equal(readFeedbackSnapshots(userData, "proj-1").length, 1);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("M5：跨 runId 同候选允许分别提交，各自独立成快照", () => {
  const userData = tmpUserData();
  const stableId = "fp.automatic.7000.9";
  const runA = newRunId();
  const runB = newRunId();
  const first = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId: runA, source: "automatic", eventTime: 7, status: "false_positive", projectId: "proj-1",
  });
  // 重新识别（新批次）后对同一候选再提一次：用户看到的是那一次检测的证据，应当允许独立成快照
  const second = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId: runB, source: "automatic", eventTime: 7, status: "confirmed_goal", projectId: "proj-1",
  });
  assert.notEqual(first.id, second.id, "跨批次必须产生不同的快照 id");
  assert.equal(first.runId, runA);
  assert.equal(second.runId, runB, "新快照必须归属新批次，不能被旧批次吞掉");
  const stored = readFeedbackSnapshots(userData, "proj-1");
  assert.equal(stored.length, 2);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("M5：旧无 runId 快照的 id 与 M4 之前完全一致（不静默迁移）", () => {
  const userData = tmpUserData();
  const stableId = "fp.automatic.7000.9";
  // 旧格式：id 只由稳定标识派生，sha1 前 12 位
  const legacy = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, source: "automatic", eventTime: 7, status: "confirmed_goal", projectId: "proj-1",
  });
  assert.equal(legacy.runId, undefined, "旧快照不得被补写 runId");
  assert.equal(
    legacy.id,
    buildSnapshotId({ candidateStableId: stableId }),
    "无 runId 时必须走旧算法，否则历史快照会读不到（表现为已提交状态凭空消失）",
  );
  // 旧快照存在时，同候选新批次提交仍能成功（两者不共享唯一键）
  const fresh = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId: newRunId(), source: "automatic", eventTime: 7, status: "false_positive", projectId: "proj-1",
  });
  assert.notEqual(legacy.id, fresh.id);
  assert.equal(readFeedbackSnapshots(userData, "proj-1").length, 2);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("M5：manual 漏检未关联批次时不按批次拆分（避免同一漏检裂成多份）", () => {
  const userData = tmpUserData();
  const identity = "manual-identity-1";
  const unlinkedA = buildSnapshotId({ candidateStableId: identity, runId: newRunId(), source: "manual", attributionLinked: false });
  const unlinkedB = buildSnapshotId({ candidateStableId: identity, runId: newRunId(), source: "manual", attributionLinked: false });
  assert.equal(unlinkedA, unlinkedB, "未关联批次的手动漏检必须收敛到同一身份");
  // 已关联批次时才按 runId 拆分
  const linkedA = buildSnapshotId({ candidateStableId: identity, runId: newRunId(), source: "manual", attributionLinked: true });
  const linkedB = buildSnapshotId({ candidateStableId: identity, runId: newRunId(), source: "manual", attributionLinked: true });
  assert.notEqual(linkedA, linkedB);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("M5：撤销精确限定到目标 runId，不误删其它批次快照", () => {
  const userData = tmpUserData();
  const stableId = "fp.automatic.8000.3";
  const runA = newRunId();
  const runB = newRunId();
  const snapshotA = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId: runA, source: "automatic", eventTime: 8, status: "false_positive", projectId: "proj-1",
  });
  writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: stableId, runId: runB, source: "automatic", eventTime: 8, status: "confirmed_goal", projectId: "proj-1",
  });
  assert.equal(deleteFeedbackSnapshot(userData, "proj-1", snapshotA.id), true);
  const remaining = readFeedbackSnapshots(userData, "proj-1");
  assert.equal(remaining.length, 1, "只能删掉指定批次的那一份");
  assert.equal(remaining[0].runId, runB, "另一批次的快照必须原样保留");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("撤销（删除）后可以重新提交，新快照带上提交时的批次", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  writeDetectionRecord(userData, "proj-1", sampleRecord(runId));
  const first = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: "stable-1", source: "automatic", eventTime: 1, status: "confirmed_goal", runId, projectId: "proj-1",
  });
  // 改主意的唯一路径是先删再提交（D-6）：删除后同一候选应能重新提交
  assert.equal(deleteFeedbackSnapshot(userData, "proj-1", first.id), true);
  const again = writeFeedbackSnapshot(userData, "proj-1", {
    candidateStableId: "stable-1", source: "automatic", eventTime: 1, status: "false_positive", reason: "wrong_track", runId, projectId: "proj-1",
  });
  assert.equal(again.status, "false_positive");
  assert.equal(again.reason, "wrong_track");
  assert.equal(again.runId, runId);
  assert.equal(readFeedbackSnapshots(userData, "proj-1").length, 1, "撤销后重提不应留下两条");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("手动片段调整范围后仍对应同一快照 id（身份不受 start/duration 影响）", () => {
  const identity = "manual-stable-identity-xyz";
  const before = buildSnapshotId({ candidateStableId: identity });
  // 模拟调整 start/duration：身份字段不变，范围字段完全不参与
  const after = buildSnapshotId({ candidateStableId: identity });
  assert.equal(before, after);
  const snapshot = buildFeedbackSnapshot({ candidateStableId: identity, source: "manual", status: "confirmed_goal", missedGoal: true, projectId: "p" });
  assert.equal(snapshot.id, before);
  assert.equal(snapshot.candidateStableId, identity);
});

// ---------------------------------------------------------------------------
// 5. 手动漏检归因
// ---------------------------------------------------------------------------

test("视频身份不一致时手动漏检不关联批次，且不伪造任何检测来源", () => {
  const record = sampleRecord(newRunId());
  const result = attributeMissedGoal({ clipStart: 1, clipEnd: 3, videoIdentity: "another-video", record });
  assert.equal(result.linked, false);
  assert.equal(result.reason, "video_identity_mismatch");
  assert.equal(result.attributedEventTime, null, "绝不伪造事件时间");
});

test("没有检测记录时手动漏检保留反馈但明确未关联", () => {
  const result = attributeMissedGoal({ clipStart: 1, clipEnd: 3, videoIdentity: "fp-v2-abc", record: null });
  assert.equal(result.linked, false);
  assert.equal(result.reason, "no_detection_record");
  assert.equal(result.runId, null);
});

test("视频与范围都对应时才建立关联，且不回填事件时间", () => {
  const record = sampleRecord(newRunId());
  const result = attributeMissedGoal({ clipStart: 1, clipEnd: 3, videoIdentity: "fp-v2-abc", record });
  assert.equal(result.linked, true);
  assert.equal(result.runId, record.runId);
  assert.equal(result.reason, "within_scan_scope");
  assert.equal(result.attributedEventTime, null, "关联≠那批检测在此给出过预测，不能回填 eventTime");
});

test("片段区间非法时拒绝关联", () => {
  const record = sampleRecord(newRunId());
  for (const range of [{ clipStart: 3, clipEnd: 1 }, { clipStart: NaN, clipEnd: 5 }, { clipStart: 1, clipEnd: 1 }]) {
    const result = attributeMissedGoal({ ...range, videoIdentity: "fp-v2-abc", record });
    assert.equal(result.linked, false);
    assert.equal(result.reason, "invalid_clip_range");
  }
});

test("无法判定扫描范围时宁可不关联，也不猜", () => {
  const record = sampleRecord(newRunId(), { summary: { sampledFrames: null, evidenceFrames: null, ballDetections: null, trackCount: null, stableTrackCount: null } });
  const result = attributeMissedGoal({ clipStart: 1, clipEnd: 3, videoIdentity: "fp-v2-abc", record });
  assert.equal(result.linked, false);
  assert.equal(result.reason, "scan_scope_unknown");
});

test("片段落在扫描范围之外时不强行归因（范围判定必须真实生效）", () => {
  const record = sampleRecord(newRunId()); // scanDurationSeconds: 60
  // 片段完全在 60 秒扫描范围之外
  const beyond = attributeMissedGoal({ clipStart: 99999, clipEnd: 100002, videoIdentity: "fp-v2-abc", record });
  assert.equal(beyond.linked, false);
  assert.equal(beyond.reason, "out_of_scan_scope");
  // 边界内仍可关联（留 1 秒余量）
  const nearEdge = attributeMissedGoal({ clipStart: 59, clipEnd: 60.5, videoIdentity: "fp-v2-abc", record });
  assert.equal(nearEdge.linked, true);
  assert.equal(nearEdge.reason, "within_scan_scope");
  // 负起点也拒绝
  const negative = attributeMissedGoal({ clipStart: -1, clipEnd: 3, videoIdentity: "fp-v2-abc", record });
  assert.equal(negative.linked, false);
  assert.equal(negative.reason, "out_of_scan_scope");
});

test("检测记录 summary 保留真实时长 scanDurationSeconds，供范围判定使用", () => {
  const record = sampleRecord(newRunId());
  assert.equal(record.summary.scanDurationSeconds, 60);
  // 旧格式 summary（无 scanDurationSeconds）读回来为 null，而不是把帧数误当时长
  const legacy = buildDetectionRecord({ runId: newRunId(), summary: { sampledFrames: 100 } });
  assert.equal(legacy.summary.scanDurationSeconds, null);
});

test("手动漏检带 clip.start 提交时，快照不得出现伪造的 eventTime（真实前端传参路径）", () => {
  // 复现真实前端：submitDebugFeedback 对 manual 现在不传 eventTime，
  // 但历史上会传 clip.start，这里确认即便带了 clip.start，manual 语义下也不落 eventTime。
  const snapshot = buildFeedbackSnapshot({
    candidateStableId: "manual-stable-xyz", source: "manual", status: "confirmed_goal", missedGoal: true,
    eventTime: 42.5, // 若前端误传 clip.start，也应被 manual 语义剔除，不留伪造事件时间
    clipRange: { start: 42.5, end: 44.5 },
    projectId: "p",
  });
  assert.equal(snapshot.missedGoal, true);
  assert.equal(snapshot.eventTime, undefined, "手动漏检不得伪造 eventTime（位置由 clipRange 表达）");
  assert.deepEqual(snapshot.clipRange, { start: 42.5, end: 44.5 }, "提交时的真实手动片段范围必须进入不可变快照");
});

test("归因结果能被反馈快照白名单完整保留", () => {
  const runId = newRunId();
  const snapshot = buildFeedbackSnapshot({
    candidateStableId: "manual-1", source: "manual", status: "confirmed_goal", missedGoal: true,
    runId, attribution: { linked: false, runId: null, reason: "video_identity_mismatch" }, projectId: "p",
  });
  assert.equal(snapshot.attribution.linked, false);
  assert.equal(snapshot.attribution.reason, "video_identity_mismatch");
  assert.equal(snapshot.attribution.runId, null);
  assert.equal(snapshot.missedGoal, true);
  assert.equal(snapshot.eventTime, undefined, "手动漏检没有检测事件时间，不应凭空出现");
});

// ---------------------------------------------------------------------------
// 6. 兼容与不可变
// ---------------------------------------------------------------------------

test("旧数据字段缺失时仍可构建记录，归属标为 null 而不是崩溃", () => {
  const record = buildDetectionRecord({ runId: newRunId() });
  assert.equal(record.status, "complete");
  assert.equal(record.algorithm.detector, null);
  assert.equal(record.algorithm.eventScorer, null);
  assert.equal(record.algorithm.temporalScorer, null);
  assert.equal(record.candidateCount, 0);
  assert.equal(record.summary, null);
});

test("保存恢复后新字段完整保留（数据往返）", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  const algorithm = sampleAlgorithm();
  const record = sampleRecord(runId, { algorithm });
  writeDetectionRecord(userData, "proj-1", record);
  const restored = readDetectionRecord(userData, "proj-1", runId);
  assert.equal(restored.runId, record.runId);
  assert.equal(restored.recordId, record.recordId);
  assert.equal(restored.videoIdentity, "fp-v2-abc");
  assert.deepEqual(restored.algorithm.detector, algorithm.detector);
  assert.deepEqual(restored.algorithm.temporalScorer, algorithm.temporalScorer);
  assert.deepEqual(restored.candidates, record.candidates);
  assert.deepEqual(restored.summary, record.summary);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("旧反馈（无归属字段）读取后内容不被改写", () => {
  const userData = tmpUserData();
  const directory = path.join(userData, "feedback", "proj-1");
  fs.mkdirSync(directory, { recursive: true });
  const legacy = {
    schemaVersion: 1,
    id: buildSnapshotId({ candidateStableId: "legacy.automatic.1000.1" }),
    candidateStableId: "legacy.automatic.1000.1",
    source: "automatic",
    status: "confirmed_goal",
    missedGoal: false,
    algorithmTrack: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  fs.writeFileSync(path.join(directory, `${legacy.id}.json`), JSON.stringify(legacy));
  const stored = readFeedbackSnapshots(userData, "proj-1");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].runId, undefined, "旧反馈没有 runId，读取侧应能识别为 legacy");
  assert.equal(stored[0].algorithm, undefined);
  assert.equal(stored[0].status, "confirmed_goal", "原有内容不得被改写");
  assert.equal(stored[0].candidateStableId, legacy.candidateStableId);
  fs.rmSync(userData, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 7. 端到端闭环：检测 → 记录 → 反馈 → 重新识别 → 核对旧反馈来源
// ---------------------------------------------------------------------------

function resolveWith(userData, projectId, payload) {
  return resolveFeedbackProvenance(payload, { findRecord: (runId) => readDetectionRecord(userData, projectId, runId) });
}

test("端到端：自动候选反馈关联到产生它的那一次检测", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  const algorithm = sampleAlgorithm();
  writeDetectionRecord(userData, "proj-1", sampleRecord(runId, { algorithm }));
  const resolved = resolveWith(userData, "proj-1", {
    projectId: "proj-1", candidateStableId: "fp-v2-abc.automatic.12500.3", source: "automatic",
    eventTime: 12.5, status: "confirmed_goal", runId, videoFingerprintV2: "fp-v2-abc",
  });
  assert.equal(resolved.runId, runId);
  assert.equal(resolved.detectionRecordId, `dr-${runId}`);
  assert.equal(resolved.attribution.linked, true);
  assert.equal(resolved.attribution.reason, "candidate_from_run");
  // 归属取自检测记录里冻结的值，不是提交时现读当前模型
  assert.deepEqual(resolved.algorithm.temporalScorer, algorithm.temporalScorer);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("端到端：不可变记录是权威归属，renderer 传入算法不得覆盖", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  writeDetectionRecord(userData, "proj-1", sampleRecord(runId));
  const fromFrontend = sampleAlgorithm({ temporalScorerExecuted: false });
  const resolved = resolveWith(userData, "proj-1", {
    projectId: "proj-1", candidateStableId: "fp-v2-abc.automatic.12500.3", source: "automatic", eventTime: 12.5,
    status: "confirmed_goal", runId, algorithm: fromFrontend, videoFingerprintV2: "fp-v2-abc",
  });
  assert.equal(resolved.algorithm.temporalScorer.status, PROVENANCE_STATUS.EXECUTED);
  assert.equal(resolved.attribution.linked, true);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("端到端：runId 存在也必须验证候选、来源和视频身份", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  writeDetectionRecord(userData, "proj-1", sampleRecord(runId));
  const base = { projectId: "proj-1", source: "automatic", eventTime: 12.5, status: "confirmed_goal", runId, videoFingerprintV2: "fp-v2-abc" };
  const unknownCandidate = resolveWith(userData, "proj-1", { ...base, candidateStableId: "not-in-record" });
  assert.equal(unknownCandidate.attribution.linked, false);
  assert.equal(unknownCandidate.attribution.reason, "candidate_not_in_record");
  const wrongSource = resolveWith(userData, "proj-1", { ...base, candidateStableId: "fp-v2-abc.automatic.12500.3", source: "manual-ball" });
  assert.equal(wrongSource.attribution.reason, "source_mismatch");
  const wrongVideo = resolveWith(userData, "proj-1", { ...base, candidateStableId: "fp-v2-abc.automatic.12500.3", videoFingerprintV2: "other-video" });
  assert.equal(wrongVideo.attribution.reason, "video_identity_mismatch");
  const missingVideo = resolveWith(userData, "proj-1", { ...base, candidateStableId: "fp-v2-abc.automatic.12500.3", videoFingerprintV2: undefined });
  assert.equal(missingVideo.attribution.reason, "video_identity_missing");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("端到端：检测记录缺失时自动候选也不会被硬写成已关联", () => {
  const userData = tmpUserData();
  const resolved = resolveFeedbackProvenance(
    { projectId: "proj-1", candidateStableId: "x", source: "automatic", eventTime: 1, status: "confirmed_goal", runId: newRunId() },
    { findRecord: () => null },
  );
  assert.equal(resolved.attribution.linked, false);
  assert.equal(resolved.attribution.reason, "record_missing");
  assert.equal(resolved.detectionRecordId, null);
  fs.rmSync(userData, { recursive: true, force: true });
});

test("端到端：重新识别后旧反馈仍指向旧批次，新反馈指向新批次", () => {
  const userData = tmpUserData();
  // 第一次检测 + 反馈
  const run1 = newRunId();
  writeDetectionRecord(userData, "proj-1", sampleRecord(run1));
  const first = writeFeedbackSnapshot(userData, "proj-1", resolveWith(userData, "proj-1", {
    projectId: "proj-1", candidateStableId: "fp.automatic.1000.1", source: "automatic",
    eventTime: 1, status: "confirmed_goal", runId: run1, videoFingerprintV2: "fp-v2-abc",
  }));
  // 重新识别：新批次、新记录
  const run2 = newRunId();
  assert.notEqual(run2, run1);
  writeDetectionRecord(userData, "proj-1", sampleRecord(run2));
  const second = writeFeedbackSnapshot(userData, "proj-1", resolveWith(userData, "proj-1", {
    projectId: "proj-1", candidateStableId: "fp.automatic.2000.2", source: "automatic",
    eventTime: 2, status: "false_positive", reason: "wrong_track", runId: run2, videoFingerprintV2: "fp-v2-abc",
  }));
  const stored = readFeedbackSnapshots(userData, "proj-1");
  assert.equal(stored.find((item) => item.id === first.id).runId, run1, "旧反馈不得被迁移到新批次");
  assert.equal(stored.find((item) => item.id === second.id).runId, run2);
  assert.equal(readDetectionRecords(userData, "proj-1").length, 2, "两批记录都要保留，旧的不得被覆盖");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("端到端：手动漏检视频一致才关联；不一致时保留反馈但明确未关联", () => {
  const userData = tmpUserData();
  const runId = newRunId();
  writeDetectionRecord(userData, "proj-1", sampleRecord(runId));
  const matched = resolveWith(userData, "proj-1", {
    projectId: "proj-1", candidateStableId: "manual-1", source: "manual", status: "confirmed_goal",
    missedGoal: true, runId, videoFingerprintV2: "fp-v2-abc", clipRange: { start: 1, end: 3 },
  });
  assert.equal(matched.attribution.linked, true);
  assert.equal(matched.attribution.runId, runId);
  const mismatched = resolveWith(userData, "proj-1", {
    projectId: "proj-1", candidateStableId: "manual-2", source: "manual", status: "confirmed_goal",
    missedGoal: true, runId, videoFingerprintV2: "other-video", clipRange: { start: 1, end: 3 },
  });
  assert.equal(mismatched.attribution.linked, false);
  assert.equal(mismatched.attribution.reason, "video_identity_mismatch");
  // 未关联的漏检反馈照样落盘，只是不伪造任何检测来源
  const snapshot = writeFeedbackSnapshot(userData, "proj-1", mismatched);
  assert.equal(snapshot.missedGoal, true);
  assert.equal(snapshot.attribution.linked, false);
  assert.equal(snapshot.eventTime, undefined, "手动漏检不得被回填一个假的 eventTime");
  fs.rmSync(userData, { recursive: true, force: true });
});

test("端到端：无 runId 的旧反馈原样返回，不补写模型信息", () => {
  const legacy = { projectId: "p", candidateStableId: "old", source: "automatic", eventTime: 1, status: "confirmed_goal" };
  const resolved = resolveFeedbackProvenance(legacy, { findRecord: () => ({ recordId: "dr-x", algorithm: sampleAlgorithm() }) });
  assert.equal(resolved, legacy, "没有 runId 时不许偷偷补归属");
  assert.equal(resolved.algorithm, undefined);
  assert.equal(resolved.runId, undefined);
});
