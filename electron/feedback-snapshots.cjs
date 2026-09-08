const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isRunId } = require("./provenance.cjs");

/**
 * 本地反馈不可变快照（D-5 / D-6 / D-7）。
 * 快照写入 userData/feedback/<projectId>/，每个文件独立、不可原地修改：
 * 用户可删除尚未纳入训练的快照，但不能改写历史。运行时绝不读取 artifacts/。
 *
 * M4 追加：反馈要能回答「这次判定来自哪一次检测、那次检测用了什么算法和模型」。
 * 因此快照里冻结 runId、检测记录 id 与该批次的算法归属；
 * 这些值在检测执行时确定并随反馈一起落盘，提交反馈时不再回读当前模型。
 */

const FEEDBACK_SCHEMA_VERSION = 2;

/**
 * 路径段白名单。projectId 与快照 id 都会拼进文件系统路径，
 * 必须挡住 `..`、路径分隔符与任何越界字符，否则 IPC 调用方可穿越出 feedback 目录。
 */
// 首字符不允许是点，且整段不允许出现 ".."：否则 ".." 这种纯点串会被当成合法段而爬出 feedback 目录。
const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

function assertSafeSegment(value, label) {
  if (typeof value !== "string" || !value || value.length > 128 || value.includes("..") || !SAFE_SEGMENT.test(value)) {
    throw new Error(`无效的${label}`);
  }
  return value;
}

function feedbackDir(userData, projectId) {
  return path.join(userData, "feedback", assertSafeSegment(projectId, "反馈项目标识"));
}

function snapshotPath(userData, projectId, id) {
  return path.join(feedbackDir(userData, projectId), `${assertSafeSegment(id, "反馈快照标识")}.json`);
}

/**
 * 快照 id：M5 起加入「检测批次」维度。
 *
 * 规则（任务书已确认第 7 条）：
 * - automatic / manual-ball：`runId + candidateStableId`。同一候选在同一批次内至多一份反馈；
 *   跨批次（重新识别后）允许各自形成独立快照，因为用户看到的是**那一次**检测给出的证据。
 * - manual 漏检且已关联批次（attribution.linked === true）：`runId + feedbackIdentity`。
 * - manual 漏检未关联批次（linked === false）：**不引入 runId**。没有可归因的批次却按批次拆分，
 *   会让同一个「用户确认的漏检」在不同批次下裂成多份，反而破坏身份唯一性。
 * - 无 runId（M4 之前的旧数据）：沿用 M4 之前的旧算法，保证旧快照 id 一字不变、不被静默迁移。
 *
 * 「同一 runId 内禁止互相矛盾的重复提交」仍然成立：runId + 稳定标识相同 → id 相同 → 写盘时报「已存在」。
 */
function buildSnapshotId({ candidateStableId, runId = null, source = "automatic", attributionLinked = null }) {
  const identity = typeof candidateStableId === "string" && candidateStableId ? candidateStableId : "unknown";
  const hasRunId = isRunId(runId);
  // 手动漏检未关联批次时不按批次拆分，见上方规则第三条。
  const useRunId = hasRunId && !(source === "manual" && attributionLinked === false);
  if (!useRunId) {
    // 旧格式：必须与 M4 之前完全一致，否则旧快照会读不到（表现为「已提交」状态凭空消失）。
    return `${identity}-${crypto.createHash("sha1").update(identity).digest("hex").slice(0, 12)}`;
  }
  // runId 末尾 8 位 hex 做可读后缀，真正唯一性由 sha1(identity|runId) 保证。
  const runSuffix = runId.slice(-8);
  return `${identity}-${runSuffix}-${crypto.createHash("sha1").update(`${identity}|${runId}`).digest("hex").slice(0, 12)}`;
}

function normalizeHoopRegion(region) {
  if (!region || [region.x, region.y, region.width, region.height].some((value) => !Number.isFinite(value))) return undefined;
  if (region.x < 0 || region.y < 0) return undefined;
  if (region.width <= 0 || region.height <= 0 || region.x + region.width > 1.0001 || region.y + region.height > 1.0001) return undefined;
  return { x: Number(region.x), y: Number(region.y), width: Number(region.width), height: Number(region.height) };
}

