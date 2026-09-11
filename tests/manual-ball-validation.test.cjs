const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Run the actual tracking function with deterministic frame/inference dependencies.
// No model, private video or detector threshold is changed by this test.
const source = fs.readFileSync(require.resolve('../electron/vision/yolox.cjs'), 'utf8');
const tracking = source.slice(source.indexOf('async function runManualBallTracking('), source.indexOf('\nfunction isReliableGoalEvent'));
function fixture() {
  const calls = { events: 0, scores: 0, inference: 0 };
  const context = {
    loadSession: async () => ({ inputNames: ['input'], outputNames: ['output'], run: async () => { calls.inference++; return { output: {} }; } }),
    manualTrackingWindow: (_, __, ___, halfWindow) => { calls.halfWindow = halfWindow; return { start: 0, end: 0.25 }; },
    centeredCrop: () => ({ width: 20, height: 20, source: 'seed' }),
    extractFrame: async () => Buffer.alloc(0), bgrToTensor: value => value,
    detectionsForFrame: () => [{ width: 0.05, height: 0.05, trackId: 7 }],
    mapCropDetection: value => value, motionDetections: () => [],
    nonMaximumSuppression: values => values, cleanDetection: value => value,
    linkBallTracks: frames => { for (const frame of frames) for (const d of frame.detections) d.trackId = 7; return {}; },
    centerDistance: () => 0,
    detectGoalEvents: () => { calls.events++; return [{ eventTime: 0.125, trackId: 7 }]; },
    scoreGoalCandidates: async (_, events) => { calls.scores++; return events; },
  };
  const run = vm.runInNewContext(`${tracking}\nrunManualBallTracking`, context);
  const options = { width: 100, height: 100, duration: 1, hoopRegion: { x: 0, y: 0, width: 0.05, height: 0.05 }, ballMark: { x: 0, y: 0, width: 0.05, height: 0.05, time: 0.125 } };
  return { calls, run, options };
}

test('validation-only runs tracking but never invokes event or temporal scoring', async () => {
  const { calls, run, options } = fixture();
  const result = await run({ ...options, validationOnly: true });
  assert.equal(calls.inference, 3);
  assert.equal(calls.halfWindow, 1.25);
  assert.equal(calls.events, 0);
  assert.equal(calls.scores, 0);
  assert.equal(result.goalCandidates.length, 0);
  assert.equal(result.selectedTrackId, 7);
  assert.equal(result.summary.trackedFrames, 3);
});

test('default correction workflow still generates and scores candidates', async () => {
  const { calls, run, options } = fixture();
  const result = await run(options);
  assert.equal(calls.events, 1);
  assert.equal(calls.halfWindow, 2.5);
  assert.equal(calls.scores, 1);
  assert.equal(result.goalCandidates.length, 1);
});

test('calibration window is 2.5 seconds total and stays within video boundaries', () => {
  const start = source.indexOf('function manualTrackingWindow(');
  const end = source.indexOf('\nfunction createDenseCrops', start);
  const window = vm.runInNewContext(`${source.slice(start, end)}\nmanualTrackingWindow`);
  assert.equal(window(20, 5, 8, 1.25).end - window(20, 5, 8, 1.25).start, 2.5);
  assert.equal(window(20, 0, 8, 1.25).start, 0);
  assert.equal(window(20, 20, 8, 1.25).end, 19.875);
  assert.equal(window(20, 5).end - window(20, 5).start, 5);
});

test('cancellation after final inference cannot return successful calibration', async () => {
  const { calls, run, options } = fixture();
  await assert.rejects(run({ ...options, validationOnly: true, isCancelled: () => calls.inference === 3 }), /已取消/);
  assert.equal(calls.events, 0);
  assert.equal(calls.scores, 0);
});
