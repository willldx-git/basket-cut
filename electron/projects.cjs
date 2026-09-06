const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { candidateClipRange } = require("./clip-rules.cjs");
const { sanitizeGoalInterval } = require("./vision/goal-interval.cjs");
const { normalizeSetupState } = require("./setup-flow.cjs");

const SCHEMA_VERSION = 1;
const MAX_CURRENT_PROJECTS = 1;
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUPPORTED_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"]);

function projectsDirectory(userDataPath) {
  return path.join(userDataPath, "projects");
}

function indexPath(userDataPath) {
  return path.join(projectsDirectory(userDataPath), "index.json");
}

function assertProjectId(projectId) {
  if (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId)) throw new Error("无效的项目 ID");
  return projectId;
}

function projectPath(userDataPath, projectId) {
  return path.join(projectsDirectory(userDataPath), `${assertProjectId(projectId)}.json`);
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomBytes(5).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
  }
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

function finiteNumber(value, fallback = 0) {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function normalizeRegion(region, label) {
  if (region === null || region === undefined) return null;
  const normalized = {
    x: finiteNumber(region.x, NaN), y: finiteNumber(region.y, NaN),
    width: finiteNumber(region.width, NaN), height: finiteNumber(region.height, NaN),
  };
  if (Object.values(normalized).some((value) => !Number.isFinite(value))
    || normalized.x < 0 || normalized.y < 0 || normalized.width <= 0 || normalized.height <= 0
    || normalized.x + normalized.width > 1.0001 || normalized.y + normalized.height > 1.0001) {
    throw new Error(`${label}超出视频画面范围`);
  }
  return normalized;
}

function normalizeBallMark(mark, duration) {
  if (mark === null || mark === undefined) return null;
  const region = normalizeRegion(mark, "篮球标记");
  const time = finiteNumber(mark.time, NaN);
  if (!Number.isFinite(time) || time < 0 || (duration > 0 && time > duration + 0.001)) throw new Error("篮球标记时间无效");
  return { time, ...region };
}

function normalizeVideoReference(video) {
  if (video === null || video === undefined) return null;
  if (typeof video.path !== "string" || !path.isAbsolute(video.path)) throw new Error("项目视频必须使用绝对路径");
  if (!SUPPORTED_VIDEO_EXTENSIONS.has(path.extname(video.path).toLowerCase())) throw new Error("项目视频格式不受支持");
  const duration = finiteNumber(video.duration, NaN);
  const width = finiteNumber(video.width, NaN);
  const height = finiteNumber(video.height, NaN);
  if (!(duration > 0) || !(width > 0) || !(height > 0)) throw new Error("项目视频信息无效");
  const fingerprintPayload = [video.size, video.mtimeMs, duration, width, height, video.fps, video.videoCodec, video.audioCodec].join(":");
  return {
    path: video.path,
    name: typeof video.name === "string" && video.name ? video.name : path.basename(video.path),
    size: Math.max(0, finiteNumber(video.size)),
    mtimeMs: Math.max(0, finiteNumber(video.mtimeMs)),
    duration,
    width,
    height,
    fps: Math.max(0, finiteNumber(video.fps)),
    videoCodec: typeof video.videoCodec === "string" ? video.videoCodec : "unknown",
    audioCodec: typeof video.audioCodec === "string" ? video.audioCodec : null,
    fingerprint: typeof video.fingerprint === "string" && video.fingerprint ? video.fingerprint : crypto.createHash("sha256").update(fingerprintPayload).digest("hex").slice(0, 24),
    // 指纹版本标识：明确记录当前用的是哪一代指纹，便于后续（如再升级 v3）做兼容判断。
    fingerprintVersion: typeof video.fingerprintV2 === "string" && video.fingerprintV2 ? "v2" : (typeof video.fingerprint === "string" && video.fingerprint ? "v1" : undefined),
    // 指纹 v2（D-2）：基于内容采样，不含 mtimeMs，复制/移动文件后不变。旧指纹 fingerprint 作为只读 alias 保留，绝不删除。
    fingerprintV2: typeof video.fingerprintV2 === "string" && video.fingerprintV2 ? video.fingerprintV2 : undefined,
    // 显示几何（D-3）：调试叠加层按真实显示坐标系绘制，必须落盘并随项目恢复。
    rotation: Number.isFinite(video.rotation) ? Number(video.rotation) : undefined,
    sampleAspectRatio: typeof video.sampleAspectRatio === "string" ? video.sampleAspectRatio : undefined,
    displayAspectRatio: typeof video.displayAspectRatio === "string" ? video.displayAspectRatio : undefined,
  };
}

function normalizeClip(clip, sourceDuration) {
  const id = typeof clip?.id === "string" || Number.isFinite(clip?.id) ? clip.id : crypto.randomUUID();
  const start = finiteNumber(clip?.start, NaN);
  const duration = finiteNumber(clip?.duration, NaN);
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration < 0.2) throw new Error("项目片段时间无效");
  if (sourceDuration > 0 && start + duration > sourceDuration + 0.01) throw new Error("项目片段超出视频时长");
  const source = ["manual", "automatic", "manual-ball"].includes(clip.source) ? clip.source : "manual";
  const reviewStatus = ["confirmed_goal", "false_positive"].includes(clip.reviewStatus) ? clip.reviewStatus : undefined;
  const aiStart = Number.isFinite(clip.aiStart) ? Number(clip.aiStart) : undefined;
  const aiDuration = Number.isFinite(clip.aiDuration) ? Number(clip.aiDuration) : undefined;
  if ((aiStart !== undefined && aiStart < 0) || (aiDuration !== undefined && aiDuration < 0.2)) throw new Error("AI 推荐片段时间无效");
  if (sourceDuration > 0 && aiStart !== undefined && aiDuration !== undefined && aiStart + aiDuration > sourceDuration + 0.01) throw new Error("AI 推荐片段超出视频时长");
  // 预估进球区间是可选的展示辅助字段；缺失或损坏时丢弃并回退单点，不影响项目加载。
  const goalInterval = sanitizeGoalInterval(clip.goalInterval, sourceDuration);
  return {
    id,
    name: typeof clip.name === "string" && clip.name ? clip.name : "未命名片段",
    start, duration,
    time: typeof clip.time === "string" ? clip.time : "",
    confidence: source === "manual" ? (clip.confidence === "高可信进球" || clip.confidence === "等待确认" ? clip.confidence : undefined) : (clip.confidence === "高可信进球" ? "高可信进球" : "等待确认"),
    selected: reviewStatus === "false_positive" || Boolean(clip.isDeleted) ? false : Boolean(clip.selected),
    source,
    eventTime: Number.isFinite(clip.eventTime) ? Number(clip.eventTime) : undefined,
    aiStart,
    aiDuration,
    thumbnailTime: Number.isFinite(clip.thumbnailTime) ? Number(clip.thumbnailTime) : undefined,
    reviewStatus,
    reviewReason: typeof clip.reviewReason === "string" ? clip.reviewReason : undefined,
    eventConfidence: Number.isFinite(clip.eventConfidence) ? Math.max(0, Math.min(1, Number(clip.eventConfidence))) : undefined,
    goalInterval,
    goalIntervalFailure: !goalInterval
      ? (typeof clip.goalIntervalFailure === "string" && clip.goalIntervalFailure ? clip.goalIntervalFailure : (clip.goalInterval ? "证据区间无效" : undefined))
      : undefined,
    needsReconfirmation: Boolean(clip.needsReconfirmation),
    isDeleted: Boolean(clip.isDeleted),
    candidateStableId: typeof clip.candidateStableId === "string" && clip.candidateStableId ? clip.candidateStableId : undefined,
    missedGoal: Boolean(clip.missedGoal),
    // 调试模式漏检闭环（D-9）：手动添加片段创建时生成并持久化的独立反馈身份，不随 start/duration 调整变化，
    // 据此生成稳定的反馈快照 id，避免调整范围后重复提交。
    feedbackIdentity: typeof clip.feedbackIdentity === "string" && clip.feedbackIdentity ? clip.feedbackIdentity : undefined,
  };
}