/** 手动漏检提交时的真实片段边界；只保留有限、非负且严格递增的半开区间。 */
function normalizeClipRange(range) {
  const start = Number(range?.start);
  const end = Number(range?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return undefined;
  return { start, end };
}

function normalizeTrackFrame(frame) {
  if (!frame || !Number.isFinite(frame.time)) return null;
  const detections = Array.isArray(frame.detections)
    ? frame.detections
        .filter((item) => item && Number.isFinite(item.confidence))
        .map((item) => ({
          classKey: item.classKey === "sports_ball" ? "sports_ball" : "person",
          confidence: Number(item.confidence),
          x: Number(item.x), y: Number(item.y), width: Number(item.width), height: Number(item.height),
          ...(Number.isFinite(Number(item.trackId)) ? { trackId: Number(item.trackId) } : {}),
        }))
    : [];
  return { time: Number(frame.time), detections };
}

/**
 * 算法归属白名单化。
 * 只允许「可追溯必需」的字段进快照：版本、文件名、哈希、featureVersion、shadow、状态、配置摘要。
 * 绝不把整个模型对象、权重数组或逐帧数据塞进来——那会让快照体积失控。
 * 缺失一律留 null，不用默认值伪装成已知。
 */
function normalizeProvenanceEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const pickString = (value) => (typeof value === "string" && value ? value : null);
  const hash = pickString(entry.modelSha256);
  return {
    kind: pickString(entry.kind),
    source: pickString(entry.source),
    ruleVersion: pickString(entry.ruleVersion),
    modelVersion: pickString(entry.modelVersion),
    modelFile: pickString(entry.modelFile),
    modelSha256: hash,
    // 只留前 16 位：够辨认版本差异，又不至于让每条快照都背一份完整哈希。
    modelSha256Short: hash ? hash.slice(0, 16) : null,
    featureVersion: pickString(entry.featureVersion),
    shadow: typeof entry.shadow === "boolean" ? entry.shadow : null,
    status: pickString(entry.status),
    configSummary: pickString(entry.configSummary),
  };
}

function normalizeAlgorithmProvenance(algorithm) {
  if (!algorithm || typeof algorithm !== "object") return null;
  const normalized = {
    detector: normalizeProvenanceEntry(algorithm.detector),
    eventScorer: normalizeProvenanceEntry(algorithm.eventScorer),
    temporalScorer: normalizeProvenanceEntry(algorithm.temporalScorer),
  };
  return normalized.detector || normalized.eventScorer || normalized.temporalScorer ? normalized : null;
}

/**
 * 手动漏检归因白名单。
 * linked=false 时必须保留 reason，让「用户确认的漏检」和「可归因到某次检测的漏检」区分得开；
 * 未关联的反馈照样保留，只是不伪造任何检测来源。
 */
function normalizeAttribution(attribution) {
  if (!attribution || typeof attribution !== "object") return null;
  const runId = isRunId(attribution.runId) ? attribution.runId : null;
  return {
    linked: Boolean(attribution.linked),
    runId,
    reason: typeof attribution.reason === "string" && attribution.reason ? attribution.reason : "unspecified",
  };
}

/**
 * 组装一份反馈快照。所有字段白名单化，缺失或非法字段直接丢弃，绝不抛错，
 * 保证调试模式提交始终成功落盘。
 */
