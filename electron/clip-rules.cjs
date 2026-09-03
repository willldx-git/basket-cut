const MIN_DURATION = 0.2;
const AUTO_PRE_SECONDS = 3;
const AUTO_POST_SECONDS = 1;
const DUPLICATE_EVENT_GAP = 1;
const EPSILON = 0.001;
const { sanitizeGoalInterval } = require("./vision/goal-interval.cjs");

function finite(value, fallback = NaN) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function round(value) { return Number(Number(value).toFixed(3)); }
function endOf(clip) { return finite(clip.start) + finite(clip.duration); }
function validDuration(clip) { return finite(clip.duration) >= MIN_DURATION; }
function isActiveAutomatic(clip) {
  return clip && (clip.source === "automatic" || clip.source === "manual-ball") && clip.reviewStatus !== "false_positive" && !clip.deleted;
}

function candidateScore(candidate) {
  const confidence = finite(candidate.confidence, 0);
  const evidence = Array.isArray(candidate.trackEvidence) ? candidate.trackEvidence.length
    : Array.isArray(candidate.track) ? candidate.track.length
      : candidate.evidence && typeof candidate.evidence === "object" ? Object.keys(candidate.evidence).length : 0;
  return { confidence, evidence };
}

function dedupeCandidates(candidates) {
  const sorted = (candidates || []).map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => Number.isFinite(finite(candidate?.eventTime)))
    .sort((a, b) => finite(a.candidate.eventTime) - finite(b.candidate.eventTime) || a.index - b.index);
  const selected = [];
  for (const item of sorted) {
    const previous = selected[selected.length - 1];
    if (!previous || finite(item.candidate.eventTime) - finite(previous.candidate.eventTime) >= DUPLICATE_EVENT_GAP) {
      selected.push(item);
      continue;
    }
    const currentScore = candidateScore(item.candidate);
    const previousScore = candidateScore(previous.candidate);
    if (currentScore.confidence > previousScore.confidence || (currentScore.confidence === previousScore.confidence && currentScore.evidence > previousScore.evidence)) selected[selected.length - 1] = item;
  }
  return selected.map(({ candidate }) => candidate);
}

function candidateClipRange(eventTime, videoDuration) {
  const event = Math.max(0, finite(eventTime, 0));
  const total = Math.max(MIN_DURATION, finite(videoDuration, event + AUTO_POST_SECONDS));
  const start = Math.max(0, Math.min(event - AUTO_PRE_SECONDS, total - MIN_DURATION));
  const end = Math.max(start + MIN_DURATION, Math.min(total, event + AUTO_POST_SECONDS));
  return { start: round(start), duration: round(end - start) };
}

function normalizeAutomaticCandidates(candidates, videoDuration, { source = "automatic", reviews = [] } = {}) {
  const reviewFor = (eventTime) => reviews.find((review) => review.source === source && Math.abs(finite(review.eventTime) - finite(eventTime)) < 0.15);
  let previousEnd = null;
  return dedupeCandidates(candidates).map((candidate, index) => {
    const eventTime = finite(candidate.eventTime);
    const base = candidateClipRange(eventTime, videoDuration);
    let start = base.start;
    const end = base.start + base.duration;
    if (previousEnd !== null && start < previousEnd) start = previousEnd;
    const duration = Math.max(MIN_DURATION, end - start);
    const review = reviewFor(eventTime);
    const clip = {
      id: `${source}-${eventTime.toFixed(3)}-${index}`,
      name: source === "automatic" ? `进球候选 ${index + 1}` : `手动篮球候选 ${index + 1}`,
      start: round(start), time: "", duration: round(duration),
      confidence: review?.status === "confirmed_goal" ? "高可信进球" : "等待确认",
      selected: review?.status !== "false_positive", source, eventTime,
      aiStart: round(start), aiDuration: round(duration), thumbnailTime: eventTime,
      reviewStatus: review?.status, reviewReason: review?.reason,
      eventConfidence: Math.max(0, Math.min(1, finite(candidate.verifier?.score, finite(candidate.confidence, 0)))),
    };
    // 预估进球区间仅作为时间定位辅助标记透传；eventTime、候选 ID 和裁剪范围保持不变。
    const goalInterval = sanitizeGoalInterval(candidate.goalInterval, videoDuration);
    if (goalInterval) clip.goalInterval = goalInterval;
    else if (typeof candidate.goalIntervalFailure === "string" && candidate.goalIntervalFailure) clip.goalIntervalFailure = candidate.goalIntervalFailure;
    else if (candidate.goalInterval) clip.goalIntervalFailure = "证据区间无效";
    if (isActiveAutomatic(clip)) previousEnd = endOf(clip);
    return clip;
  });
}