function normalizeManualConflict(conflict) {
  if (!conflict || typeof conflict !== "object") return null;
  const manualClipId = (typeof conflict.manualClipId === "string" || Number.isFinite(conflict.manualClipId)) ? conflict.manualClipId : undefined;
  const automaticClipId = (typeof conflict.automaticClipId === "string" || Number.isFinite(conflict.automaticClipId)) ? conflict.automaticClipId : undefined;
  const overlapStart = finiteNumber(conflict.overlapStart, NaN);
  const overlapEnd = finiteNumber(conflict.overlapEnd, NaN);
  if (manualClipId === undefined || automaticClipId === undefined) return null;
  if (!Number.isFinite(overlapStart) || !Number.isFinite(overlapEnd) || overlapEnd <= overlapStart) return null;
  return { manualClipId, automaticClipId, overlapStart: Number(overlapStart.toFixed(3)), overlapEnd: Number(overlapEnd.toFixed(3)) };
}

function normalizeReview(review) {
  if (!review || typeof review.videoPath !== "string" || !path.isAbsolute(review.videoPath)) return null;
  if (!Number.isFinite(review.eventTime) || !["automatic", "manual-ball"].includes(review.source)) return null;
  if (!["confirmed_goal", "false_positive"].includes(review.status)) return null;
  if (review.status === "false_positive" && !review.reason) return null;
  const normalized = {
    videoPath: review.videoPath,
    eventTime: Number(review.eventTime), source: review.source, status: review.status,
    reason: review.status === "false_positive" ? review.reason : undefined,
    ...(typeof review.candidateId === "string" && review.candidateId ? { candidateId: review.candidateId } : {}),
    ...(typeof review.projectId === "string" && review.projectId ? { projectId: review.projectId } : {}),
    updatedAt: typeof review.updatedAt === "string" ? review.updatedAt : new Date(0).toISOString(),
  };
  return normalized;
}