function buildFeedbackSnapshot(input) {
  const status = input?.status === "false_positive" ? "false_positive" : "confirmed_goal";
  // 三种来源都要保留：手动添加片段是 "manual"（D-9 漏检语义载体），
  // 与检测候选 "automatic" / 手动篮球候选 "manual-ball" 并列，不能合并归一。
  const source = input?.source === "manual-ball" ? "manual-ball" : input?.source === "manual" ? "manual" : "automatic";
  const algorithmTrack = Array.isArray(input?.algorithmTrack)
    ? input.algorithmTrack.map(normalizeTrackFrame).filter(Boolean)
    : [];
  const eventTime = Number(input?.eventTime);
  // 批次维度必须在算 id 之前定好：runId 决定这份反馈属于哪次检测，也就决定了它与别的快照是否算「同一份」。
  const runId = isRunId(input?.runId) ? input.runId : undefined;
  const attribution = normalizeAttribution(input?.attribution);
  const normalized = {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    id: buildSnapshotId({
      candidateStableId: input?.candidateStableId,
      runId,
      source,
      attributionLinked: attribution ? attribution.linked : null,
    }),
    projectId: typeof input?.projectId === "string" ? input.projectId : undefined,
    candidateStableId: typeof input?.candidateStableId === "string" && input.candidateStableId ? input.candidateStableId : undefined,
    // M4 归属：runId 与检测记录 id 决定这份反馈属于哪一次检测；
    // algorithm 是那次检测执行时冻结的算法/模型归属，不是提交时的当前模型。
    // 旧反馈没有这些字段时留空，读取侧标为 legacy，不原地补写。
    runId,
    detectionRecordId: typeof input?.detectionRecordId === "string" && /^dr-/.test(input.detectionRecordId) ? input.detectionRecordId : undefined,
    algorithm: normalizeAlgorithmProvenance(input?.algorithm),
    attribution,
    videoFingerprint: typeof input?.videoFingerprint === "string" ? input.videoFingerprint : undefined,
    videoFingerprintV2: typeof input?.videoFingerprintV2 === "string" ? input.videoFingerprintV2 : undefined,
    source,
    // 手动添加片段没有检测事件时间：即便上游误传了 clip.start，也必须在白名单层剔除，
    // 绝不落一个伪造的 eventTime（漏检位置由 clipRange 表达，D-9）。
    ...(source === "manual" ? {} : (Number.isFinite(eventTime) ? { eventTime } : {})),
    // clipRange 是手动漏检发生位置的唯一真实证据，也用于证明后续编辑没有改写旧快照。
    // 自动候选已有 eventTime，不接受 renderer 额外塞入的可变裁剪范围。
    ...(source === "manual" ? { clipRange: normalizeClipRange(input?.clipRange) } : {}),
    status,
    reason: status === "false_positive" ? (typeof input?.reason === "string" && input.reason ? input.reason : "未说明") : undefined,
    missedGoal: Boolean(input?.missedGoal),
    hoopRegion: normalizeHoopRegion(input?.hoopRegion),
    algorithmTrack,
    ballCorrection: input?.ballCorrection ? {
      time: Number(input.ballCorrection.time),
      kind: input.ballCorrection.kind === "wrong_candidate" ? "wrong_candidate" : "correct_ball",
      region: normalizeHoopRegion(input.ballCorrection.region),
    } : undefined,
    createdAt: new Date().toISOString(),
  };
  return normalized;
}

function writeFeedbackSnapshot(userData, projectId, input) {
  const snapshot = buildFeedbackSnapshot({ ...input, projectId });
  if (!snapshot.candidateStableId) throw new Error("反馈快照缺少候选稳定标识");
  const directory = feedbackDir(userData, projectId);
  fs.mkdirSync(directory, { recursive: true });
  const target = snapshotPath(userData, projectId, snapshot.id);
  if (fs.existsSync(target)) throw new Error("同一反馈快照已存在，不可覆盖");
  fs.writeFileSync(target, JSON.stringify(snapshot, null, 2), "utf8");
  return snapshot;
}

function readFeedbackSnapshots(userData, projectId) {
  let directory;
  try { directory = feedbackDir(userData, projectId); } catch { return []; }
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")); } catch { return null; }
    })
    .filter(Boolean)
    // readdirSync 的顺序不保证跨文件系统一致，按创建时间稳定排序，避免 UI 列表抖动。
    .sort((a, b) => String(a?.createdAt ?? "").localeCompare(String(b?.createdAt ?? "")) || String(a?.id ?? "").localeCompare(String(b?.id ?? "")));
}

function deleteFeedbackSnapshot(userData, projectId, id) {
  let target;
  try { target = snapshotPath(userData, projectId, id); } catch { return false; }
  if (!fs.existsSync(target)) return false;
  fs.unlinkSync(target);
  return true;
}

module.exports = {
  FEEDBACK_SCHEMA_VERSION,
  feedbackDir,
  buildSnapshotId,
  buildFeedbackSnapshot,
  writeFeedbackSnapshot,
  readFeedbackSnapshots,
  deleteFeedbackSnapshot,
};
