const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * 调试模式 M4：检测批次、模型版本与反馈可追溯基础（provenance）。
 *
 * 三条硬规则贯穿本模块：
 * 1. 归属在「检测执行时」冻结，绝不在用户提交反馈时读当前最新模型冒充历史检测模型。
 * 2. 规则检测器没有模型权重，就按规则版本记录，modelVersion/modelSha256 一律留 null，不填猜测值。
 * 3. 元数据缺失、评分未执行、模型文件不存在时，明确写 status，不用默认值伪装成已执行。
 *
 * 本模块只算不存；落盘与不可变保护在 detection-records.cjs。
 */

const PROVENANCE_SCHEMA_VERSION = 1;

/**
 * 运动/轨迹检测是纯规则（帧差 + 轨迹关联 + 穿筐状态机），没有可训练权重。
 * 规则参数本身会变化，因此用规则版本 + 参数摘要共同标识，而不是伪造 modelVersion。
 */
const MOTION_RULE_VERSION = "motion-scan-v1";
/** 手动篮球跟踪同样没有可训练权重，只是另一套规则：单独给版本号，避免和整段扫描混淆。 */
const MANUAL_BALL_RULE_VERSION = "manual-ball-track-v1";

const EVENT_MODEL_FILE = path.join(__dirname, "vision", "models", "goal-event-logistic.json");
const TEMPORAL_MODEL_FILE = path.join(__dirname, "vision", "models", "goal-temporal-motion.onnx");

const RUN_ID_PATTERN = /^run-[0-9a-z]+-[0-9a-f]{8}$/;

/** 归属状态：执行了 / 本次未执行 / 模型不可用 / 元数据不全 / 完全未知。 */
const PROVENANCE_STATUS = Object.freeze({
  EXECUTED: "executed",
  NOT_EXECUTED: "not_executed",
  UNAVAILABLE: "unavailable",
  METADATA_INCOMPLETE: "metadata_incomplete",
  UNKNOWN: "unknown",
});

/**
 * 模型文件哈希缓存：key 为「路径 + 大小 + mtimeMs」。
 * 目的是避免逐帧或每次渲染重复读取整个 ONNX（数十 MB）；文件内容变化时 mtime/大小必然变，缓存自动失效。
 */
const fileHashCache = new Map();

function fileSha256(filePath) {
  if (typeof filePath !== "string" || !filePath) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const key = `${filePath}|${stat.size}|${stat.mtimeMs}`;
  const cached = fileHashCache.get(key);
  if (cached) return cached;
  const digest = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  // 缓存条目按文件数量收敛，不做 LRU：模型文件就两三个，不会无界增长。
  fileHashCache.set(key, digest);
  return digest;
}

/** 仅供测试：清掉哈希缓存，验证缓存真的生效而不是每次重算。 */
function __resetFileHashCache() {
  fileHashCache.clear();
}

