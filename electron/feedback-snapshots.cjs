const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * 本地反馈不可变快照（D-5 / D-6 / D-7）。
 * 快照写入 userData/feedback/<projectId>/，每个文件独立、不可原地修改：
 * 用户可删除尚未纳入训练的快照，但不能改写历史。运行时绝不读取 artifacts/。
 */

const FEEDBACK_SCHEMA_VERSION = 1;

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
 * 快照 id 只由候选稳定标识决定：同一候选至多存在一份有效反馈，
 * 重复提交（含先标误报再标确认）不会留下互相矛盾的两条记录，而是明确报「已存在」。
 * 用户改主意的正确路径是先删除旧快照再提交，而不是静默覆盖。
 */
function buildSnapshotId({ candidateStableId }) {
  const identity = typeof candidateStableId === "string" && candidateStableId ? candidateStableId : "unknown";
  return `${identity}-${crypto.createHash("sha1").update(identity).digest("hex").slice(0, 12)}`;
}

function normalizeHoopRegion(region) {
  if (!region || [region.x, region.y, region.width, region.height].some((value) => !Number.isFinite(value))) return undefined;
  if (region.x < 0 || region.y < 0) return undefined;
  if (region.width <= 0 || region.height <= 0 || region.x + region.width > 1.0001 || region.y + region.height > 1.0001) return undefined;
  return { x: Number(region.x), y: Number(region.y), width: Number(region.width), height: Number(region.height) };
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
  const normalized = {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    id: buildSnapshotId({ candidateStableId: input?.candidateStableId }),
    projectId: typeof input?.projectId === "string" ? input.projectId : undefined,
    candidateStableId: typeof input?.candidateStableId === "string" && input.candidateStableId ? input.candidateStableId : undefined,
    videoFingerprint: typeof input?.videoFingerprint === "string" ? input.videoFingerprint : undefined,
    videoFingerprintV2: typeof input?.videoFingerprintV2 === "string" ? input.videoFingerprintV2 : undefined,
    source,
    // 手动添加片段没有检测事件时间，缺失时留空而不是落一个假的 0 或 NaN。
    ...(Number.isFinite(eventTime) ? { eventTime } : {}),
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