function sortedClips(clips) {
  return [...clips].sort((a, b) => finite(a.start) - finite(b.start) || String(a.id).localeCompare(String(b.id)));
}

function withRange(clip, start, end) {
  return { ...clip, start: round(start), duration: round(end - start) };
}

function planClipRangeChange(clips, clipId, nextRange, videoDuration) {
  const before = sortedClips(clips || []);
  const currentIndex = before.findIndex((clip) => String(clip.id) === String(clipId));
  if (currentIndex < 0) return { status: "blocked", message: "找不到要调整的片段", clips: before, affected: [] };
  const current = before[currentIndex];
  const start = round(finite(nextRange?.start));
  const end = round(start + finite(nextRange?.duration));
  const total = finite(videoDuration, Infinity);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < MIN_DURATION || end > total + EPSILON) return { status: "blocked", message: "片段长度或视频边界无效", clips: before, affected: [] };
  const next = before.map((clip) => ({ ...clip }));
  next[currentIndex] = withRange(current, start, end);
  const affected = [];
  const previous = next[currentIndex - 1];
  const following = next[currentIndex + 1];
  if (previous && start < endOf(previous) - EPSILON) {
    if (previous.eventTime !== undefined && start < finite(previous.eventTime) - EPSILON) return { status: "blocked", message: `不能越过相邻片段“${previous.name}”的进球点`, clips: before, affected: [] };
    if (start - finite(previous.start) < MIN_DURATION) return { status: "blocked", message: `不能吞掉相邻片段“${previous.name}”`, clips: before, affected: [] };
    next[currentIndex - 1] = withRange(previous, finite(previous.start), start);
    affected.push(next[currentIndex - 1]);
  }
  if (following && end > finite(following.start) + EPSILON) {
    if (following.eventTime !== undefined && end > finite(following.eventTime) + EPSILON) return { status: "blocked", message: `不能越过相邻片段“${following.name}”的进球点`, clips: before, affected: [] };
    if (endOf(following) - end < MIN_DURATION) return { status: "blocked", message: `不能吞掉相邻片段“${following.name}”`, clips: before, affected: [] };
    next[currentIndex + 1] = withRange(following, end, endOf(following));
    affected.push(next[currentIndex + 1]);
  }
  return { status: affected.length ? "needs-confirmation" : "ready", message: affected.length ? "本次调整会联动相邻片段" : "", clips: sortedClips(next), affected };
}

function validateFinalClipRanges(clips) {
  const sorted = sortedClips(clips || []);
  for (let index = 0; index < sorted.length; index += 1) {
    const clip = sorted[index];
    if (!validDuration(clip) || finite(clip.start) < 0) throw new Error(`第 ${index + 1} 个导出片段时间无效`);
    if (index > 0 && finite(clip.start) < endOf(sorted[index - 1]) - EPSILON) throw new Error(`导出片段“${sorted[index - 1].name || index}”与“${clip.name || index + 1}”发生重叠，请先在时间轴调整`);
  }
  return sorted;
}

module.exports = { MIN_DURATION, AUTO_PRE_SECONDS, AUTO_POST_SECONDS, DUPLICATE_EVENT_GAP, candidateClipRange, dedupeCandidates, normalizeAutomaticCandidates, planClipRangeChange, validateFinalClipRanges };
