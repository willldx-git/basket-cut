const test = require('node:test');
const assert = require('node:assert/strict');
const { candidateDebug, debugFrames } = require('../electron/local-debug-dto.cjs');

function project() {
  const frames = Array.from({ length: 205 }, (_, index) => ({ time: index / 10, secretPath: '/private/video', detections: [
    { classKey: 'sports_ball', label: '篮球', confidence: 0.8, x: 0.1, y: 0.2, width: 0.03, height: 0.03, trackId: index % 2 ? 8 : 7, trackStable: true, rawTensor: '/private/model' },
    { classKey: 'bad/path', confidence: 99, x: -1, y: 0, width: 1, height: 1 },
  ] }));
  return { sourceVideo: { duration: 21 }, clips: [{ id: 'automatic-5.000-0', name: '进球候选', source: 'automatic', start: 2, duration: 4, eventTime: 5, eventConfidence: 0.7 }],
    detectionResult: { runId: 'run-abc-12345678', model: { algorithm: { detector: { kind: 'motion-tracking', source: 'rule', status: 'executed', ruleVersion: 'motion-scan-v1', modelFile: '/private/model' }, eventScorer: { status: 'executed', modelVersion: 'v1', modelSha256: 'a'.repeat(64) } } },
      goalCandidates: [{ eventTime: 5, trackId: 7, confidence: 0.8, visualVerifier: { score: 0.6, decision: 'shadow_pass', private: '/secret' } }], frames,
      summary: { sampledFrames: 205, evidenceFrames: 205, ballDetections: 205, trackCount: 2, stableTrackCount: 2, secret: '/private' } } };
}

test('debug metadata is an explicit provenance and candidate whitelist', () => {
  const value = candidateDebug(project(), 'automatic-5.000-0');
  assert.equal(value.runId, 'run-abc-12345678'); assert.equal(value.candidate.trackId, 7);
  assert.equal(value.algorithm.detector.ruleVersion, 'motion-scan-v1'); assert.equal(value.algorithm.eventScorer.modelSha256, 'a'.repeat(64));
  const encoded = JSON.stringify(value); assert.equal(encoded.includes('/private'), false); assert.equal(encoded.includes('rawTensor'), false);
  assert.equal(candidateDebug(project(), 'missing'), null);
});

test('debug frames paginate and current scope keeps the selected track only', () => {
  const current = debugFrames(project(), 'automatic-5.000-0', 'current', 0);
  assert.ok(current.frames.every(frame => frame.time >= 2 && frame.time <= 6));
  assert.ok(current.frames.every(frame => frame.detections.every(item => item.trackId === 7)));
  const all = debugFrames(project(), 'automatic-5.000-0', 'all', 0);
  assert.equal(all.frames.length, 200); assert.equal(all.nextOffset, 200);
  assert.equal(debugFrames(project(), 'automatic-5.000-0', 'all', 200).frames.length, 5);
  assert.equal(JSON.stringify(all).includes('/private'), false);
});
