const { isRunId } = require('./provenance.cjs');

const finite = value => Number.isFinite(Number(value)) ? Number(value) : null;
const text = (value, length = 120) => typeof value === 'string' ? value.slice(0, length) : null;
const boolean = value => value === true;
const score = value => { const number = finite(value); return number === null ? null : Math.max(0, Math.min(1, number)); };
const track = value => { const number = finite(value); return Number.isInteger(number) && number >= 0 ? number : null; };
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value) ? value : null;

function algorithmSource(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    kind: identifier(value.kind), source: identifier(value.source), status: identifier(value.status), ruleVersion: identifier(value.ruleVersion),
    modelVersion: identifier(value.modelVersion), modelSha256: typeof value.modelSha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(value.modelSha256) ? value.modelSha256 : null,
    shadow: boolean(value.shadow),
  };
}

function detectionFor(project, clip) {
  return clip?.source === 'manual-ball' ? project.ballTrackingResult : clip?.source === 'automatic' ? project.detectionResult : null;
}

function rawCandidate(result, clip) {
  return (result?.goalCandidates || []).find(candidate => Number.isFinite(Number(candidate?.eventTime)) && Math.abs(Number(candidate.eventTime) - Number(clip.eventTime)) < 0.001) || null;
}

function candidateDebug(project, clipId) {
  const clip = (project.clips || []).find(item => String(item.id) === String(clipId));
  if (!clip || !['automatic', 'manual-ball'].includes(clip.source)) return null;
  const result = detectionFor(project, clip);
  if (!result) return null;
  const candidate = rawCandidate(result, clip);
  const trackId = track(candidate?.trackId);
  return {
    clip: {
      id: text(String(clip.id), 180), name: text(clip.name, 180), source: clip.source,
      start: finite(clip.start), duration: finite(clip.duration), eventTime: finite(clip.eventTime), eventConfidence: score(clip.eventConfidence),
      reviewStatus: ['confirmed_goal', 'false_positive'].includes(clip.reviewStatus) ? clip.reviewStatus : null,
    },
    runId: isRunId(result.runId) ? result.runId : null,
    candidate: candidate ? {
      eventTime: finite(candidate.eventTime), trackId, confidence: score(candidate.confidence),
      eventScore: score(candidate.eventScore?.score ?? candidate.eventScore ?? candidate.verifier?.score),
      visualScore: score(candidate.visualVerifier?.score), visualDecision: identifier(candidate.visualVerifier?.decision),
    } : null,
    algorithm: {
      detector: algorithmSource(result.model?.algorithm?.detector),
      eventScorer: algorithmSource(result.model?.algorithm?.eventScorer),
      temporalScorer: algorithmSource(result.model?.algorithm?.temporalScorer),
    },
    summary: {
      sampledFrames: finite(result.summary?.sampledFrames), evidenceFrames: finite(result.summary?.evidenceFrames),
      ballDetections: finite(result.summary?.ballDetections), trackCount: finite(result.summary?.trackCount), stableTrackCount: finite(result.summary?.stableTrackCount),
    },
  };
}

function safeDetection(value) {
  if (!value || typeof value !== 'object') return null;
  const x = finite(value.x), y = finite(value.y), width = finite(value.width), height = finite(value.height);
  if ([x, y, width, height].some(item => item === null) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) return null;
  return {
    classKey: identifier(value.classKey), label: text(value.label, 80), confidence: score(value.confidence), x, y, width, height,
    trackId: track(value.trackId), trackStable: boolean(value.trackStable), trackMoving: boolean(value.trackMoving), source: identifier(value.source),
  };
}

function debugFrames(project, clipId, scope, offset = 0, limit = 200) {
  const metadata = candidateDebug(project, clipId);
  if (!metadata) return null;
  const clip = (project.clips || []).find(item => String(item.id) === String(clipId));
  const result = detectionFor(project, clip);
  const trackId = metadata.candidate?.trackId;
  const frames = (Array.isArray(result.frames) ? result.frames : []).filter(frame => {
    const time = finite(frame?.time);
    return time !== null && time >= 0 && time <= Number(project.sourceVideo?.duration) + 0.001 && (scope === 'all' || (time >= clip.start - 0.001 && time <= clip.start + clip.duration + 0.001));
  }).map(frame => ({
    time: finite(frame.time),
    detections: (Array.isArray(frame.detections) ? frame.detections : []).filter(item => scope === 'all' || (trackId !== null && finite(item.trackId) === trackId)).map(safeDetection).filter(Boolean),
  }));
  const start = Math.max(0, Number(offset) || 0);
  const page = frames.slice(start, start + limit);
  return { scope, offset: start, frames: page, nextOffset: start + page.length < frames.length ? start + page.length : null, totalFrames: frames.length };
}

module.exports = { candidateDebug, debugFrames };