function normalizeHoopCandidate(candidate, index) {
  if (!candidate || typeof candidate !== "object") return null;
  const region = normalizeRegion(candidate.region, "篮筐候选区域");
  if (!region) return null;
  const normalized = {
    id: typeof candidate.id === "string" && candidate.id ? candidate.id : `hoop-${index + 1}`,
    region,
    confidence: Math.max(0, Math.min(1, finiteNumber(candidate.confidence))),
    supportFrames: Math.max(1, Math.round(finiteNumber(candidate.supportFrames, 1))),
  };
  return normalized;
}

function normalizeProjectState(project, { touch = false } = {}) {
  if (!project || project.schemaVersion !== SCHEMA_VERSION) throw new Error("不支持的项目文件版本");
  const id = assertProjectId(project.id);
  const sourceVideo = normalizeVideoReference(project.sourceVideo);
  const now = new Date().toISOString();
  const createdAt = typeof project.createdAt === "string" ? project.createdAt : now;
  const updatedAt = touch ? now : typeof project.updatedAt === "string" ? project.updatedAt : createdAt;
  const duration = sourceVideo?.duration || 0;
  const currentClips = Array.isArray(project.clips) ? project.clips.map((clip) => normalizeClip(clip, duration)) : [];
  // Migrate the former recycle-bin structure into inline soft-deleted list entries.
  const legacyDeletedClips = Array.isArray(project.deletedClips) ? project.deletedClips.map((clip) => ({ ...normalizeClip(clip, duration), isDeleted: true, selected: false })) : [];
  const currentClipIds = new Set(currentClips.map((clip) => String(clip.id)));
  const clips = [...currentClips, ...legacyDeletedClips.filter((clip) => !currentClipIds.has(String(clip.id)))];
  const deletedClips = [];
  const allClipIds = new Set(clips.map((clip) => String(clip.id)));
  const pendingManualConflicts = Array.isArray(project.pendingManualConflicts)
    ? project.pendingManualConflicts.map(normalizeManualConflict).filter(Boolean)
      .filter((conflict) => allClipIds.has(String(conflict.manualClipId)) && allClipIds.has(String(conflict.automaticClipId)))
    : [];
  const activeClipId = clips.some((clip) => clip.id === project.activeClipId) ? project.activeClipId : null;
  const candidateReviews = Array.isArray(project.candidateReviews) ? project.candidateReviews.map(normalizeReview).filter(Boolean) : [];
  const hoopCandidates = Array.isArray(project.hoopCandidates) ? project.hoopCandidates.map(normalizeHoopCandidate).filter(Boolean).slice(0, 2) : [];
  const normalized = {
    schemaVersion: SCHEMA_VERSION,
    id,
    name: typeof project.name === "string" && project.name.trim() ? project.name.trim().slice(0, 160) : sourceVideo?.name?.replace(/\.[^.]+$/, "") || "新建篮球剪辑",
    createdAt, updatedAt, sourceVideo,
    hoopRegion: normalizeRegion(project.hoopRegion, "篮筐区域"), hoopCandidates,
    regionConfirmed: Boolean(project.regionConfirmed && project.hoopRegion),
    ballMark: normalizeBallMark(project.ballMark, duration),
    clips, deletedClips, activeClipId, pendingManualConflicts,
    detectionResult: project.detectionResult && typeof project.detectionResult === "object" ? project.detectionResult : null,
    ballTrackingResult: project.ballTrackingResult && typeof project.ballTrackingResult === "object" ? project.ballTrackingResult : null,
    candidateReviews,
    view: {
      playheadSeconds: Math.max(0, Math.min(duration || Number.MAX_SAFE_INTEGER, finiteNumber(project.view?.committedPlaybackTime, finiteNumber(project.view?.playheadSeconds)))),
      committedPlaybackTime: Math.max(0, Math.min(duration || Number.MAX_SAFE_INTEGER, finiteNumber(project.view?.committedPlaybackTime, finiteNumber(project.view?.playheadSeconds)))),
      timelineZoom: [1, 2, 4].includes(project.view?.timelineZoom) ? project.view.timelineZoom : 1,
      timelineScrollLeft: Math.max(0, finiteNumber(project.view?.timelineScrollLeft)),
      showFullTimeline: project.view?.showFullTimeline !== false,
      timelineVisibleSeconds: Math.max(2, Math.min(6, finiteNumber(project.view?.timelineVisibleSeconds, 6))),
      rightPanelCollapsed: Boolean(project.view?.rightPanelCollapsed),
      muted: Boolean(project.view?.muted),
    },
    export: {
      directory: typeof project.export?.directory === "string" && path.isAbsolute(project.export.directory) ? project.export.directory : null,
      quality: ["original", "1080p", "720p", "540p"].includes(project.export?.quality) ? project.export.quality : "720p",
      mode: ["combined", "individual"].includes(project.export?.mode) ? project.export.mode : "combined",
      includeAudio: project.export?.includeAudio !== false,
    },
    settings: { performanceMode: ["节能", "均衡", "高性能"].includes(project.settings?.performanceMode) ? project.settings.performanceMode : "均衡" },
  };
  normalized.setup = normalizeSetupState({ ...normalized, setup: project.setup }, sourceVideo);
  return normalized;
}