function newRunId(now = Date.now()) {
  const stamp = Number.isFinite(now) ? Math.trunc(now) : Date.now();
  return `run-${stamp.toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * 决定本次执行沿用哪个 runId。
 * - 任务暂停后恢复、失败重试、进程重启后重启任务：payload 里带着原 runId → 沿用（同一个批次）。
 * - 用户重新发起一次完整识别：payload 里没有 / 非法 → 生成新 runId（新批次）。
 *
 * 重试沿用而非新建的理由：重试是同一意图、同一视频、同一配置、同一批候选的重算，
 * 候选稳定标识不变，已有反馈应当继续对应这批结果；若算新批次，旧反馈会凭空失去归属。
 * 该语义由 tests/provenance.test.cjs 固定。
 */
function resolveRunId(existingRunId) {
  if (typeof existingRunId === "string" && RUN_ID_PATTERN.test(existingRunId)) return existingRunId;
  return newRunId();
}

function isRunId(value) {
  return typeof value === "string" && RUN_ID_PATTERN.test(value);
}

/**
 * 配置摘要：把真正影响检测输出的配置序列化后取短哈希。
 * 用于回答「这次检测和上次检测，配置是否不同」，不用于重建配置本身。
 */
function stableConfigValue(value) {
  if (Array.isArray(value)) return value.map(stableConfigValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableConfigValue(value[key])]));
}

function configSummary(config) {
  const stable = JSON.stringify(stableConfigValue(config ?? {}));
  return crypto.createHash("sha1").update(stable).digest("hex").slice(0, 12);
}

function finiteOrNull(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

/** 运动/轨迹检测：纯规则，明确没有模型权重。 */
function detectorProvenance({ performanceMode, sampleFps, scanCrop, trackingOptions, kind = "motion-tracking", ruleVersion = MOTION_RULE_VERSION } = {}) {
  return {
    kind,
    source: "rule",
    ruleVersion,
    // 规则检测器没有权重文件：下面三个字段必须为 null，任何非 null 都是在伪造模型归属。
    modelVersion: null,
    modelFile: null,
    modelSha256: null,
    shadow: false,
    status: PROVENANCE_STATUS.EXECUTED,
    effectiveConfig: {
      performanceMode: typeof performanceMode === "string" ? performanceMode : null,
      sampleFps: finiteOrNull(sampleFps),
      scanCrop: scanCrop ? { x: scanCrop.x, y: scanCrop.y, width: scanCrop.width, height: scanCrop.height, source: scanCrop.source ?? null } : null,
      trackingOptions: trackingOptions ? { ...trackingOptions } : null,
    },
    configSummary: configSummary({ performanceMode, sampleFps, scanCrop, trackingOptions }),
  };
}

/**
 * 事件评分（逻辑回归权重文件）。
 * goal-event-logistic.json 目前不带 modelVersion 字段，因此 modelVersion 记 null
 * 并把 status 标为 metadata_incomplete —— 宁可承认不知道，也不拿 trainedAt 或文件名冒充版本号。
 */
function eventScorerProvenance({ executed = true } = {}) {
  if (!executed) {
    return {
      kind: "event-scorer", source: "logistic-weights", ruleVersion: null,
      modelVersion: null, modelFile: null, modelSha256: null, featureVersion: null,
      shadow: null, threshold: null, status: PROVENANCE_STATUS.NOT_EXECUTED,
      effectiveConfig: null, configSummary: null,
    };
  }
  let metadata = null;
  try {
    // 只读 JSON 元数据的字段，不改模型内容、不重新训练、不影响阈值或 shadow 策略。
    metadata = JSON.parse(fs.readFileSync(EVENT_MODEL_FILE, "utf8"));
  } catch {
    metadata = null;
  }
  if (!metadata) {
    return {
      kind: "event-scorer", source: "logistic-weights", ruleVersion: null,
      modelVersion: null, modelFile: path.basename(EVENT_MODEL_FILE), modelSha256: null, featureVersion: null,
      shadow: null, threshold: null, status: PROVENANCE_STATUS.UNAVAILABLE,
      effectiveConfig: null, configSummary: null,
    };
  }
  const modelVersion = typeof metadata.modelVersion === "string" && metadata.modelVersion ? metadata.modelVersion : null;
  return {
    kind: "event-scorer",
    source: "logistic-weights",
    ruleVersion: null,
    modelVersion,
    modelFile: path.basename(EVENT_MODEL_FILE),
    modelSha256: fileSha256(EVENT_MODEL_FILE),
    featureVersion: typeof metadata.featureVersion === "string" && metadata.featureVersion ? metadata.featureVersion : null,
    shadow: metadata.activation === "shadow",
    threshold: finiteOrNull(metadata.threshold),
    // 元数据里确实没有 modelVersion：如实标记，不猜。
    status: modelVersion ? PROVENANCE_STATUS.EXECUTED : PROVENANCE_STATUS.METADATA_INCOMPLETE,
    effectiveConfig: { modelType: metadata.modelType ?? null, featureNames: Array.isArray(metadata.featureNames) ? metadata.featureNames.length : null },
    configSummary: configSummary({ modelType: metadata.modelType ?? null, threshold: metadata.threshold ?? null, featureNames: metadata.featureNames ?? null }),
  };
}

/** 视觉时序评分（ONNX 小模型）。 */
function temporalScorerProvenance({ executed = true } = {}) {
  if (!executed) {
    return {
      kind: "temporal-scorer", source: "onnx", ruleVersion: null,
      modelVersion: null, modelFile: null, modelSha256: null, featureVersion: null,
      shadow: null, threshold: null, status: PROVENANCE_STATUS.NOT_EXECUTED,
      effectiveConfig: null, configSummary: null,
    };
  }
  let metadata = null;
  try {
    metadata = JSON.parse(fs.readFileSync(TEMPORAL_MODEL_FILE.replace(/\.onnx$/, ".json"), "utf8"));
  } catch {
    metadata = null;
  }
  const exists = fs.existsSync(TEMPORAL_MODEL_FILE);
  if (!metadata && !exists) {
    return {
      kind: "temporal-scorer", source: "onnx", ruleVersion: null,
      modelVersion: null, modelFile: path.basename(TEMPORAL_MODEL_FILE), modelSha256: null, featureVersion: null,
      shadow: null, threshold: null, status: PROVENANCE_STATUS.UNAVAILABLE,
      effectiveConfig: null, configSummary: null,
    };
  }
  const modelVersion = typeof metadata?.modelVersion === "string" && metadata.modelVersion ? metadata.modelVersion : null;
  const status = !exists
    ? PROVENANCE_STATUS.UNAVAILABLE
    : modelVersion ? PROVENANCE_STATUS.EXECUTED : PROVENANCE_STATUS.METADATA_INCOMPLETE;
  return {
    kind: "temporal-scorer",
    source: "onnx",
    ruleVersion: null,
    modelVersion,
    modelFile: path.basename(TEMPORAL_MODEL_FILE),
    modelSha256: fileSha256(TEMPORAL_MODEL_FILE),
    featureVersion: typeof metadata?.featureVersion === "string" && metadata.featureVersion ? metadata.featureVersion : null,
    shadow: metadata?.activation === "shadow",
    threshold: finiteOrNull(metadata?.threshold),
    status,
    effectiveConfig: { modelType: metadata?.modelType ?? null, featureCount: finiteOrNull(metadata?.featureCount) },
    configSummary: configSummary({ modelType: metadata?.modelType ?? null, threshold: metadata?.threshold ?? null, featureCount: metadata?.featureCount ?? null }),
  };
}

/**
 * 一次检测的三个来源归属快照。
 * 必须在检测执行时调用一次并冻结进检测记录，禁止在提交反馈时再调一次当「当前模型」。
 */
function describeAlgorithm({ performanceMode, sampleFps, scanCrop, trackingOptions, eventScorerExecuted = true, temporalScorerExecuted = true, detector = null } = {}) {
  return {
    detector: detectorProvenance({ performanceMode, sampleFps, scanCrop, trackingOptions, ...(detector ?? {}) }),
    eventScorer: eventScorerProvenance({ executed: eventScorerExecuted }),
    temporalScorer: temporalScorerProvenance({ executed: temporalScorerExecuted }),
  };
}

/**
 * 候选级精简证据。刻意不存整段逐帧：检测记录只保留「追溯这个候选所必需」的结构化字段，
 * 帧级轨迹仍留在项目 detectionResult 里供 UI 用，不在这里复制第二份。
 */
function summarizeCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  const eventTime = Number(candidate.eventTime);
  if (!Number.isFinite(eventTime)) return null;
  return {
    candidateStableId: typeof candidate.candidateStableId === "string" && candidate.candidateStableId ? candidate.candidateStableId : null,
    eventTime,
    trackId: Number.isFinite(Number(candidate.trackId)) ? Number(candidate.trackId) : null,
    confidence: finiteOrNull(candidate.confidence ?? candidate.verifier?.score),
    goalInterval: candidate.goalInterval && Number.isFinite(Number(candidate.goalInterval.start))
      ? { start: Number(candidate.goalInterval.start), end: Number(candidate.goalInterval.end), method: candidate.goalInterval.method ?? null, uncertain: Boolean(candidate.goalInterval.uncertain) }
      : null,
    eventScore: finiteOrNull(candidate.eventScore?.score ?? candidate.eventScore ?? candidate.verifier?.score),
    visualVerifier: candidate.visualVerifier
      ? { score: finiteOrNull(candidate.visualVerifier.score), decision: candidate.visualVerifier.decision ?? null, modelVersion: candidate.visualVerifier.modelVersion ?? null }
      : null,
  };
}

/**
 * 把项目实际展示的规范化候选身份回填到检测引擎原始证据上。
 * 稳定 ID 只有在 normalizeAutomaticCandidates 阶段才生成；若直接保存 raw candidates，
 * 不可变检测记录中的 candidateStableId 会全部为 null，后续只能证明“属于某批次”，
 * 无法证明“该候选确实存在于该批次”。
 */
function candidatesForDetectionRecord(rawCandidates, normalizedClips) {
  const remaining = Array.isArray(rawCandidates) ? [...rawCandidates] : [];
  return (Array.isArray(normalizedClips) ? normalizedClips : []).map((clip) => {
    const eventTime = Number(clip?.eventTime);
    const trackId = Number(clip?.trackId);
    const matchIndex = remaining.findIndex((candidate) => {
      const sameTime = Number.isFinite(eventTime) && Math.abs(Number(candidate?.eventTime) - eventTime) < 0.001;
      const candidateTrack = Number(candidate?.trackId);
      // 当前 ProjectClip 不持久化 trackId；缺失时仅按毫秒事件时间匹配原始候选。
      // 有 trackId 时则同时校验，避免同一毫秒的多轨候选串线。
      const sameTrack = !Number.isFinite(trackId) || candidateTrack === trackId;
      return sameTime && sameTrack;
    });
    const raw = matchIndex >= 0 ? remaining.splice(matchIndex, 1)[0] : null;
    return {
      ...(raw ?? {}),
      eventTime,
      ...(Number.isFinite(trackId) ? { trackId } : {}),
      candidateStableId: typeof clip?.candidateStableId === "string" && clip.candidateStableId ? clip.candidateStableId : null,
      ...(raw ? {} : { confidence: finiteOrNull(clip?.eventConfidence) }),
      ...(clip?.goalInterval ? { goalInterval: clip.goalInterval } : {}),
    };
  });
}

/**
 * 构建检测记录（不可变）。
 * status 只有 "complete" 一种：半成品不允许落盘，调用方必须在检测成功完成后才调用本函数。
 */
function buildDetectionRecord({
  runId,
  projectId = null,
  videoIdentity = null,
  legacyVideoFingerprint = null,
  source = "automatic",
  algorithm,
  config = null,
  candidates = [],
  summary = null,
  createdAt = new Date().toISOString(),
}) {
  const safeRunId = isRunId(runId) ? runId : newRunId();
  const normalizedCandidates = (Array.isArray(candidates) ? candidates : []).map(summarizeCandidate).filter(Boolean);
  return {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    recordId: `dr-${safeRunId}`,
    runId: safeRunId,
    projectId: typeof projectId === "string" && projectId ? projectId : null,
    source: source === "manual-ball" ? "manual-ball" : "automatic",
    videoIdentity: typeof videoIdentity === "string" && videoIdentity ? videoIdentity : null,
    legacyVideoFingerprint: typeof legacyVideoFingerprint === "string" && legacyVideoFingerprint ? legacyVideoFingerprint : null,
    createdAt,
    // 只有 complete：写入中断 / 检测失败都不会调用本函数，因此不会留下被标为完整的半份记录。
    status: "complete",
    algorithm: algorithm && typeof algorithm === "object"
      ? { detector: algorithm.detector ?? null, eventScorer: algorithm.eventScorer ?? null, temporalScorer: algorithm.temporalScorer ?? null }
      : { detector: null, eventScorer: null, temporalScorer: null },
    config: config ?? null,
    candidateCount: normalizedCandidates.length,
    candidates: normalizedCandidates,
    summary: summary && typeof summary === "object"
      ? {
          sampledFrames: finiteOrNull(summary.sampledFrames),
          evidenceFrames: finiteOrNull(summary.evidenceFrames),
          ballDetections: finiteOrNull(summary.ballDetections),
          trackCount: finiteOrNull(summary.trackCount),
          stableTrackCount: finiteOrNull(summary.stableTrackCount),
          // 扫描覆盖的真实时间范围（秒）。attributeMissedGoal 靠它判定手动漏检片段是否落在扫描范围内，
          // 不能用 sampledFrames（帧数）冒充时长——两者单位不同，误用会让「范围判定」形同虚设。
          scanDurationSeconds: finiteOrNull(summary.scanDurationSeconds),
        }
      : null,
  };
}

/**
 * 手动漏检归因：判断一个手动片段能否归因到某次检测批次。
 * 只有在「视频身份一致」且「片段区间落在该批次扫描覆盖范围内」时才建立关联；
 * 否则返回未关联原因，绝不伪造 eventTime、模型预测、轨迹或置信度。
 */
function attributeMissedGoal({ clipStart, clipEnd, videoIdentity, record }) {
  if (!record || record.status !== "complete") {
    return { linked: false, runId: null, reason: "no_detection_record", attributedEventTime: null };
  }
  if (typeof videoIdentity !== "string" || !videoIdentity || videoIdentity !== record.videoIdentity) {
    return { linked: false, runId: record.runId ?? null, reason: "video_identity_mismatch", attributedEventTime: null };
  }
  const start = Number(clipStart);
  const end = Number(clipEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { linked: false, runId: record.runId ?? null, reason: "invalid_clip_range", attributedEventTime: null };
  }
  // 扫描覆盖范围必须来自「真实时长（秒）」，不能用采样帧数冒充：两者单位不同，误用会让范围判定形同虚设。
  const scanDuration = record.summary ? Number(record.summary.scanDurationSeconds) : NaN;
  if (!Number.isFinite(scanDuration) || scanDuration <= 0) {
    return { linked: false, runId: record.runId ?? null, reason: "scan_scope_unknown", attributedEventTime: null };
  }
  // 片段必须落在扫描覆盖范围内才建立关联；留 1 秒余量吸收边界抖动，超出范围不强行归因。
  if (start < 0 || end > scanDuration + 1) {
    return { linked: false, runId: record.runId ?? null, reason: "out_of_scan_scope", attributedEventTime: null };
  }
  const nearest = (record.candidates ?? []).reduce((best, candidate) => {
    const time = Number(candidate?.eventTime);
    if (!Number.isFinite(time)) return best;
    if (best === null) return time;
    return Math.abs(time - start) < Math.abs(best - start) ? time : best;
  }, null);
  // 手动片段本身没有检测事件时间：关联只表示「这批检测覆盖了这个区间」，
  // 不意味着这批检测在这里给出过预测，因此不回填任何 eventTime / 分数 / 轨迹。
  return { linked: true, runId: record.runId ?? null, reason: "within_scan_scope", attributedEventTime: null, nearestCandidateEventTime: nearest };
}

/**
 * 把一次反馈关联到它真正的检测批次（IPC 层共用，纯函数便于测试）。
 *
 * 三条纪律：
 * 1. 算法归属只取自 runId 对应的不可变检测记录；renderer 传入值不是权威来源。
 *    绝不在此处读当前页面状态或当前模型文件冒充历史检测模型。
 * 2. 手动漏检（source:"manual"）走严格归因：视频身份一致且能判定扫描范围才建立关联；
 *    否则保留反馈但明确未关联，不伪造 eventTime、模型预测、轨迹或置信度。
 * 3. 没有 runId（旧数据或未知来源）时原样返回，不原地补写模型信息。
 *
 * @param {object} payload 反馈提交内容
 * @param {{findRecord: (runId: string) => object|null}} deps 记录查找器（注入以便测试，不在这里直接碰文件系统）
 */
function resolveFeedbackProvenance(payload, { findRecord } = {}) {
  if (!payload || typeof payload !== "object") return payload;
  const runId = isRunId(payload.runId) ? payload.runId : null;
  if (!runId) return payload;
  const record = typeof findRecord === "function" ? findRecord(runId) : null;
  // Renderer 传来的 algorithm 只是页面状态，不是权威存储。记录存在时只信不可变记录；
  // 记录缺失时宁可留空，也不能把无法验证的当前页面状态冒充历史归属。
  const algorithm = record?.algorithm ?? null;
  let attribution = null;
  if (payload.source === "manual") {
    attribution = attributeMissedGoal({
      clipStart: Number(payload.clipRange?.start),
      clipEnd: Number(payload.clipRange?.end),
      videoIdentity: payload.videoFingerprintV2 || payload.videoFingerprint || null,
      record,
    });
  } else {
    const submittedVideoIdentity = payload.videoFingerprintV2 || payload.videoFingerprint || null;
    const candidate = record?.candidates?.find((item) => item?.candidateStableId === payload.candidateStableId) ?? null;
    const reason = !record
      ? "record_missing"
      : record.source !== payload.source
        ? "source_mismatch"
        : record.videoIdentity && !submittedVideoIdentity
          ? "video_identity_missing"
          : submittedVideoIdentity && record.videoIdentity && submittedVideoIdentity !== record.videoIdentity
            ? "video_identity_mismatch"
            : !candidate
              ? "candidate_not_in_record"
              : "candidate_from_run";
    attribution = { linked: reason === "candidate_from_run", runId, reason };
  }
  return { ...payload, runId, detectionRecordId: record?.recordId ?? null, algorithm, attribution };
}

module.exports = {
  PROVENANCE_SCHEMA_VERSION,
  MOTION_RULE_VERSION,
  MANUAL_BALL_RULE_VERSION,
  PROVENANCE_STATUS,
  EVENT_MODEL_FILE,
  TEMPORAL_MODEL_FILE,
  RUN_ID_PATTERN,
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
  summarizeCandidate,
  candidatesForDetectionRecord,
  buildDetectionRecord,
  attributeMissedGoal,
  resolveFeedbackProvenance,
};
