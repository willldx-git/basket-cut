/**
 * 调试叠加层坐标映射（阻塞项 1）。
 *
 * 坐标约定：
 * - 检测框、篮筐区域、篮球标记一律是**原视频归一化 0~1**，横轴向右、纵轴向下，
 *   原点在编码画面左上角（未经 rotation 校正的坐标系，与 ffmpeg 抽帧输出一致）。
 * - 页面上的 <video> 由浏览器播放，会应用 rotation metadata，显示的是**已校正画面**。
 *   因此归一化矩形必须先做旋转变换，再映射进显示内容框，否则叠加层整体错位。
 * - 叠加层一律按「视频实际显示内容框」定位，不使用容器尺寸，
 *   否则 letterbox 黑边区域会被当成画面，框会画到黑边上。
 *
 * 全部为纯函数，不依赖 DOM 与真实视频文件，便于确定性测试。
 */

export type NormalizedRect = { x: number; y: number; width: number; height: number };
export type ContentBox = { left: number; top: number; width: number; height: number };
export type OverlayPoint = { x: number; y: number; time?: number; confidence?: number; trackId?: number };

export interface DisplayGeometryInput {
  videoWidth?: number;
  videoHeight?: number;
  rotation?: number | null;
  sampleAspectRatio?: string | null;
  displayAspectRatio?: string | null;
}

export interface ContentBoxInput extends DisplayGeometryInput {
  containerWidth: number;
  containerHeight: number;
}

/** 轨迹断段阈值：相邻证据点时间跨度超过它就另起一段，不跨空洞连线伪造连续轨迹。 */
export const TRACK_GAP_SECONDS = 0.5;

/** rotation 归一到 0/90/180/270 四档，其余角度（含 45° 等非法值）按 0 处理。 */
export function normalizeRotation(rotation?: number | null): number {
  const value = Number(rotation);
  if (!Number.isFinite(value)) return 0;
  const normalized = ((Math.round(value) % 360) + 360) % 360;
  if (normalized < 45 || normalized >= 315) return 0;
  if (normalized < 135) return 90;
  if (normalized < 225) return 180;
  return 270;
}

/** 解析 "16:9" 或 "1.7778" 形式的宽高比，非法返回 null。 */
export function parseAspectRatio(value?: string | null): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const pair = text.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
  const ratio = pair ? Number(pair[1]) / Number(pair[2]) : Number(text);
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  return ratio;
}

/**
 * 视频在显示时的有效宽高比。
 * 优先级：DAR（已是显示宽高比） > 编码宽高 × SAR > 编码宽高。
 * rotation 为 90/270 时宽高互换。
 */
export function effectiveDisplayAspect({
  videoWidth, videoHeight, rotation = 0, sampleAspectRatio, displayAspectRatio,
}: DisplayGeometryInput): number | null {
  const width = Number(videoWidth);
  const height = Number(videoHeight);
  if (!(width > 0) || !(height > 0)) return null;
  const dar = parseAspectRatio(displayAspectRatio);
  const sar = parseAspectRatio(sampleAspectRatio);
  const base = dar ?? (sar ? (width * sar) / height : width / height);
  if (!Number.isFinite(base) || base <= 0) return null;
  const turned = normalizeRotation(rotation);
  return turned === 90 || turned === 270 ? 1 / base : base;
}

/**
 * 视频在容器内的实际显示内容框（object-fit: contain 的等价计算）。
 * 容器或视频尺寸无效时返回 null，让调用方直接不渲染叠加层，而不是画到错误位置。
 */
export function contentBoxFor({
  containerWidth, containerHeight, videoWidth, videoHeight, rotation, sampleAspectRatio, displayAspectRatio,
}: ContentBoxInput): ContentBox | null {
  const cw = Number(containerWidth);
  const ch = Number(containerHeight);
  if (!(cw > 0) || !(ch > 0)) return null;
  const aspect = effectiveDisplayAspect({ videoWidth, videoHeight, rotation, sampleAspectRatio, displayAspectRatio });
  if (!aspect) return null;
  if (ch * aspect <= cw) {
    const width = ch * aspect;
    return { left: (cw - width) / 2, top: 0, width, height: ch };
  }
  const height = cw / aspect;
  return { left: 0, top: (ch - height) / 2, width: cw, height };
}

/**
 * 把编码坐标系的归一化矩形旋转到显示坐标系。
 *
 * 方向约定：这里消费的是 ffprobe display matrix 报告的 rotation。真实 Electron/Chromium
 * 会按该矩阵显示画面；其正 90 度坐标映射为 (x, y) → (y, 1 - x)，不能把数值
 * 误当成 CSS rotate() 的顺时针正方向。该约定已用带 display matrix 的真实视频验收。
 */
