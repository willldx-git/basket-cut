const crypto = require("node:crypto");

/**
 * 调试模式反馈闭环的身份与采样指纹工具（D-1 / D-2）。
 * 全部为纯函数，便于在测试中确定性复现，不依赖真实视频文件。
 */

/**
 * 三种候选来源并列：automatic = 检测候选，manual-ball = 手动篮球候选，manual = 手动添加片段（D-9 漏检载体）。
 * 与前端 resolveStableId 保持同一口径，否则同一片段前后端会算出两个不同的稳定 ID。
 */
function normalizeSource(source) {
  return source === "automatic" || source === "manual-ball" || source === "manual" ? source : "automatic";
}

function formatEventMs(eventTime) {
  const ms = Math.round(Number(eventTime) * 1000);
  if (!Number.isFinite(ms) || ms < 0) return "0";
  return String(ms);
}

function formatTrack(trackId) {
  if (trackId === undefined || trackId === null || !Number.isFinite(Number(trackId))) return "na";
  return String(Math.round(Number(trackId)));
}

/**
 * 确定性候选稳定 ID。规范：内容视频身份 + 候选来源 + 毫秒级事件时间 + 轨迹标识。
 * 不使用数组下标，重新识别后只要四项不变即可稳定复现，作为反馈快照的自然主键。
 */
function buildCandidateStableId({ videoIdentity, source, eventTime, trackId }) {
  const identity = typeof videoIdentity === "string" && videoIdentity ? videoIdentity : "unknown";
  return [identity, normalizeSource(source), formatEventMs(eventTime), formatTrack(trackId)].join(".");
}

/**
 * 内容采样指纹 v2：固定头/中/尾采样 + 文件大小，不含 mtimeMs。
 * 复制或移动文件（mtime 变化）后指纹不变，旧指纹保留为只读 alias。
 */
function contentFingerprintFromSamples({ size, head, mid, tail, salt = "v2" }) {
  const hash = crypto.createHash("sha256");
  hash.update(String(salt));
  hash.update(`:${Number.isFinite(Number(size)) ? Number(size) : 0}`);
  hash.update(`:${Buffer.isBuffer(head) ? head.toString("hex") : ""}`);
  hash.update(`:${Buffer.isBuffer(mid) ? mid.toString("hex") : ""}`);
  hash.update(`:${Buffer.isBuffer(tail) ? tail.toString("hex") : ""}`);
  return hash.digest("hex").slice(0, 24);
}

/**
 * 从 ffprobe/ffmpeg 文本解析旋转角度（度）。MOV 常带 rotate metadata。
 * 找不到时返回 0（竖直方向）。
 */
function parseRotation(ffmpegOutput) {
  if (typeof ffmpegOutput !== "string") return 0;
  const rotateMeta = ffmpegOutput.match(/rotate\s*:\s*(-?\d+)/);
  if (rotateMeta) return Number(rotateMeta[1]) % 360;
  const sideData = ffmpegOutput.match(/rotation of (-?\d+(?:\.\d+)?) degrees/);
  if (sideData) return Math.round(Number(sideData[1])) % 360;
  return 0;
}

/**
 * 解析采样宽高比(SAR)与显示宽高比(DAR)。DAR 用于真实显示坐标系，
 * 调试叠加层必须按显示尺寸绘制（D-3）。
 */
function parseAspectRatios(ffmpegOutput) {
  if (typeof ffmpegOutput !== "string") return { sampleAspectRatio: undefined, displayAspectRatio: undefined };
  const sarMatch = ffmpegOutput.match(/SAR\s+(\d+:\d+)/);
  const darMatch = ffmpegOutput.match(/DAR\s+(\d+(?:\.\d+)?:?\d*)/);
  const sarText = sarMatch ? sarMatch[1] : undefined;
  let dar;
  if (darMatch) {
    const raw = darMatch[1];
    if (raw.includes(":")) dar = raw;
    else dar = Number(raw).toFixed(4).replace(/\.?0+$/, "");
  }
  return { sampleAspectRatio: sarText, displayAspectRatio: dar };
}

function rectifyRotation(rotation) {
  const normalized = ((Number(rotation) || 0) % 360 + 360) % 360;
  return normalized === 0 ? 0 : normalized;
}

module.exports = {
  normalizeSource,
  formatEventMs,
  formatTrack,
  buildCandidateStableId,
  contentFingerprintFromSamples,
  parseRotation,
  parseAspectRatios,
  rectifyRotation,
};
