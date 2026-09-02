// 预估进球区间：从同一次穿筐候选轨迹的真实前后观测生成有界时间区间。
// 只做时间定位辅助，不改变 eventTime、候选判定或任何裁剪/导出规则。

const GOAL_INTERVAL_METHOD = "crossing-bracket-v1";
const OCCLUSION_INTERVAL_METHOD = "occlusion-tail-v1";

// 余量按局部实际采样间隔补少量，限制在有界范围内，避免掩盖断帧。
const MARGIN_SCALE = 0.5;
const MARGIN_MIN_SECONDS = 0.03;
const MARGIN_MAX_SECONDS = 0.15;
// bracket 跨越超过 2.5 倍中位采样间隔视为断帧，区间保留但标记时间定位不确定。
const GAP_UNCERTAINTY_SCALE = 2.5;

function round3(value) {
  return Number(Number(value).toFixed(3));
}

function medianGapSeconds(times) {
  const gaps = times.slice(1)
    .map((time, index) => time - times[index])
    .filter((gap) => gap > 0)
    .sort((a, b) => a - b);
  if (!gaps.length) return null;
  return gaps[Math.floor(gaps.length / 2)];
}

function clampInterval(start, end, videoDuration) {
  const total = Number.isFinite(videoDuration) && videoDuration > 0 ? videoDuration : end;
  const clampedStart = Math.max(0, Math.min(start, total));
  const clampedEnd = Math.max(clampedStart, Math.min(end, total));
  if (!(clampedEnd > clampedStart)) return null;
  return { start: round3(clampedStart), end: round3(clampedEnd) };
}

// segment 为同一轨迹按时间排序的穿筐观测：[{ time, centerY }]。真实穿筐时刻位于
// 篮圈线上方最后一次观测与下方第一次观测之间，不用 eventTime 对称扩展，也不取整条轨迹起止。
// eventTime 是历史兼容参考：局部证据与它冲突时不替换、不扩宽证据区间，
// 只将该区间标记为不确定，由展示层回退到单点。
function buildCrossingGoalInterval(segment, rimLine, videoDuration, eventTime) {
  if (!Array.isArray(segment) || segment.length < 2 || !Number.isFinite(rimLine)) {
    return { interval: null, failure: "穿筐轨迹观测不足" };
  }
  const times = segment.map((item) => item.time);
  if (times.some((time, index) => !Number.isFinite(time) || (index > 0 && time <= times[index - 1])) || segment.some((item) => !Number.isFinite(item.centerY))) {
    return { interval: null, failure: "穿筐轨迹时间或位置无效" };
  }
  const sampleGap = medianGapSeconds(times);
  if (!sampleGap) return { interval: null, failure: "穿筐轨迹观测不足" };
  // 只使用这次穿筐候选内相邻的前后观测，避免轨迹在篮圈附近往复时把后一次触碰混进来。
  let aboveIndex = -1;
  let belowIndex = -1;
  for (let index = 0; index < segment.length - 1; index += 1) {
    if (segment[index].centerY < rimLine && segment[index + 1].centerY > rimLine) {
      aboveIndex = index;
      belowIndex = index + 1;
      break;
    }
  }
  if (aboveIndex < 0 || belowIndex < 0) return { interval: null, failure: "缺少跨越篮圈线的前后观测" };
  const margin = Math.min(MARGIN_MAX_SECONDS, Math.max(MARGIN_MIN_SECONDS, sampleGap * MARGIN_SCALE));
  const clamped = clampInterval(segment[aboveIndex].time - margin, segment[belowIndex].time + margin, videoDuration);
  if (!clamped) return { interval: null, failure: "区间在视频边界内无效" };
  const bracketGap = segment[belowIndex].time - segment[aboveIndex].time;
  let uncertain = bracketGap > sampleGap * GAP_UNCERTAINTY_SCALE + 1e-6;
  let reason = uncertain ? "穿筐前后观测跨断帧" : undefined;
  const { start, end } = clamped;
  if (Number.isFinite(eventTime) && (eventTime < start - 1e-6 || eventTime > end + 1e-6)) {
    uncertain = true;
    reason = "区间证据与预估进球点不一致";
  }
  return {
    interval: {
      start,
      end,
      method: GOAL_INTERVAL_METHOD,
      uncertain,
      ...(reason ? { reason } : {}),
    },
  };
}

// 遮挡事件只有篮圈处消失前的观测、没有重新出现证据时，不能推断一个可靠的时间区间。
// 保留失败原因，让展示层回退到既有 eventTime 单点。
function buildOcclusionGoalInterval(tailTimes, videoDuration) {
  if (!Array.isArray(tailTimes) || tailTimes.length < 2 || tailTimes.some((time) => !Number.isFinite(time))) {
    return { interval: null, failure: "遮挡轨迹观测不足" };
  }
  return { interval: null, failure: "仅有篮圈处消失证据，缺少重新出现观测" };
}

// 持久化与候选流转共用的一致性校验：必须是有限数值、有序且位于原视频时长内。
function sanitizeGoalInterval(interval, videoDuration) {
  if (!interval || typeof interval !== "object") return undefined;
  const start = interval.start;
  const end = interval.end;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return undefined;
  if (Number.isFinite(videoDuration) && videoDuration > 0 && end > videoDuration + 0.01) return undefined;
  if (typeof interval.method !== "string" || !interval.method) return undefined;
  const roundedStart = round3(start);
  const roundedEnd = round3(end);
  if (!(roundedEnd > roundedStart)) return undefined;
  return {
    start: roundedStart,
    end: roundedEnd,
    method: interval.method,
    uncertain: Boolean(interval.uncertain),
    ...(typeof interval.reason === "string" && interval.reason ? { reason: interval.reason } : {}),
  };
}

module.exports = {
  GOAL_INTERVAL_METHOD,
  OCCLUSION_INTERVAL_METHOD,
  MARGIN_SCALE,
  MARGIN_MIN_SECONDS,
  MARGIN_MAX_SECONDS,
  GAP_UNCERTAINTY_SCALE,
  buildCrossingGoalInterval,
  buildOcclusionGoalInterval,
  sanitizeGoalInterval,
};
