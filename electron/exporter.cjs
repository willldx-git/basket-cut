const path = require("node:path");
const { validateFinalClipRanges } = require("./clip-rules.cjs");

const EXPORT_QUALITIES = new Set(["original", "1080p", "720p", "540p"]);
const EXPORT_MODES = new Set(["combined", "individual"]);
const CONFLICT_POLICIES = new Set(["rename", "overwrite"]);

function finiteNumber(value, fallback = NaN) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function sanitizeBaseName(value) {
  const normalized = String(value || "BasketCut")
    .trim()
    .replace(/\.[^.]+$/, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .slice(0, 80);
  return normalized || "BasketCut";
}

function normalizeExportRequest(payload, sourceDuration = 0) {
  if (!payload || typeof payload !== "object") throw new Error("导出参数无效");
  if (typeof payload.sourcePath !== "string" || !path.isAbsolute(payload.sourcePath)) throw new Error("原视频路径无效");
  if (typeof payload.outputDirectory !== "string" || !path.isAbsolute(payload.outputDirectory)) throw new Error("导出目录无效");
  if (!Array.isArray(payload.clips) || payload.clips.length === 0) throw new Error("没有选择可导出的片段");
  const clips = payload.clips.map((clip, index) => {
    const start = finiteNumber(clip?.start);
    const duration = finiteNumber(clip?.duration);
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration < 0.2) throw new Error(`第 ${index + 1} 个导出片段时间无效`);
    if (sourceDuration > 0 && start + duration > sourceDuration + 0.01) throw new Error(`第 ${index + 1} 个导出片段超出视频时长`);
    return { id: typeof clip.id === "string" || Number.isFinite(clip.id) ? clip.id : index + 1, name: sanitizeBaseName(clip.name || `进球片段 ${index + 1}`), start, duration };
  });
  const finalClips = validateFinalClipRanges(clips);
  return {
    projectId: typeof payload.projectId === "string" ? payload.projectId : null,
    sourcePath: payload.sourcePath,
    outputDirectory: payload.outputDirectory,
    clips: finalClips,
    quality: EXPORT_QUALITIES.has(payload.quality) ? payload.quality : "720p",
    mode: EXPORT_MODES.has(payload.mode) ? payload.mode : "combined",
    includeAudio: payload.includeAudio !== false,
    conflictPolicy: CONFLICT_POLICIES.has(payload.conflictPolicy) ? payload.conflictPolicy : "rename",
    baseName: sanitizeBaseName(payload.baseName),
  };
}

function baseOutputPaths(request) {
  if (request.mode === "combined") return [path.join(request.outputDirectory, `${request.baseName}-进球集锦.mp4`)];
  const digits = Math.max(2, String(request.clips.length).length);
  return request.clips.map((clip, index) => path.join(request.outputDirectory, `${request.baseName}-${String(index + 1).padStart(digits, "0")}-${clip.name}.mp4`));
}

function availablePath(filePath, exists) {
  if (!exists(filePath)) return filePath;
  const extension = path.extname(filePath);
  const stem = filePath.slice(0, -extension.length);
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${stem} (${index})${extension}`;
    if (!exists(candidate)) return candidate;
  }
  throw new Error("无法为导出文件生成可用名称");
}

function buildOutputPlan(request, exists = () => false) {
  const proposed = baseOutputPaths(request);
  const conflicts = proposed.filter((filePath) => exists(filePath));
  const reserved = new Set();
  const outputPaths = request.conflictPolicy === "rename" ? proposed.map((filePath) => {
    const selected = availablePath(filePath, (candidate) => exists(candidate) || reserved.has(candidate));
    reserved.add(selected);
    return selected;
  }) : proposed;
  return { proposedPaths: proposed, outputPaths, conflicts };
}

function estimateExportBytes({ clips, quality, includeAudio, width = 1280, height = 720, fps = 25 }) {
  const duration = clips.reduce((sum, clip) => sum + finiteNumber(clip.duration, 0), 0);
  const sourcePixels = Math.max(1, finiteNumber(width, 1280) * finiteNumber(height, 720));
  const targetHeight = quality === "1080p" ? 1080 : quality === "720p" ? 720 : quality === "540p" ? 540 : Math.max(360, finiteNumber(height, 720));
  const targetPixels = quality === "original" ? sourcePixels : Math.min(sourcePixels, sourcePixels * (targetHeight / Math.max(1, height)) ** 2);
  const pixelRate = targetPixels * Math.max(20, finiteNumber(fps, 25));
  const qualityFactor = quality === "original" ? 0.105 : quality === "1080p" ? 0.09 : quality === "720p" ? 0.075 : 0.06;
  const videoBitsPerSecond = Math.max(700_000, Math.min(18_000_000, pixelRate * qualityFactor));
  const audioBitsPerSecond = includeAudio ? 160_000 : 0;
  return Math.round((duration * (videoBitsPerSecond + audioBitsPerSecond)) / 8 * 1.08);
}

function qualitySettings(quality) {
  return {
    original: { scale: null, crf: "18" },
    "1080p": { scale: "scale=-2:'min(1080,ih)'", crf: "20" },
    "720p": { scale: "scale=-2:'min(720,ih)'", crf: "23" },
    "540p": { scale: "scale=-2:'min(540,ih)'", crf: "26" },
  }[quality] || { scale: "scale=-2:'min(720,ih)'", crf: "23" };
}

function buildClipTranscodeArgs({ sourcePath, outputPath, clip, quality, includeAudio }) {
  const duration = Math.max(0.2, finiteNumber(clip?.duration, 0.2));
  const settings = qualitySettings(quality);
  const args = [
    "-y", "-hide_banner", "-ss", String(clip.start), "-t", String(duration), "-i", sourcePath,
    "-map", "0:v:0", "-map", "0:a:0?",
  ];
  if (settings.scale) args.push("-vf", settings.scale);
  args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", settings.crf, "-pix_fmt", "yuv420p");
  if (includeAudio) args.push("-c:a", "aac", "-b:a", "160k");
  else args.push("-an");
  args.push("-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outputPath);
  return { args, duration };
}

module.exports = {
  EXPORT_QUALITIES, EXPORT_MODES, CONFLICT_POLICIES,
  sanitizeBaseName, normalizeExportRequest, buildOutputPlan, estimateExportBytes, qualitySettings, buildClipTranscodeArgs,
};
