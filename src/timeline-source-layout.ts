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
export function clampVisibleSeconds(requested: number, videoDuration: number): number {
  const duration = Math.max(0, Number.isFinite(videoDuration) ? videoDuration : 0);
  const min = Math.min(MIN_VISIBLE_SECONDS, duration);
  const max = Math.min(MAX_VISIBLE_SECONDS, duration);
  return clamp(requested, min, max);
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