function createProjectState(video) {
  const sourceVideo = normalizeVideoReference(video);
  const now = new Date().toISOString();
  return normalizeProjectState({
    schemaVersion: SCHEMA_VERSION, id: crypto.randomUUID(),
    name: sourceVideo.name.replace(/\.[^.]+$/, ""), createdAt: now, updatedAt: now, sourceVideo,
    hoopRegion: null, hoopCandidates: [], regionConfirmed: false, ballMark: null, clips: [], deletedClips: [], activeClipId: null,
    detectionResult: null, ballTrackingResult: null, candidateReviews: [],
    setup: { activePanel: "source-preview", ballValidation: null, resultsStale: false },
    view: { playheadSeconds: 0, committedPlaybackTime: 0, timelineZoom: 1, timelineScrollLeft: 0, showFullTimeline: true, timelineVisibleSeconds: 6, rightPanelCollapsed: false, muted: false },
    export: { directory: null, quality: "720p", mode: "combined", includeAudio: true }, settings: { performanceMode: "均衡" },
  });
}

function readIndex(userDataPath) {
  const value = readJson(indexPath(userDataPath), { schemaVersion: SCHEMA_VERSION, recent: [] });
  if (!value || value.schemaVersion !== SCHEMA_VERSION || !Array.isArray(value.recent)) return [];
  return value.recent.filter((item) => item && PROJECT_ID_PATTERN.test(item.id));
}

function projectSummary(project) {
  return {
    id: project.id, name: project.name, updatedAt: project.updatedAt,
    videoName: project.sourceVideo?.name || null, sourcePath: project.sourceVideo?.path || null,
  };
}

