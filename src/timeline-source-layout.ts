/**
 * 原视频时间轴 —— 布局与缩放纯函数（供 React 渲染层使用，无副作用）。
 *
 * 视口模型：原视频时间轴以「绝对时间」为横轴，视口由
 *   { scrollLeft, visibleSeconds } 描述（scrollLeft = 视口左缘对应的原视频绝对时间）。
 * 与片段编辑轴（2–6 秒、showFullTimeline 语义）互相独立，分别持久化。
 */

export const MIN_VISIBLE_SECONDS = 2;
export const MAX_VISIBLE_SECONDS = 300;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * 可视时长合法范围：[min(2, duration), min(300, duration)]。
 * 源视频不足 2 秒时显示实际长度；超过 300 秒时上限 300 秒。
 */
export function clampVisibleSeconds(requested: number, videoDuration: number, minOverride?: number, maxOverride?: number): number {
  const duration = Math.max(0, Number.isFinite(videoDuration) ? videoDuration : 0);
  const min = Math.min(minOverride ?? MIN_VISIBLE_SECONDS, duration);
  const rawMax = Math.min(maxOverride ?? MAX_VISIBLE_SECONDS, MAX_VISIBLE_SECONDS, duration);
  return clamp(requested, min, Math.max(min, rawMax));
}

/** 横向滚动偏移合法范围：[0, max(0, duration - visibleSeconds)]，不能滚出边界。 */
export function clampScrollLeft(requested: number, visibleSeconds: number, videoDuration: number): number {
  const maxScroll = Math.max(0, videoDuration - visibleSeconds);
  return clamp(requested, 0, maxScroll);
}

/** 默认视口：从头显示 min(视频时长, 300 秒)。 */
export function defaultSourceViewport(videoDuration: number): { visibleSeconds: number; scrollLeft: number } {
  return {
    visibleSeconds: clampVisibleSeconds(videoDuration, videoDuration),
    scrollLeft: 0,
  };
}

/**
 * 缩放视口，围绕锚点时间（鼠标所在绝对时间）保持其相对位置不变。
 * factor > 1 放大（可视时长变小），factor < 1 缩小。
 * anchorTime 为 null（无有效鼠标位置）时围绕视口中心缩放。
 * 返回新的 { visibleSeconds, scrollLeft }，两者均已 clamp，固定起点不会被改变（缩放只改视口，不改片段数据）。
 */
export function zoomViewport(
  current: { visibleSeconds: number; scrollLeft: number },
  videoDuration: number,
  factor: number,
  anchorTime: number | null,
): { visibleSeconds: number; scrollLeft: number } {
  const currentVisible = clampVisibleSeconds(current.visibleSeconds, videoDuration);
  const currentScroll = clampScrollLeft(current.scrollLeft, currentVisible, videoDuration);

  const anchor = Number.isFinite(anchorTime as number | null)
    ? clamp(anchorTime as number, 0, videoDuration)
    : currentScroll + currentVisible / 2;
  const ratio = currentVisible <= 0 ? 0.5 : clamp((anchor - currentScroll) / currentVisible, 0, 1);

  const nextVisible = clampVisibleSeconds(currentVisible / factor, videoDuration);
  const nextScroll = clampScrollLeft(anchor - ratio * nextVisible, nextVisible, videoDuration);
  return { visibleSeconds: nextVisible, scrollLeft: nextScroll };
}

/** 绝对时间 → 视口内像素横坐标（容器宽度 containerWidth）。 */
export function timeToX(time: number, scrollLeft: number, visibleSeconds: number, containerWidth: number): number {
  const span = Math.max(visibleSeconds, 0.001);
  return ((time - scrollLeft) / span) * containerWidth;
}

/** 视口内像素横坐标 → 绝对时间。 */
export function xToTime(x: number, scrollLeft: number, visibleSeconds: number, containerWidth: number): number {
  const span = Math.max(visibleSeconds, 0.001);
  const width = Math.max(containerWidth, 0.001);
  return scrollLeft + (x / width) * span;
}

/** 原视频时间轴三色分块类型：黄色自动候选、淡蓝手动片段、灰色未选入区域。 */
export type SourceBlockKind = "automatic" | "manual" | "gap";

export interface SourceBlock {
  kind: SourceBlockKind;
  start: number;
  duration: number;
  /** 片段块对应的 clip id（gap 块无）。 */
  clipId?: number | string;
  /** 片段块名称（gap 块无）。 */
  name?: string;
}

