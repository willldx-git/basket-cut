const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * 本地反馈不可变快照（D-5 / D-6 / D-7）。
 * 快照写入 userData/feedback/<projectId>/，每个文件独立、不可原地修改：
 * 用户可删除尚未纳入训练的快照，但不能改写历史。运行时绝不读取 artifacts/。
 */

const FEEDBACK_SCHEMA_VERSION = 1;

function feedbackDir(userData, projectId) {
  if (!projectId || typeof projectId !== "string") throw new Error("无效的反馈项目标识");
  return path.join(userData, "feedback", projectId);
}

function snapshotPath(userData, projectId, id) {
  return path.join(feedbackDir(userData, projectId), `${id}.json`);
}

function buildSnapshotId({ candidateStableId, eventTime, status }) {
  const base = `${candidateStableId || "unknown"}|${Number(eventTime).toFixed(3)}|${status}`;
  return `${candidateStableId || "unknown"}-${crypto.createHash("sha1").update(base).digest("hex").slice(0, 12)}`;
}

function normalizeHoopRegion(region) {
  if (!region || [region.x, region.y, region.width, region.height].some((value) => !Number.isFinite(value))) return undefined;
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
  const source = input?.source === "manual-ball" ? "manual-ball" : "automatic";
  const algorithmTrack = Array.isArray(input?.algorithmTrack)
    ? input.algorithmTrack.map(normalizeTrackFrame).filter(Boolean)
    : [];
  const normalized = {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    id: buildSnapshotId({ candidateStableId: input?.candidateStableId, eventTime: input?.eventTime, status }),
    projectId: typeof input?.projectId === "string" ? input.projectId : undefined,
    candidateStableId: typeof input?.candidateStableId === "string" && input.candidateStableId ? input.candidateStableId : undefined,
    videoFingerprint: typeof input?.videoFingerprint === "string" ? input.videoFingerprint : undefined,
    videoFingerprintV2: typeof input?.videoFingerprintV2 === "string" ? input.videoFingerprintV2 : undefined,
    source,
    eventTime: Number(input?.eventTime),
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
  const directory = feedbackDir(userData, projectId);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")); } catch { return null; }
    })
    .filter(Boolean);
}

function deleteFeedbackSnapshot(userData, projectId, id) {
  const target = snapshotPath(userData, projectId, id);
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