export function rotateRect(rect: NormalizedRect, rotation?: number | null): NormalizedRect {
  const { x, y, width, height } = rect;
  switch (normalizeRotation(rotation)) {
    case 90:
      return { x: y, y: 1 - x - width, width: height, height: width };
    case 180:
      return { x: 1 - x - width, y: 1 - y - height, width, height };
    case 270:
      return { x: 1 - y - height, y: x, width: height, height: width };
    default:
      return { x, y, width, height };
  }
}

/** 归一化点旋转到显示坐标系（与 rotateRect 同向）。 */
export function rotatePoint(point: OverlayPoint, rotation?: number | null): OverlayPoint {
  const { x, y } = point;
  switch (normalizeRotation(rotation)) {
    case 90:
      return { ...point, x: y, y: 1 - x };
    case 180:
      return { ...point, x: 1 - x, y: 1 - y };
    case 270:
      return { ...point, x: 1 - y, y: x };
    default:
      return { ...point, x, y };
  }
}

/**
 * 归一化矩形 → 内容框内百分比（0~100），供 CSS 定位与 SVG（viewBox 0 0 100 100）直接使用。
 * 非法矩形（非有限数、负宽高）返回 null，避免把 NaN 写进 style。
 */
export function rectToBoxPercent(
  rect: NormalizedRect,
  rotation?: number | null,
): { left: number; top: number; width: number; height: number } | null {
  if (!rect || [rect.x, rect.y, rect.width, rect.height].some((value) => !Number.isFinite(Number(value)))) return null;
  const turned = rotateRect({ x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height) }, rotation);
  if (turned.width <= 0 || turned.height <= 0) return null;
  return { left: turned.x * 100, top: turned.y * 100, width: turned.width * 100, height: turned.height * 100 };
}

/** 归一化点 → 内容框内百分比坐标（0~100）。 */
export function pointToBoxPercent(point: OverlayPoint, rotation?: number | null): { x: number; y: number } | null {
  if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return null;
  const turned = rotatePoint({ x: Number(point.x), y: Number(point.y) }, rotation);
  return { x: turned.x * 100, y: turned.y * 100 };
}

/**
 * 从逐帧证据里抽出指定轨道的球心序列，并切成若干连续段。
 * 轨迹本身是稀疏的：只在有真实证据的帧上取点，绝不插值补点；
 * 相邻点时间跨度超过 TRACK_GAP_SECONDS 就断段，避免跨空洞连出一条假轨迹。
 */
export function trackSegments(
  frames: Array<{ time: number; detections?: Array<{ classKey?: string; x?: number; y?: number; width?: number; height?: number; confidence?: number; trackId?: number }> }> | null | undefined,
  trackId?: number | null,
  gapSeconds: number = TRACK_GAP_SECONDS,
): OverlayPoint[][] {
  if (!Array.isArray(frames)) return [];
  const ordered = frames
    .filter((frame) => frame && Number.isFinite(Number(frame.time)))
    .slice()
    .sort((a, b) => Number(a.time) - Number(b.time));
  const points: OverlayPoint[] = [];
  for (const frame of ordered) {
    const time = Number(frame.time);
    for (const detection of frame.detections ?? []) {
      if (!detection || detection.classKey !== "sports_ball") continue;
      if (trackId !== undefined && trackId !== null && Number(detection.trackId) !== Number(trackId)) continue;
      if (![detection.x, detection.y, detection.width, detection.height].every((value) => Number.isFinite(Number(value)))) continue;
      points.push({
        x: Number(detection.x) + Number(detection.width) / 2,
        y: Number(detection.y) + Number(detection.height) / 2,
        time,
        confidence: Number.isFinite(Number(detection.confidence)) ? Number(detection.confidence) : undefined,
        trackId: Number.isFinite(Number(detection.trackId)) ? Number(detection.trackId) : undefined,
      });
    }
  }
  const segments: OverlayPoint[][] = [];
  let current: OverlayPoint[] = [];
  for (const point of points) {
    const previous = current[current.length - 1];
    if (previous && point.time !== undefined && previous.time !== undefined && point.time - previous.time > gapSeconds) {
      if (current.length) segments.push(current);
      current = [];
    }
    current.push(point);
  }
  if (current.length) segments.push(current);
  return segments;
}

/** 全部候选轨迹：按 trackId 分组，无 trackId 的球检测归入一条「未关联轨道」折线。 */
export function groupTrackSegments(
  frames: Parameters<typeof trackSegments>[0],
  gapSeconds: number = TRACK_GAP_SECONDS,
): Array<{ trackId: number | null; segments: OverlayPoint[][] }> {
  if (!Array.isArray(frames)) return [];
  const ids = new Set<number | null>();
  for (const frame of frames) {
    for (const detection of frame?.detections ?? []) {
      if (detection?.classKey !== "sports_ball") continue;
      ids.add(Number.isFinite(Number(detection.trackId)) ? Number(detection.trackId) : null);
    }
  }
  return [...ids]
    .sort((a, b) => (a === null ? 1 : b === null ? -1 : a - b))
    .map((trackId) => ({ trackId, segments: trackSegments(frames, trackId, gapSeconds) }));
}