const SOURCE_EPSILON = 0.001;

/**
 * 把片段列表映射成覆盖 [0, videoDuration] 的三色分块，无重叠、无缝隙。
 *  - automatic：source 为 automatic/manual-ball 且非 false_positive、非软删除 → 黄色
 *  - manual：source 为 manual 且非软删除 → 淡蓝色
 *  - gap：其余 → 灰色
 * 重叠的占用区间会合并（避免数据异常时漏算）；贴齐（首尾相接、gap=0）的区间
 * 不合并、保留独立块 —— 否则两个片段贴齐后会被画成一段，名字/把手消失，
 * 视觉上像「两段视频合并」。gap 块仍由下方循环按 cursor 补齐，无缝隙。
 */
export function buildSourceBlocks(clips: ProjectClipLike[], videoDuration: number): SourceBlock[] {
  const duration = Math.max(0, Number.isFinite(videoDuration) ? videoDuration : 0);
  const occupied = clips
    .filter((clip) => !clip.isDeleted)
    .filter((clip) => clip.source === "manual" || ((clip.source === "automatic" || clip.source === "manual-ball") && clip.reviewStatus !== "false_positive"))
    .map((clip) => ({
      kind: clip.source === "manual" ? "manual" as const : "automatic" as const,
      start: clip.start,
      end: clip.start + clip.duration,
      clipId: clip.id,
      name: clip.name,
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start);

  const merged: Array<{ kind: "automatic" | "manual"; start: number; end: number; clipId?: number | string; name?: string }> = [];
  for (const range of occupied) {
    const last = merged[merged.length - 1];
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }

  const blocks: SourceBlock[] = [];
  let cursor = 0;
  for (const range of merged) {
    const start = Math.max(0, range.start);
    const end = Math.min(duration, range.end);
    if (start > cursor + SOURCE_EPSILON) blocks.push({ kind: "gap", start: cursor, duration: start - cursor });
    if (end > start) blocks.push({ kind: range.kind, start, duration: end - start, clipId: range.clipId, name: range.name });
    cursor = Math.max(cursor, end);
  }
  if (cursor < duration - SOURCE_EPSILON) blocks.push({ kind: "gap", start: cursor, duration: duration - cursor });
  return blocks;
}

/**
 * 只返回视口 [scrollLeft, scrollLeft + visibleSeconds] 附近（含前后 bufferSeconds 缓冲）的分块。
 * 长视频只渲染可视范围及必要缓冲，避免超大 DOM 轨道。
 */
export function visibleSourceBlocks(blocks: SourceBlock[], scrollLeft: number, visibleSeconds: number, bufferSeconds = 60): SourceBlock[] {
  const start = scrollLeft - bufferSeconds;
  const end = scrollLeft + visibleSeconds + bufferSeconds;
  return blocks.filter((block) => block.start + block.duration > start && block.start < end);
}

/** buildSourceBlocks 可接受的片段最小字段集（避免引入完整 ProjectClip 类型依赖）。 */
export interface ProjectClipLike {
  id: number | string;
  name: string;
  start: number;
  duration: number;
  source?: "manual" | "automatic" | "manual-ball";
  reviewStatus?: "confirmed_goal" | "false_positive";
  isDeleted?: boolean;
}

/**
 * 「有效占用」片段：在时间轴上真正占一块有色区域、会挡住邻居拖动的片段。
 *
 * 口径必须与两处权威定义完全一致，任何一处单独改都会产生「隐形墙」
 * （看得见的空白拖不过去）或「穿模」（拖进看不见的片段里）：
 *  1. 渲染侧：buildSourceBlocks 的三色分块（误报不被渲染）
 *  2. 后端侧：electron/manual-clip-rules.cjs 的 occupyingRanges（落盘校验）
 *
 * 规则：软删除不占用；自动候选（automatic / manual-ball）被标记 false_positive 后不占用；
 * 手动片段（manual）始终占用。返回按 start 升序排序的新数组。
 */
export function occupyingSourceClips<T extends ProjectClipLike>(clips: T[]): T[] {
  return clips
    .filter((clip) => !clip.isDeleted)
    .filter((clip) => clip.source === "manual" || ((clip.source === "automatic" || clip.source === "manual-ball") && clip.reviewStatus !== "false_positive"))
    .filter((clip) => Number.isFinite(clip.start) && Number.isFinite(clip.duration) && clip.duration > 0)
    .sort((a, b) => a.start - b.start);
}
