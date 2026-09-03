/**
 * 手动添加进球片段 —— 交互状态机纯函数（供 React 渲染层使用，无副作用）。
 *
 * 只描述「数据规则」，不碰 DOM、不碰 I/O：
 *  - 三阶段：等待起点 → 等待终点 → 确认（起终点均可微调）
 *  - 起点吸附到最近灰区、终点/边缘拖拽夹在「同一段灰区」内
 *  - 复用 timeline-source-layout.buildSourceBlocks 判定占用（黄自动候选 + 蓝手动片段）
 *
 * 硬边界：不修改识别阈值、自动裁剪规则、影子过滤策略；只描述「手动片段能落在哪」。
 */

import { buildSourceBlocks } from "./timeline-source-layout.ts";
import type { ManualClipConflict } from "./types.ts";

export const MANUAL_MIN_DURATION = 0.2;
const EPSILON = 0.001;

export type ManualAddPhase = "waiting-start" | "waiting-end" | "confirming";

export interface ManualAddState {
  phase: ManualAddPhase;
  start: number | null;
  end: number | null;
}

/** 手动添加逻辑可接受的最小片段字段集。 */
export interface ManualClipLike {
  id: number | string;
  name: string;
  start: number;
  duration: number;
  source?: "manual" | "automatic" | "manual-ball";
  reviewStatus?: "confirmed_goal" | "false_positive";
  isDeleted?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function round3(value: number): number {
  return Number(Number(value).toFixed(3));
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** 进入手动添加：等待用户点击起点。 */
export function beginManualAdd(): ManualAddState {
  return { phase: "waiting-start", start: null, end: null };
}

/** 视频内所有「灰区」间隔（可放置手动片段的合法区间），按时间升序、已过滤不足最短时长的间隙。 */
export function manualGaps(clips: ManualClipLike[], videoDuration: number): Array<{ start: number; end: number }> {
  const duration = Math.max(0, finite(videoDuration, 0));
  return buildSourceBlocks(clips, duration)
    .filter((block) => block.kind === "gap")
    .map((block) => ({ start: block.start, end: block.start + block.duration }))
    .filter((gap) => gap.end - gap.start >= MANUAL_MIN_DURATION - EPSILON);
}

/**
 * 把用户点击时间吸附到一个合法起点：落在某段灰区内则直接采用（并保证其后至少还有最短时长余量），
 * 落在片段上则吸附到最近灰区边界（gap.start 或 gap.end - 最短时长）。
 * 无可用灰区返回 null。
 */
export function snapManualStart(time: number, clips: ManualClipLike[], videoDuration: number): number | null {
  const duration = Math.max(0, finite(videoDuration, 0));
  const t = clamp(finite(time, 0), 0, duration);
  const gaps = manualGaps(clips, duration);
  if (!gaps.length) return null;

  const inside = gaps.find((gap) => t >= gap.start - EPSILON && t <= gap.end - EPSILON);
  if (inside) return round3(clamp(t, inside.start, inside.end - MANUAL_MIN_DURATION));

  let best: number | null = null;
  let bestDistance = Infinity;
  for (const gap of gaps) {
    for (const candidate of [gap.start, gap.end - MANUAL_MIN_DURATION]) {
      const distance = Math.abs(t - candidate);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    }
  }
  return best === null ? null : round3(best);
}

/** 给定已吸附进灰区的起点，返回合法终点范围 [minEnd, maxEnd]；起点不在灰区返回 null。 */
export function manualEndBounds(start: number, clips: ManualClipLike[], videoDuration: number): { minEnd: number; maxEnd: number } | null {
  const duration = Math.max(0, finite(videoDuration, 0));
  const gap = manualGaps(clips, duration).find((item) => start >= item.start - EPSILON && start <= item.end - EPSILON);
  if (!gap || gap.end - start < MANUAL_MIN_DURATION - EPSILON) return null;
  return { minEnd: round3(start + MANUAL_MIN_DURATION), maxEnd: round3(gap.end) };
}

/** 终点解析：夹在 [start + 最短时长, 同灰区右边界]。起点无效时返回 valid=false。 */
export function resolveManualEnd(start: number, desiredEnd: number, clips: ManualClipLike[], videoDuration: number): { end: number; valid: boolean; reason?: string } {
  const bounds = manualEndBounds(start, clips, videoDuration);
  if (!bounds) return { end: start, valid: false, reason: "起点不在可添加的空白区域" };
  return { end: round3(clamp(finite(desiredEnd, bounds.minEnd), bounds.minEnd, bounds.maxEnd)), valid: true };
}

/** 拖拽起点边缘：夹在 [同灰区左边界, end - 最短时长]。 */
export function adjustManualStartEdge(currentStart: number, end: number, desiredStart: number, clips: ManualClipLike[], videoDuration: number): number {
  const duration = Math.max(0, finite(videoDuration, 0));
  const gap = manualGaps(clips, duration).find((item) => currentStart >= item.start - EPSILON && currentStart <= item.end - EPSILON);
  if (!gap) return currentStart;
  return round3(clamp(finite(desiredStart, currentStart), gap.start, end - MANUAL_MIN_DURATION));
}

/** 拖拽终点边缘：夹在 [start + 最短时长, 同灰区右边界]。 */
export function adjustManualEndEdge(start: number, currentEnd: number, desiredEnd: number, clips: ManualClipLike[], videoDuration: number): number {
  const bounds = manualEndBounds(start, clips, videoDuration);
  if (!bounds) return currentEnd;
  return round3(clamp(finite(desiredEnd, currentEnd), bounds.minEnd, bounds.maxEnd));
}

/** 当前草稿范围（起终点都已确定时）。 */
export function manualAddRange(state: ManualAddState): { start: number; end: number; duration: number } | null {
  if (state.start === null || state.end === null) return null;
  const start = state.start;
  const end = state.end;
  return { start, end, duration: round3(end - start) };
}

/**
 * 计算手动片段与自动候选之间的时间重叠冲突。
 * 手动片段 = source "manual" 且未软删除；自动候选 = source "automatic"/"manual-ball" 且非误报、未软删除。
 * 仅对仍占用的片段两两求交，重叠超过 EPSILON 记一条冲突，按重叠起点升序返回。
 */
export function computeManualConflicts(clips: ManualClipLike[], videoDuration: number): ManualClipConflict[] {
  const manual = clips.filter((clip) => clip.source === "manual" && !clip.isDeleted);
  const automatic = clips.filter((clip) => (clip.source === "automatic" || clip.source === "manual-ball") && clip.reviewStatus !== "false_positive" && !clip.isDeleted);
  const conflicts: ManualClipConflict[] = [];
  for (const m of manual) {
    const mStart = m.start;
    const mEnd = m.start + m.duration;
    for (const a of automatic) {
      const aStart = a.start;
      const aEnd = a.start + a.duration;
      const overlapStart = Math.max(mStart, aStart);
      const overlapEnd = Math.min(mEnd, aEnd);
      if (overlapEnd - overlapStart > EPSILON) {
        conflicts.push({ manualClipId: m.id, automaticClipId: a.id, overlapStart: round3(overlapStart), overlapEnd: round3(overlapEnd) });
      }
    }
  }
  return conflicts.sort((x, y) => x.overlapStart - y.overlapStart || String(x.manualClipId).localeCompare(String(y.manualClipId)));
}