function writeCurrentIndex(userDataPath, project) {
  const summary = projectSummary(project);
  const recent = [summary].slice(0, MAX_CURRENT_PROJECTS);
  atomicWriteJson(indexPath(userDataPath), { schemaVersion: SCHEMA_VERSION, recent });
}

function saveProject(userDataPath, project) {
  const previousCurrentId = readIndex(userDataPath)[0]?.id;
  const normalized = normalizeProjectState(project, { touch: true });
  atomicWriteJson(projectPath(userDataPath, normalized.id), normalized);
  writeCurrentIndex(userDataPath, normalized);
  if (previousCurrentId && previousCurrentId !== normalized.id) {
    fs.rmSync(projectPath(userDataPath, previousCurrentId), { force: true });
  }
  return normalized;
}

function loadProject(userDataPath, projectId) {
  const filePath = projectPath(userDataPath, projectId);
  let value;
  try {
    value = readJson(filePath, null);
  } catch {
    throw new Error("当前项目文件已损坏，原文件已保留");
  }
  if (!value) throw new Error("项目文件不存在");
  try {
    return normalizeProjectState(value);
  } catch (error) {
    throw new Error(`无法读取项目：${error.message}`);
  }
}

function listCurrentProjects(userDataPath) {
  return readIndex(userDataPath).slice(0, MAX_CURRENT_PROJECTS).map((item) => ({
    ...item,
    sourceStatus: !item.sourcePath ? "empty" : fs.existsSync(item.sourcePath) ? "available" : "missing",
  }));
}

function loadCurrentProject(userDataPath) {
  const recent = readIndex(userDataPath);
  if (!recent.length) return null;
  return loadProject(userDataPath, recent[0].id);
}

function compareVideoReferences(original, replacement) {
  const before = normalizeVideoReference(original);
  const after = normalizeVideoReference(replacement);
  const differences = [];
  if (Math.abs(before.duration - after.duration) > 1) differences.push({ field: "duration", before: before.duration, after: after.duration });
  if (before.width !== after.width || before.height !== after.height) differences.push({ field: "resolution", before: `${before.width}×${before.height}`, after: `${after.width}×${after.height}` });
  if (before.size > 0 && after.size > 0 && before.size !== after.size) differences.push({ field: "size", before: before.size, after: after.size });
  return { differences, requiresConfirmation: differences.length > 0 };
}

function clampProjectToVideo(project, replacement) {
  const duration = replacement.duration;
  const clampClip = (clip) => {
    const start = Math.max(0, Math.min(clip.start, duration - 0.2));
    const clipDuration = Math.max(0.2, Math.min(clip.duration, duration - start));
    const aiStart = clip.aiStart === undefined ? undefined : Math.max(0, Math.min(clip.aiStart, duration - 0.2));
    const aiDuration = aiStart === undefined || clip.aiDuration === undefined ? undefined : Math.max(0.2, Math.min(clip.aiDuration, duration - aiStart));
    return { ...clip, start: Number(start.toFixed(3)), duration: Number(clipDuration.toFixed(3)), aiStart, aiDuration, thumbnailTime: clip.thumbnailTime === undefined ? undefined : Math.min(clip.thumbnailTime, duration) };
  };
  const clips = project.clips.filter(() => duration >= 0.2).map(clampClip);
  const deletedClips = (project.deletedClips || []).filter(() => duration >= 0.2).map(clampClip);
  const activeClipId = clips.some((clip) => clip.id === project.activeClipId) ? project.activeClipId : clips[0]?.id ?? null;
  return {
    ...project,
    sourceVideo: replacement,
    clips, deletedClips, activeClipId,
    hoopCandidates: [], detectionResult: null, ballTrackingResult: null,
    ballMark: project.ballMark ? { ...project.ballMark, time: Math.min(project.ballMark.time, duration) } : null,
    candidateReviews: project.candidateReviews.filter((review) => review.eventTime <= duration),
    view: { ...project.view, playheadSeconds: Math.min(project.view.playheadSeconds, duration) },
    setup: { activePanel: "source-preview", ballValidation: null, resultsStale: false },
  };
}

