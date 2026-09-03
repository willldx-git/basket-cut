/**
 * 手动添加进球片段 —— 范围规则（纯函数，供主进程与渲染层共用）。
 *
 * 本模块只做「数据规则」，不碰 DOM、不碰 I/O：
 *  - 有效占用判定（黄色自动候选 + 淡蓝色手动片段）
 *  - 灰色间隙计算
 *  - 重叠判断
 *  - 手动片段范围合法性校验（含「两端灰但中间跨片段」拒绝）
 *
 * 硬边界：不修改识别阈值、自动裁剪规则、影子过滤策略；只描述「哪些时间范围被占用」。
 */

const MIN_DURATION = 0.2; // 最短片段（秒）
const EPSILON = 0.001; // 帧精度 / 浮点容差（秒）

function finite(value, fallback = NaN) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function round(value) {
  return Number(Number(value).toFixed(3));
}

function endOf(clip) {
  return finite(clip.start) + finite(clip.duration);
}

/** 手动片段：source === "manual"。 */
function isManualClip(clip) {
  return Boolean(clip) && clip.source === "manual";
}

/** 自动候选：source === "automatic" 或 "manual-ball"（旧手动篮球候选归入自动流程）。 */
function isAutomaticClip(clip) {
  return Boolean(clip) && (clip.source === "automatic" || clip.source === "manual-ball");
}

/**
 * 有效占用：在时间轴上占一块有色区域、不能被新手动片段覆盖的片段。
 *  - 软删除（isDeleted）不占用
 *  - 自动候选被标记 false_positive（误报）后不占用
 */
function occupyingRanges(clips) {
  return (clips || [])
    .filter((clip) => !clip.isDeleted)
    .filter((clip) => isManualClip(clip) || (isAutomaticClip(clip) && clip.reviewStatus !== "false_positive"))
    .map((clip) => ({ start: finite(clip.start), end: endOf(clip), clip }))
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)
    .sort((a, b) => a.start - b.start);
}

/**
 * 灰色间隙：视频 [0, videoDuration] 内未被有效片段覆盖的连续区间。
 * 相邻/重叠的占用区间会先合并，避免数据异常时漏算。
 * 返回 [{ start, end, duration }]，按时间升序，duration 已 round。
 */
function computeGaps(clips, videoDuration) {
  const total = Math.max(0, finite(videoDuration, 0));
  const merged = [];
  for (const range of occupyingRanges(clips)) {
    const start = Math.max(0, range.start);
    const end = Math.min(total, range.end);
    if (end <= start) continue;
    const last = merged[merged.length - 1];
    if (last && start <= last.end + EPSILON) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  const gaps = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor + EPSILON) gaps.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < total - EPSILON) gaps.push({ start: cursor, end: total });
  return gaps.map((gap) => ({ start: round(gap.start), end: round(gap.end), duration: round(gap.end - gap.start) }));
}

/** 时间点是否落在某个灰色间隙内（含边界，按帧精度）。 */
function isPointInGap(time, clips, videoDuration) {
  const t = finite(time);
  if (!Number.isFinite(t)) return false;
  return computeGaps(clips, videoDuration).some((gap) => t >= gap.start - EPSILON && t <= gap.end + EPSILON);
}

/** 找出与 [start, end] 重叠的有效片段（紧贴不算重叠）。 */
function findOverlaps(start, end, clips) {
  const s = finite(start);
  const e = finite(end);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return [];
  return occupyingRanges(clips)
    .filter((range) => s < range.end - EPSILON && e > range.start + EPSILON)
    .map((range) => range.clip);
}

/**
 * 手动片段范围合法性校验。
 * 返回 { valid, reason?, overlaps? }。
 * 规则：在视频内、终点晚于起点、时长 >= 0.2 秒、整段在连续灰区内（不覆盖任何黄/蓝片段，两端灰但中间跨片段同样拒绝）。
 * 不静默修改用户范围；紧贴（start == 相邻片段 end 或 end == 相邻片段 start）视为不重叠。
 */
function validateManualRange(start, end, clips, videoDuration) {
  const s = round(finite(start));
  const e = round(finite(end));
  const total = finite(videoDuration, 0);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return { valid: false, reason: "起止时间无效" };
  if (s < -EPSILON || e > total + EPSILON) return { valid: false, reason: "超出视频范围" };
  if (e <= s + EPSILON) return { valid: false, reason: "终点需晚于起点" };
  if (e - s < MIN_DURATION - EPSILON) return { valid: false, reason: "时长过短（最短 0.2 秒）" };
  const overlaps = findOverlaps(s, e, clips);
  if (overlaps.length) return { valid: false, reason: "所选范围覆盖已有片段", overlaps };
  return { valid: true };
}

module.exports = {
  MIN_DURATION,
  EPSILON,
  isManualClip,
  isAutomaticClip,
  occupyingRanges,
  computeGaps,
  isPointInGap,
  findOverlaps,
  validateManualRange,
};
