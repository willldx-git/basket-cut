import type { GoalInterval } from "./types";

/** 初始展示约束（产品参数，可配置；不是已验证的覆盖率保证）。 */
export const GOAL_INTERVAL_DISPLAY = Object.freeze({
  maxSeconds: 0.8,
  maxClipRatio: 0.25,
  pointFallbackClipSeconds: 1.2,
});

export interface GoalMarkerDisplay {
  mode: "interval" | "point";
  pointTime: number;
  interval?: { start: number; end: number };
  /** 原始证据始终保留给边界警告使用，即使展示模式已回退为单点。 */
  evidence?: { start: number; end: number };
  uncertain: boolean;
  reason?: string;
  /** 区间或点部分/全部落在当前片段范围外，需要保留真实时间并警告。 */
  outsideClip: boolean;
}

/**
 * 由当前片段范围与底层证据区间推导展示模式。
 * 只读推导：裁剪变化只改变展示模式，绝不修改证据区间本身；证据超宽时回退单点而不收窄。
 */
export function resolveGoalMarker(clip: {
  start: number;
  duration: number;
  eventTime?: number;
  goalInterval?: GoalInterval;
  goalIntervalFailure?: string;
}): GoalMarkerDisplay | null {
  if (!Number.isFinite(clip.eventTime)) return null;
  const pointTime = clip.eventTime as number;
  const clipEnd = clip.start + clip.duration;
  const rawEvidence = clip.goalInterval;
  const evidence = rawEvidence
    && Number.isFinite(rawEvidence.start)
    && Number.isFinite(rawEvidence.end)
    && rawEvidence.end > rawEvidence.start
    ? rawEvidence
    : undefined;
  const evidenceOutside = evidence
    ? evidence.start < clip.start - 1e-6 || evidence.end > clipEnd + 1e-6
    : false;
  const point: GoalMarkerDisplay = {
    mode: "point",
    pointTime,
    uncertain: Boolean(rawEvidence?.uncertain || clip.goalIntervalFailure),
    ...(rawEvidence?.uncertain ? { reason: rawEvidence.reason ?? "时间定位不确定" } : (clip.goalIntervalFailure ? { reason: clip.goalIntervalFailure } : {})),
    ...(evidence ? { evidence: { start: evidence.start, end: evidence.end } } : {}),
    outsideClip: evidenceOutside || pointTime < clip.start || pointTime > clipEnd,
  };
  // 片段太短时使用原预估进球点兜底；旧项目缺少区间字段时同样回退单点。
  if (clip.duration <= GOAL_INTERVAL_DISPLAY.pointFallbackClipSeconds) return point;
  if (!evidence) return rawEvidence ? { ...point, uncertain: true, reason: "证据区间无效" } : point;
  const length = evidence.end - evidence.start;
  const limit = Math.min(GOAL_INTERVAL_DISPLAY.maxSeconds, clip.duration * GOAL_INTERVAL_DISPLAY.maxClipRatio);
  if (length > limit + 1e-6) return { ...point, uncertain: true, reason: "证据区间超过允许长度，未人为收窄" };
  // 不确定的局部定位不得显示为可依赖区间，保留数据但明确回退到历史单点。
  if (evidence.uncertain) return { ...point, uncertain: true, reason: evidence.reason ?? "时间定位不确定" };
  return {
    mode: "interval",
    pointTime,
    interval: { start: evidence.start, end: evidence.end },
    uncertain: evidence.uncertain,
    reason: evidence.reason,
    evidence: { start: evidence.start, end: evidence.end },
    outsideClip: evidenceOutside,
  };
}