function replaceProjectVideo(userDataPath, projectId, replacementVideo, allowMismatch = false) {
  const project = loadProject(userDataPath, projectId);
  if (!project.sourceVideo) throw new Error("当前项目没有可重新定位的视频");
  const replacement = normalizeVideoReference(replacementVideo);
  const comparison = compareVideoReferences(project.sourceVideo, replacement);
  if (comparison.requiresConfirmation && !allowMismatch) return { project, comparison, saved: false };
  const next = comparison.requiresConfirmation
    ? clampProjectToVideo(project, replacement)
    : { ...project, sourceVideo: replacement };
  return { project: saveProject(userDataPath, next), comparison, saved: true };
}

function clearProjectVideo(userDataPath, projectId) {
  const project = loadProject(userDataPath, projectId);
  return saveProject(userDataPath, {
    ...project, sourceVideo: null, hoopRegion: null, hoopCandidates: [], regionConfirmed: false, ballMark: null,
    clips: [], deletedClips: [], activeClipId: null, detectionResult: null, ballTrackingResult: null, candidateReviews: [],
    setup: { activePanel: "source-preview", ballValidation: null, resultsStale: false },
    view: { ...project.view, playheadSeconds: 0, timelineZoom: 1, timelineScrollLeft: 0 },
  });
}

/**
 * 打开项目时的非破坏迁移（阻塞项 2 / 3）。
 *
 * - 视频身份 v2 惰性回填：旧项目（缺 fingerprintV2 / 显示几何）在重新探测到视频后，
 *   把 v2 字段写回「当前项目」的 sourceVideo，并补 fingerprintVersion="v2"。
 *   不删除旧 fingerprint（作为只读 alias 保留），不批量改写其他项目，不吸收任何外部复核。
 * - 显式保留 candidateReviews 原样，绝不自动合并 candidate-reviews.json（阻塞项 3 的清晰遗留：
 *   历史复核只能由未来的显式导入动作进入，且默认无训练资格）。
 *
 * 仅在确实缺字段时才返回新对象，便于调用方判断是否要重新保存当前项目。
 */
function migrateProjectOnLoad(project, video) {
  if (!project || !project.sourceVideo || !video) return project;
  const stored = project.sourceVideo;
  const probeHasV2 = typeof video.fingerprintV2 === "string" && video.fingerprintV2;
  // 仅当重新探测确实提供了某字段、而当前项目缺失（或 v2 不一致）时才回填；
  // probe 未提供（如探测异常返回空对象）绝不误判为「需回填」，避免无谓重写。
  const needV2 = (probeHasV2 && stored.fingerprintV2 !== video.fingerprintV2)
    || (video.rotation !== undefined && stored.rotation === undefined)
    || (video.sampleAspectRatio !== undefined && stored.sampleAspectRatio === undefined)
    || (video.displayAspectRatio !== undefined && stored.displayAspectRatio === undefined);
  if (!needV2) return project;
  const backfilled = {
    ...stored,
    fingerprintV2: video.fingerprintV2 ?? stored.fingerprintV2,
    rotation: video.rotation ?? stored.rotation,
    sampleAspectRatio: video.sampleAspectRatio ?? stored.sampleAspectRatio,
    displayAspectRatio: video.displayAspectRatio ?? stored.displayAspectRatio,
    fingerprintVersion: video.fingerprintV2 ? "v2" : (stored.fingerprintVersion ?? (stored.fingerprint ? "v1" : undefined)),
  };
  return { ...project, sourceVideo: backfilled };
}

function mergeCandidateReviews(projectReviews, legacyReviews) {
  const merged = new Map();
  for (const review of [...(projectReviews || []), ...(legacyReviews || [])]) {
    const normalized = normalizeReview(review);
    if (!normalized) continue;
    const key = `${normalized.videoPath}\n${normalized.source}\n${normalized.eventTime.toFixed(3)}`;
    const previous = merged.get(key);
    if (!previous || normalized.updatedAt > previous.updatedAt) merged.set(key, normalized);
  }
  return [...merged.values()];
}

module.exports = {
  SCHEMA_VERSION, MAX_CURRENT_PROJECTS, atomicWriteJson, normalizeProjectState, normalizeVideoReference,
  createProjectState, saveProject, loadProject, listCurrentProjects, loadCurrentProject,
  compareVideoReferences, replaceProjectVideo, clearProjectVideo, mergeCandidateReviews, migrateProjectOnLoad, candidateClipRange,
};
