const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCoreServices } = require('../electron/core-services.cjs');
const { createLocalFileRegistry } = require('../electron/local-file-registry.cjs');
const { createLocalProjectApi } = require('../electron/local-project-api.cjs');
const { createLocalWebServer, SESSION_HEADER } = require('../electron/local-web-server.cjs');

const ballMark = { x: 0.4, y: 0.4, width: 0.03, height: 0.03, time: 5 };
const validationResult = (count = 2) => ({ start: 3.75, end: 6.25, frames: Array.from({ length: count }, (_, i) => ({ time: 4 + i, detections: [{ trackId: 1 }] })), goalCandidates: [], summary: { trackedFrames: count } });
const settle = () => new Promise(resolve => setImmediate(resolve));
async function prepareBall(app) {
  if (!app.services.projects.loadCurrent()) await app.create();
  const project = app.services.projects.loadCurrent();
  project.hoopRegion = { x: 0.4, y: 0.4, width: 0.1, height: 0.1 };
  project.regionConfirmed = true;
  project.setup.activePanel = 'ball-marking';
  app.services.projects.save(project);
  return (await app.request()).data.project;
}
async function prepareDetection(app) {
  const project = await prepareBall(app);
  const stored = app.services.projects.loadCurrent();
  stored.ballMark = ballMark;
  stored.ballTrackingResult = validationResult();
  stored.setup.ballValidation = { status: 'valid', start: 3.75, end: 6.25, trackedFrames: 2, checkedAt: new Date().toISOString() };
  stored.setup.activePanel = 'source-preview';
  app.services.projects.save(stored);
  return (await app.request()).data.project;
}
async function prepareExport(app, clips = [{ id: 'export-a', name: '片段A', source: 'manual', start: 1, duration: 2, selected: true }]) {
  if (!app.services.projects.loadCurrent()) await app.create();
  const project = app.services.projects.loadCurrent(); project.clips = clips;
  app.services.projects.save(project);
  const current = (await app.request()).data.project;
  return (await app.request('/current', 'PATCH', { revision: current.revision, export: { outputDirectoryId: 'out', quality: '720p', mode: 'combined', includeAudio: true } })).data.project;
}

test('export preflight and task expose filenames only, then complete through authorized service', async t => {
  let resolve, received;
  const runner = { plan: input => { received = input; return { public: { clipCount: 1, totalDuration: 2, estimatedBytes: 10, filenames: ['比赛.mp4'], conflictsRenamed: [] }, request: {} }; }, run: (plan, options) => new Promise(done => { resolve = () => done({ mode: 'combined', filenames: plan.public.filenames, outputPaths: [path.join(received.outputDirectory, '比赛.mp4')] }); options.onProgress({ phase: 'clip', index: 0, total: 1, percent: 50 }); }) };
  const app = await fixture(t, { exportService: runner }); const project = await prepareExport(app);
  assert.equal(project.export.outputDirectoryId, 'out');
  const preview = await app.request('/current/export/preflight', 'POST', { revision: project.revision });
  assert.equal(preview.status, 200, JSON.stringify(preview.data)); assert.equal(preview.data.export.filenames[0], '比赛.mp4'); assert.equal(JSON.stringify(preview.data).includes(app.root), false);
  const started = await app.request('/current/export', 'POST', { revision: project.revision });
  assert.equal(started.status, 202); assert.ok(app.services.tasks.get().progress > 1);
  resolve(); await settle(); assert.equal(app.services.tasks.get().status, 'completed');
  assert.equal(JSON.stringify((await fetch(`${app.origin}/api/v1/tasks/current`, { headers: { [SESSION_HEADER]: app.server.sessionToken } }).then(r => r.json()))).includes(app.root), false);
});

test('export uses only stored selection and authorized directory, rejecting forged and invalid projects', async t => {
  let calls = 0; const runner = { plan: () => { calls++; throw new Error('invalid'); }, run: async () => null };
  const app = await fixture(t, { exportService: runner }); let project = await app.create();
  const missingOutput = await app.request('/current/export/preflight', 'POST', { revision: project.revision });
  assert.equal(missingOutput.status, 409); assert.equal(missingOutput.data.error.message, '请先选择导出目录'); assert.equal(calls, 0);
  project = await prepareExport(app, []);
  assert.equal((await app.request('/current/export/preflight', 'POST', { revision: project.revision, clips: [{ start: 0, duration: 2 }] })).status, 400);
  assert.equal((await app.request('/current/export/preflight', 'POST', { revision: project.revision })).status, 409); assert.equal(calls, 1);
});

test('export cancellation rejects wrong task and late completion cannot change status', async t => {
  let resolve, options, killed = 0;
  const runner = { plan: () => ({ public: { clipCount: 1, totalDuration: 2, estimatedBytes: 10, filenames: ['one.mp4'], conflictsRenamed: [] }, request: {} }), run: (_, value) => { options = value; return new Promise(done => { resolve = () => done({ mode: 'combined', filenames: ['one.mp4'], outputPaths: ['/private/no'] }); }); } };
  const app = await fixture(t, { exportService: runner }); const project = await prepareExport(app);
  const task = (await app.request('/current/export', 'POST', { revision: project.revision })).data.task;
  options.onProcess({ kill: () => { killed++; return true; } });
  assert.equal((await app.request('/current/export/cancel', 'POST', { taskId: 'wrong' })).status, 409);
  assert.equal((await app.request('/current/export/cancel', 'POST', { taskId: task.id })).data.task.status, 'cancelled'); assert.equal(killed, 1);
  resolve(); await settle(); assert.equal(app.services.tasks.get().status, 'cancelled');
});
const detectionResult = (runId, times = [5, 10]) => ({
  runId,
  model: { sampleFps: 2, algorithm: { detector: { source: 'rule', ruleVersion: 'motion-scan-v1', status: 'executed' }, eventScorer: { status: 'executed' }, temporalScorer: { status: 'executed' } } },
  frames: [], goalCandidates: times.map((eventTime, index) => ({ eventTime, trackId: index + 1, confidence: 0.7 })),
  summary: { sampledFrames: 40, evidenceFrames: 4, ballDetections: 6, trackCount: 2, stableTrackCount: 2, scanDurationSeconds: 20 },
});

test('debug endpoints expose sanitized candidate metadata and paginated trajectory evidence', async t => {
  const app = await fixture(t); await app.create();
  const project = app.services.projects.loadCurrent();
  project.clips = [{ id: 'automatic-5.000-0', name: '候选', source: 'automatic', start: 2, duration: 4, eventTime: 5, eventConfidence: 0.7, selected: true }];
  project.detectionResult = detectionResult('run-mtest-12345678', [5]);
  project.detectionResult.frames = Array.from({ length: 205 }, (_, index) => ({ time: index / 10, privatePath: app.root, detections: [{ classKey: 'sports_ball', label: '篮球', confidence: 0.8, x: 0.1, y: 0.2, width: 0.03, height: 0.03, trackId: index % 2 ? 1 : 2, internal: app.root }] }));
  app.services.projects.save(project);
  const metadata = await app.request('/current/debug/automatic-5.000-0');
  assert.equal(metadata.status, 200); assert.equal(metadata.data.debug.candidate.trackId, 1);
  assert.equal(JSON.stringify(metadata.data).includes(app.root), false);
  const current = await app.request('/current/debug/automatic-5.000-0/frames/current/0');
  assert.equal(current.status, 200); assert.ok(current.data.evidence.frames.every(frame => frame.time >= 2 && frame.time <= 6));
  assert.ok(current.data.evidence.frames.every(frame => frame.detections.every(item => item.trackId === 1)));
  const all = await app.request('/current/debug/automatic-5.000-0/frames/all/0');
  assert.equal(all.data.evidence.frames.length, 200); assert.equal(all.data.evidence.nextOffset, 200);
  assert.equal((await app.request('/current/debug/automatic-5.000-0/frames/all/200')).data.evidence.frames.length, 1);
});

test('debug endpoints reject manual, unknown, invalid cursor and unavailable source', async t => {
  const app = await fixture(t); const created = await app.create();
  let project = app.services.projects.loadCurrent(); project.clips = [{ id: 'manual', name: 'manual', source: 'manual', start: 1, duration: 2, selected: true }]; app.services.projects.save(project);
  assert.equal((await app.request('/current/debug/manual')).status, 404);
  assert.equal((await app.request('/current/debug/missing')).status, 404);
  assert.equal((await app.request('/current/debug/manual/frames/all/1000001')).status, 400);
  fs.unlinkSync(path.join(app.media, 'game.mp4'));
  assert.equal((await app.request('/current/debug/manual')).status, 409);
  assert.equal((await app.request('/current/debug/manual', 'POST', {})).status, 405);
  assert.ok(created.id);
});

test('full detection creates a server run, reports progress and atomically replaces automatic candidates', async t => {
  let received, resolve;
  const app = await fixture(t, { detectionService: { runFullVideo: options => { received = options; return new Promise(done => { resolve = done; }); } } });
  let project = await prepareDetection(app);
  let stored = app.services.projects.loadCurrent();
  stored.clips = [{ id: 'old-auto', source: 'automatic', start: 1, duration: 4, selected: true }, { id: 'manual', feedbackIdentity: 'manual-feedback', source: 'manual', start: 15, duration: 2, selected: true }];
  app.services.projects.save(stored); project = (await app.request()).data.project;
  const started = await app.request('/current/detection', 'POST', { revision: project.revision });
  assert.equal(started.status, 202); assert.equal(started.data.task.status, 'running');
  assert.match(received.runId, /^run-/); assert.equal(received.performanceMode, '均衡');
  received.onProgress({ phase: 'full-scan', completed: 10, total: 40, time: 5 });
  assert.ok(app.services.tasks.get().progress > 20); assert.equal(app.services.tasks.get().processedVideoSeconds, 5);
  resolve(detectionResult(received.runId)); await settle();
  stored = app.services.projects.loadCurrent();
  assert.deepEqual(stored.clips.map(clip => clip.source), ['automatic', 'automatic', 'manual']);
  assert.equal(stored.clips.some(clip => clip.id === 'old-auto'), false);
  assert.equal(stored.clips.find(clip => clip.id === 'manual').feedbackIdentity, 'manual-feedback');
  assert.equal(stored.setup.activePanel, 'results'); assert.equal(stored.setup.resultsStale, false);
  assert.equal(app.services.tasks.get().status, 'completed'); assert.equal(app.services.tasks.get().foundClips, 2);
  const record = app.services.detectionRecords.read(stored.id, received.runId);
  assert.equal(record.candidateCount, 2); assert.ok(record.candidates.every(item => item.candidateStableId));
});

test('detection start requires completed setup and rejects client supplied results', async t => {
  let calls = 0;
  const app = await fixture(t, { detectionService: { runFullVideo: () => { calls++; } } });
  const initial = await app.create();
  assert.equal((await app.request('/current/detection', 'POST', { revision: initial.revision })).status, 409);
  const ready = await prepareDetection(app);
  for (const body of [{ revision: ready.revision, runId: 'fake' }, { revision: ready.revision, goalCandidates: [] }, { revision: 'old' }]) assert.ok([400, 409].includes((await app.request('/current/detection', 'POST', body)).status));
  assert.equal(calls, 0);
});

test('cancelled detection terminates its process and late results cannot replace clips', async t => {
  let received, resolve, killed = 0;
  const app = await fixture(t, { detectionService: { runFullVideo: options => { received = options; return new Promise(done => { resolve = done; }); } } });
  const ready = await prepareDetection(app), before = app.services.projects.loadCurrent();
  const task = (await app.request('/current/detection', 'POST', { revision: ready.revision })).data.task;
  received.onProcess({ kill: () => { killed++; return true; } });
  assert.equal((await app.request('/current/detection/cancel', 'POST', { taskId: task.id })).data.task.status, 'cancelled');
  assert.equal(killed, 1); assert.equal(received.isCancelled(), true);
  resolve(detectionResult(received.runId)); await settle();
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  assert.equal(app.services.detectionRecords.read(before.id, received.runId), null);
});

test('live detection pause keeps the runner alive, freezes progress and commits only after resume', async t => {
  let received, resolve;
  const signals = [];
  const app = await fixture(t, { detectionService: { runFullVideo: options => { received = options; return new Promise(done => { resolve = done; }); } } });
  const ready = await prepareDetection(app);
  const before = app.services.projects.loadCurrent();
  const task = (await app.request('/current/detection', 'POST', { revision: ready.revision })).data.task;
  received.onProgress({ phase: 'full-scan', completed: 10, total: 40, time: 5 });
  const progress = app.services.tasks.get().progress;
  received.onProcess({ kill: signal => { signals.push(signal); return true; } });
  const paused = await app.request(`/current/tasks/${task.id}/pause`, 'POST', {});
  assert.equal(paused.status, 200); assert.equal(paused.data.task.status, 'paused');
  assert.deepEqual(signals, ['SIGSTOP']); assert.equal(received.isCancelled(), false);
  received.onProgress({ phase: 'full-scan', completed: 30, total: 40, time: 15 });
  assert.equal(app.services.tasks.get().progress, progress);
  resolve(detectionResult(received.runId)); await settle();
  assert.equal(app.services.tasks.get().status, 'paused');
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  const resumed = await app.request(`/current/tasks/${task.id}/resume`, 'POST', {});
  assert.equal(resumed.status, 200); assert.equal(resumed.data.task.status, 'running');
  assert.deepEqual(signals, ['SIGSTOP', 'SIGCONT']);
  await settle();
  assert.equal(app.services.tasks.get().status, 'completed');
  assert.equal(app.services.projects.loadCurrent().setup.activePanel, 'results');
});

test('task control rejects mismatches and requires explicit recovery after service restart', async t => {
  const app = await fixture(t);
  const ready = await prepareDetection(app);
  const task = app.services.tasks.create('detection', { projectId: ready.id, purpose: 'full-detection', revision: ready.revision });
  assert.equal((await app.request(`/current/tasks/wrong/pause`, 'POST', {})).data.error.code, 'TASK_CONFLICT');
  app.services.tasks.recoverAfterRestart();
  const resumed = await app.request(`/current/tasks/${task.id}/resume`, 'POST', {});
  assert.equal(resumed.status, 409); assert.equal(resumed.data.error.code, 'TASK_RECOVERY_REQUIRED');
  assert.equal(app.services.tasks.get().status, 'paused');
});

test('invalid or mismatched detection result fails without project writes or provenance', async t => {
  const invalidResults = [runId => detectionResult('run-wrong-00000000'), runId => ({ ...detectionResult(runId), model: {} }), runId => detectionResult(runId, [99])];
  for (const makeResult of invalidResults) {
    const app = await fixture(t, { detectionService: { runFullVideo: async options => makeResult(options.runId) } });
    const ready = await prepareDetection(app), before = app.services.projects.loadCurrent();
    await app.request('/current/detection', 'POST', { revision: ready.revision }); await settle();
    assert.equal(app.services.tasks.get().status, 'failed'); assert.deepEqual(app.services.projects.loadCurrent(), before);
  }
});

test('source or project changes during full detection discard completed output', async t => {
  for (const change of ['file', 'project']) {
    let resolve, received;
    const app = await fixture(t, { detectionService: { runFullVideo: options => { received = options; return new Promise(done => { resolve = done; }); } } });
    const ready = await prepareDetection(app);
    await app.request('/current/detection', 'POST', { revision: ready.revision });
    if (change === 'file') fs.writeFileSync(path.join(app.media, 'game.mp4'), 'changed-detection');
    else app.services.projects.save({ ...app.services.projects.loadCurrent(), name: 'external detection edit' });
    const before = app.services.projects.loadCurrent(); resolve(detectionResult(received.runId)); await settle();
    assert.equal(app.services.tasks.get().status, 'failed'); assert.deepEqual(app.services.projects.loadCurrent(), before);
  }
});

test('explicit re-detection creates a new run while the previous immutable record remains', async t => {
  const runs = [];
  const app = await fixture(t, { detectionService: { runFullVideo: async options => { runs.push(options.runId); return detectionResult(options.runId, [5 + runs.length]); } } });
  let project = await prepareDetection(app);
  await app.request('/current/detection', 'POST', { revision: project.revision }); await settle();
  project = (await app.request()).data.project;
  await app.request('/current/detection', 'POST', { revision: project.revision }); await settle();
  assert.equal(runs.length, 2); assert.notEqual(runs[0], runs[1]);
  const stored = app.services.projects.loadCurrent();
  assert.equal(stored.detectionResult.runId, runs[1]);
  assert.ok(app.services.detectionRecords.read(stored.id, runs[0]));
  assert.ok(app.services.detectionRecords.read(stored.id, runs[1]));
});

test('ball validation executes asynchronously, publishes real progress and saves setup without candidates', async t => {
  let resolve, received;
  const app = await fixture(t, { detectionService: { validateManualBall: options => { received = options; return new Promise(done => { resolve = done; }); } } });
  const project = await prepareBall(app);
  const before = app.services.projects.loadCurrent();
  const response = await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark });
  assert.equal(response.status, 202);
  assert.equal(response.data.task.status, 'running');
  assert.equal(received.videoPath, before.sourceVideo.path);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  received.onProgress({ completed: 1, total: 2 });
  const snapshot = await fetch(`${app.origin}/api/v1/tasks/current`, { headers: { [SESSION_HEADER]: app.server.sessionToken } }).then(r => r.json());
  assert.equal(snapshot.task.progress, 49.5);
  assert.equal(JSON.stringify(snapshot).includes(app.root), false);
  assert.equal((await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark })).status, 409);
  resolve(validationResult()); await settle();
  const saved = (await app.request()).data.project;
  assert.equal(saved.setup.activePanel, 'source-preview');
  assert.equal(saved.setup.ballValidation.status, 'valid');
  assert.equal(saved.clips.length, 0);
  assert.equal(app.services.tasks.get().status, 'completed');
  assert.equal(app.services.projects.loadCurrent().ballTrackingResult.goalCandidates.length, 0);
});

test('ball validation gates reject forged results, invalid marks and missing setup without writes', async t => {
  let calls = 0;
  const app = await fixture(t, { detectionService: { validateManualBall: () => { calls++; } } });
  const initial = await app.create();
  assert.equal((await app.request('/current/ball-validation', 'POST', { revision: initial.revision, ballMark })).status, 409);
  let project = app.services.projects.loadCurrent();
  project.hoopRegion = { x: 0.4, y: 0.4, width: 0.1, height: 0.1 }; project.regionConfirmed = true;
  app.services.projects.save(project);
  project = (await app.request()).data.project;
  assert.equal((await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark })).status, 409);
  project = (await app.request('/current/setup', 'POST', { revision: project.revision, action: 'open-ball' })).data.project;
  const before = app.services.projects.loadCurrent();
  for (const body of [{ revision: project.revision, ballMark, ballValidation: { status: 'valid' } }, { revision: project.revision, ballMark: { ...ballMark, time: 999 } }, { revision: project.revision, ballMark: { ...ballMark, width: -1 } }, { revision: 'old', ballMark }]) {
    assert.ok([400, 409].includes((await app.request('/current/ball-validation', 'POST', body)).status));
  }
  assert.equal(calls, 0); assert.deepEqual(app.services.projects.loadCurrent(), before);
});

test('cancelled validation terminates process, keeps project and rejects writes until runner settles', async t => {
  let resolve, received, killed = 0;
  const app = await fixture(t, { detectionService: { validateManualBall: options => { received = options; return new Promise(done => { resolve = done; }); } } });
  const project = await prepareBall(app), before = app.services.projects.loadCurrent();
  const task = (await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark })).data.task;
  received.onProcess({ kill: () => { killed++; return true; } });
  assert.equal((await app.request('/current/ball-validation/cancel', 'POST', { taskId: 'wrong' })).status, 409);
  assert.equal((await app.request('/current/ball-validation/cancel', 'POST', { taskId: task.id })).data.task.status, 'cancelled');
  assert.equal(killed, 1); assert.equal(received.isCancelled(), true);
  received.onProcess({ kill: () => { killed++; return true; } });
  assert.equal(killed, 2);
  assert.equal((await app.request('/current', 'PATCH', { revision: project.revision, name: 'blocked' })).status, 409);
  resolve(validationResult()); await settle();
  assert.equal(app.services.tasks.get().status, 'cancelled');
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  assert.equal((await app.request('/current', 'PATCH', { revision: project.revision, name: 'allowed' })).status, 200);
});

test('invalid local track remains incomplete and is persisted rather than resurrecting old validation', async t => {
  const app = await fixture(t, { detectionService: { validateManualBall: async () => validationResult(0) } });
  await prepareBall(app);
  const old = app.services.projects.loadCurrent();
  old.ballMark = ballMark; old.ballTrackingResult = validationResult();
  old.setup.ballValidation = { status: 'valid', start: 3.75, end: 6.25, trackedFrames: 2, checkedAt: new Date().toISOString() };
  app.services.projects.save(old);
  const project = (await app.request()).data.project;
  await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark }); await settle();
  const saved = (await app.request()).data.project;
  assert.equal(saved.setup.activePanel, 'ball-marking');
  assert.equal(saved.setup.ballValidation.status, 'invalid');
  const reopened = createCoreServices({ dataDirectory: path.join(app.root, 'data'), createVideoFile: async () => null }).projects.loadCurrent();
  assert.equal(reopened.setup.ballValidation.status, 'invalid');
  assert.equal(app.services.tasks.get().status, 'completed');
});

test('failed runner and unexpected candidates never modify project or leak errors', async t => {
  for (const runner of [async () => { throw new Error('/private/secret'); }, async () => ({ ...validationResult(), goalCandidates: [{ eventTime: 5 }] })]) {
    const app = await fixture(t, { detectionService: { validateManualBall: runner } });
    const project = await prepareBall(app), before = app.services.projects.loadCurrent();
    await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark }); await settle();
    assert.equal(app.services.tasks.get().status, 'failed');
    assert.deepEqual(app.services.projects.loadCurrent(), before);
    assert.equal(JSON.stringify(app.services.tasks.get()).includes('/private/secret'), false);
  }
});

test('source or project changes during inference discard the result', async t => {
  for (const change of ['file', 'project']) {
    let resolve;
    const app = await fixture(t, { detectionService: { validateManualBall: () => new Promise(done => { resolve = done; }) } });
    const project = await prepareBall(app);
    await app.request('/current/ball-validation', 'POST', { revision: project.revision, ballMark });
    if (change === 'file') fs.writeFileSync(path.join(app.media, 'game.mp4'), 'changed');
    else app.services.projects.save({ ...app.services.projects.loadCurrent(), name: 'external edit' });
    const before = app.services.projects.loadCurrent();
    resolve(validationResult()); await settle();
    assert.equal(app.services.tasks.get().status, 'failed');
    assert.deepEqual(app.services.projects.loadCurrent(), before);
  }
});

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-project-api-'));
  const media = path.join(root, 'media'); fs.mkdirSync(media);
  fs.writeFileSync(path.join(media, 'game.mp4'), 'fixture-not-video');
  const createVideoFile = async file => ({ path: file, name: 'game.mp4', duration: 20, width: 1280, height: 720, fps: 30, fingerprintV2: 'content-v2' });
  const services = createCoreServices({ dataDirectory: path.join(root, 'data'), createVideoFile });
  const registry = createLocalFileRegistry({ assetDirectories: [{ id: 'media', path: media }], outputDirectories: [{ id: 'out', path: root }] });
  const [asset] = registry.refreshAssets();
  const api = createLocalProjectApi({ services, fileRegistry: registry, createVideoFile, ...options });
  const server = createLocalWebServer({ staticDirectory: root, projectApi: api, taskController: services.tasks });
  const { origin } = await server.start();
  t.after(async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  async function request(suffix = '/current', method = 'GET', body, headers = {}) {
    const response = await fetch(`${origin}/api/v1/projects${suffix}`, { method, headers: { [SESSION_HEADER]: server.sessionToken, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  async function create() { const result = await request('', 'POST', { assetId: asset.id }); assert.equal(result.status, 201); return result.data.project; }
  return { root, media, services, registry, api, request, create, asset, origin, server };
}

test('project API creates by authorized asset and restores without exposing paths', async t => {
  const app = await fixture(t);
  assert.equal((await app.request()).data.project, null);
  assert.equal((await app.request('', 'POST', { assetId: 'unknown' })).status, 404);
  assert.equal((await app.request('', 'POST', { path: '/etc/passwd' })).status, 400);
  const created = await app.create();
  assert.equal(created.sourceVideo.assetId, app.asset.id);
  assert.equal(JSON.stringify(created).includes(app.root), false);
  assert.equal((await app.request()).data.project.id, created.id);
  assert.equal((await app.request('', 'POST', { assetId: app.asset.id })).status, 409);
  assert.equal(app.services.projects.loadCurrent().id, created.id);
  assert.equal((await app.request('/other')).status, 404);
  const restarted = createLocalProjectApi({ services: app.services, fileRegistry: app.registry, createVideoFile: async () => null });
  assert.equal((await restarted.handle('GET', '/api/v1/projects/current')).data.project.id, created.id);
});

test('compatible preview runs as a cancellable task and exposes only a safe cached media id', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-preview-api-'));
  const previewPath = path.join(root, 'preview.mp4');
  let ready = false, resolve;
  const previewService = {
    current: video => ({ previewPath: ready ? previewPath : null, previewReady: ready, complete: ready, thumbnailUrl: ready ? 'data:image/jpeg;base64,anBlZw==' : null }),
    prepare: (_video, options) => new Promise(done => {
      resolve = () => { fs.writeFileSync(previewPath, 'preview'); ready = true; options.onProgress(100); done(previewService.current()); };
      options.onProgress(40);
    }),
  };
  const app = await fixture(t, { previewService }); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = await app.create();
  const started = await app.request('/current/preview', 'POST', { revision: project.revision });
  assert.equal(started.status, 202); assert.equal(started.data.task.type, 'preview'); assert.equal(started.data.task.status, 'running');
  resolve(); await settle();
  assert.equal(app.services.tasks.get().status, 'completed');
  const restored = (await app.request()).data.project;
  assert.equal(restored.sourceVideo.previewReady, true);
  assert.match(restored.sourceVideo.previewAssetId, /^asset_[a-f0-9]{32}$/);
  assert.match(restored.sourceVideo.thumbnailUrl, /^data:image\/jpeg;base64,/);
  assert.equal(JSON.stringify(restored).includes(root), false);
  const cached = await app.request('/current/preview', 'POST', { revision: restored.revision });
  assert.equal(cached.status, 200); assert.equal(cached.data.project.sourceVideo.previewAssetId, restored.sourceVideo.previewAssetId);
});

test('cancelled compatible preview cannot publish a late completed task', async t => {
  let resolve;
  const previewService = {
    current: () => ({ previewPath: null, previewReady: false, complete: false, thumbnailUrl: null }),
    prepare: (_video, options) => new Promise(done => { resolve = done; options.onProcess({ kill() {} }); }),
  };
  const app = await fixture(t, { previewService }); const project = await app.create();
  const started = await app.request('/current/preview', 'POST', { revision: project.revision });
  const cancelled = await app.request('/current/preview/cancel', 'POST', { taskId: started.data.task.id });
  assert.equal(cancelled.data.task.status, 'cancelled');
  resolve({ complete: true }); await settle();
  assert.equal(app.services.tasks.get().status, 'cancelled');
});

test('removing the source clears project state and invalidates a running task before late completion', async t => {
  let resolve;
  const previewService = {
    current: () => ({ previewPath: null, previewReady: false, complete: false, thumbnailUrl: null }),
    prepare: (_video, options) => new Promise(done => { resolve = done; options.onProcess({ kill() {} }); }),
  };
  const app = await fixture(t, { previewService });
  const project = await app.create();
  const stored = app.services.projects.loadCurrent();
  stored.hoopRegion = { x: 0.4, y: 0.4, width: 0.1, height: 0.1 };
  stored.regionConfirmed = true;
  stored.clips = [{ id: 'clip', name: '片段', source: 'manual', start: 1, duration: 2, selected: true }];
  app.services.projects.save(stored);
  const current = (await app.request()).data.project;
  const started = await app.request('/current/preview', 'POST', { revision: current.revision });
  assert.equal(started.status, 202);
  const removed = await app.request('/current/source', 'DELETE', { revision: current.revision });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.project.sourceVideo, null);
  assert.deepEqual(removed.data.project.clips, []);
  assert.equal(removed.data.project.regionConfirmed, false);
  assert.equal(app.services.tasks.get().status, 'cancelled');
  resolve({ complete: true }); await settle();
  assert.equal(app.services.tasks.get().status, 'cancelled');
  assert.equal(app.services.projects.loadCurrent().sourceVideo, null);
  assert.equal((await app.request('/current/source', 'DELETE', { revision: current.revision })).status, 409);
  assert.equal((await app.request('/current/source', 'POST', { revision: removed.data.project.revision })).status, 405);
});

test('source relocation previews without writing and preserves project state for a matching video', async t => {
  const app = await fixture(t); await app.create();
  const stored = app.services.projects.loadCurrent();
  stored.clips = [{ id: 'manual', name: 'manual', source: 'manual', start: 1, duration: 2, selected: true, feedbackIdentity: 'manual-relocate' }];
  app.services.projects.save(stored);
  fs.writeFileSync(path.join(app.media, 'moved.mp4'), 'same-content-location');
  const asset = app.registry.refreshAssets().find(item => item.name === 'moved.mp4');
  const revision = (await app.request()).data.project.revision;
  const before = app.services.projects.loadCurrent();
  const preview = await app.request('/current/relocate/preview', 'POST', { revision, assetId: asset.id });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.comparison.requiresConfirmation, false);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  assert.equal(JSON.stringify(preview.data).includes(app.root), false);
  const committed = await app.request('/current/relocate/commit', 'POST', { revision, assetId: asset.id, confirmationToken: preview.data.confirmationToken });
  assert.equal(committed.status, 200);
  assert.equal(committed.data.project.sourceVideo.name, 'moved.mp4');
  assert.equal(app.services.projects.loadCurrent().clips[0].feedbackIdentity, 'manual-relocate');
  assert.equal(JSON.stringify(committed.data).includes(app.root), false);
});

test('mismatched source relocation requires a bound live confirmation and clears stale detection only after commit', async t => {
  const app = await fixture(t); await app.create();
  const stored = app.services.projects.loadCurrent();
  stored.clips = [{ id: 'auto', name: 'auto', source: 'automatic', start: 5, duration: 4, selected: true, eventTime: 7 }];
  stored.detectionResult = { runId: 'run-before-relocate' };
  app.services.projects.save(stored);
  const before = app.services.projects.loadCurrent();
  fs.writeFileSync(path.join(app.media, 'short.mp4'), 'short');
  const asset = app.registry.refreshAssets().find(item => item.name === 'short.mp4');
  let clock = 1000;
  const createVideoFile = async file => ({ path: file, name: path.basename(file), duration: path.basename(file) === 'short.mp4' ? 6 : 20, width: 1280, height: 720, fps: 30 });
  const options = { services: app.services, fileRegistry: app.registry, createVideoFile, now: () => clock };
  const api = createLocalProjectApi(options);
  const revision = (await api.handle('GET', '/api/v1/projects/current')).data.project.revision;
  const body = { revision, assetId: asset.id };
  const preview = await api.handle('POST', '/api/v1/projects/current/relocate/preview', body);
  assert.equal(preview.data.comparison.requiresConfirmation, true);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  await assert.rejects(createLocalProjectApi(options).handle('POST', '/api/v1/projects/current/relocate/commit', { ...body, confirmationToken: preview.data.confirmationToken }), error => error.code === 'CONFIRMATION_REQUIRED');
  clock += 300000;
  await assert.rejects(api.handle('POST', '/api/v1/projects/current/relocate/commit', { ...body, confirmationToken: preview.data.confirmationToken }), error => error.code === 'CONFIRMATION_REQUIRED');
  const fresh = await api.handle('POST', '/api/v1/projects/current/relocate/preview', body);
  const committed = await api.handle('POST', '/api/v1/projects/current/relocate/commit', { ...body, confirmationToken: fresh.data.confirmationToken });
  assert.equal(committed.data.project.sourceVideo.duration, 6);
  assert.equal(committed.data.project.detectionResult, undefined);
  assert.ok(committed.data.project.clips[0].start + committed.data.project.clips[0].duration <= 6);
});

test('project DTO exposes only product-safe restore fields needed by the Web client', async t => {
  const app = await fixture(t); await app.create();
  const stored = app.services.projects.loadCurrent();
  Object.assign(stored.sourceVideo, { size: 123456, videoCodec: 'h264', audioCodec: 'aac', sampleAspectRatio: '1:1', displayAspectRatio: '16:9' });
  stored.activeClipId = 'candidate-1';
  stored.settings.performanceMode = '高性能';
  stored.view.rightPanelCollapsed = true;
  stored.clips = [{
    id: 'candidate-1', name: '进球候选 1', source: 'automatic', start: 2, duration: 4,
    selected: true, eventTime: 5, eventConfidence: 0.73, confidence: '高可信进球',
    goalInterval: { start: 4.8, end: 5.2, method: 'test', uncertain: false },
    candidateStableId: 'private-stable-id', feedbackIdentity: 'private-feedback-id',
  }];
  stored.detectionResult = { privatePath: app.root, frames: [{ privatePath: app.root }] };
  stored.ballTrackingResult = { privatePath: app.root };
  stored.candidateReviews = [{ videoPath: path.join(app.root, 'private.mp4') }];
  app.services.projects.save(stored);

  const project = (await app.request()).data.project;
  assert.equal(project.sourceVideo.size, 123456);
  assert.equal(project.sourceVideo.videoCodec, 'h264');
  assert.equal(project.sourceVideo.audioCodec, 'aac');
  assert.equal(project.sourceVideo.sampleAspectRatio, '1:1');
  assert.equal(project.sourceVideo.displayAspectRatio, '16:9');
  assert.equal(project.activeClipId, 'candidate-1');
  assert.equal(project.export.outputDirectoryLabel, null);
  assert.equal(project.settings.performanceMode, '高性能');
  assert.equal(project.view.rightPanelCollapsed, true);
  assert.equal(project.clips[0].eventConfidence, 0.73);
  assert.equal(project.clips[0].candidateStableId, undefined);
  assert.equal(project.clips[0].feedbackIdentity, undefined);
  assert.equal(project.detectionResult, undefined);
  assert.equal(project.ballTrackingResult, undefined);
  assert.equal(project.candidateReviews, undefined);
  assert.equal(JSON.stringify(project).includes(app.root), false);
});

test('hoop localization runs against the registered source and persists only validated candidates', async t => {
  let received;
  const localization = {
    candidates: [{ id: 'hoop-1', region: { x: 0.4, y: 0.2, width: 0.1, height: 0.12 }, confidence: 0.88, supportFrames: 4 }],
    representativeTime: 6,
  };
  const app = await fixture(t, { ffmpegPath: '/fixture/ffmpeg', detectionService: {
    locateHoops: async options => { received = options; options.onProgress({ completed: 2, total: 4 }); return localization; },
  } });
  let project = await app.create();
  project = (await app.request('/current/setup', 'POST', { revision: project.revision, action: 'open-hoop' })).data.project;
  const located = await app.request('/current/hoop-location', 'POST', { revision: project.revision });
  assert.equal(located.status, 200, JSON.stringify(located.data));
  assert.equal(received.videoPath, fs.realpathSync(path.join(app.media, 'game.mp4')));
  assert.equal(received.ffmpegPath, '/fixture/ffmpeg');
  assert.deepEqual(located.data.localization, localization);
  assert.deepEqual(located.data.project.hoopCandidates, localization.candidates);
  assert.deepEqual(app.services.projects.loadCurrent().hoopCandidates, localization.candidates);
  assert.equal(app.services.tasks.get().status, 'completed');
  assert.equal(JSON.stringify(located.data).includes(app.root), false);
  assert.equal((await app.request('/current/hoop-location', 'POST', { revision: project.revision, videoPath: '/private/forged.mp4' })).status, 400);
});

test('hoop localization cancellation cannot publish late candidates', async t => {
  let release;
  const app = await fixture(t, { ffmpegPath: '/fixture/ffmpeg', detectionService: {
    locateHoops: options => new Promise(resolve => { release = () => resolve({
      candidates: [{ id: 'hoop-1', region: { x: 0.4, y: 0.2, width: 0.1, height: 0.12 }, confidence: 0.88, supportFrames: 4 }],
      representativeTime: 6,
    }); options.onProgress({ completed: 1, total: 4 }); }),
  } });
  let project = await app.create();
  project = (await app.request('/current/setup', 'POST', { revision: project.revision, action: 'open-hoop' })).data.project;
  const pending = app.api.handle('POST', '/api/v1/projects/current/hoop-location', { revision: project.revision });
  const task = app.services.tasks.get();
  assert.equal(task.type, 'hoop-location');
  await assert.rejects(app.api.handle('POST', '/api/v1/projects/current/hoop-location/cancel', { taskId: 'wrong' }), error => error.code === 'TASK_CONFLICT');
  assert.equal((await app.api.handle('POST', '/api/v1/projects/current/hoop-location/cancel', { taskId: task.id })).data.task.status, 'cancelled');
  release();
  const result = await pending;
  assert.equal(result.data.cancelled, true);
  assert.deepEqual(app.services.projects.loadCurrent().hoopCandidates, []);
  assert.equal(app.services.tasks.get().status, 'cancelled');
});

test('clip thumbnails use the registered source and return only clip ids plus JPEG data URLs', async t => {
  let received;
  const app = await fixture(t, { thumbnailService: { generate: async (project, sourcePath) => {
    received = { project, sourcePath };
    return project.clips.map(clip => ({ clipId: clip.id, thumbnailUrl: 'data:image/jpeg;base64,/9j/2Q==' }));
  } } });
  await app.create();
  const stored = app.services.projects.loadCurrent();
  stored.clips = [{ id: 'candidate-1', name: '候选', source: 'automatic', start: 2, duration: 4, selected: true }];
  app.services.projects.save(stored);
  const result = await app.request('/current/clips/thumbnails');
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.deepEqual(result.data.thumbnails, [{ clipId: 'candidate-1', thumbnailUrl: 'data:image/jpeg;base64,/9j/2Q==' }]);
  assert.equal(received.sourcePath, fs.realpathSync(path.join(app.media, 'game.mp4')));
  assert.equal(JSON.stringify(result.data).includes(app.root), false);
  assert.equal((await app.request('/current/clips/thumbnails', 'POST', {})).status, 405);
});

test('project patch saves whitelisted state, rejects stale revisions and forged detection', async t => {
  const app = await fixture(t); const initial = await app.create();
  const stored = app.services.projects.loadCurrent();
  stored.clips = [{ id: 'active', name: '当前片段', source: 'manual', start: 1, duration: 2, selected: true }];
  app.services.projects.save(stored);
  const current = (await app.request()).data.project;
  const saved = await app.request(`/${initial.id}`, 'PATCH', { revision: current.revision, name: 'Test project', activeClipId: 'active', view: { committedPlaybackTime: 9, timelineVisibleSeconds: 5, rightPanelCollapsed: true, muted: true }, export: { outputDirectoryId: 'out', quality: '1080p', mode: 'individual' }, settings: { performanceMode: '高性能' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.project.export.outputDirectoryId, 'out');
  assert.equal(saved.data.project.export.outputDirectoryLabel, path.basename(app.root));
  assert.equal(saved.data.project.view.committedPlaybackTime, 9);
  assert.equal(saved.data.project.view.timelineVisibleSeconds, 5);
  assert.equal(saved.data.project.view.rightPanelCollapsed, true);
  assert.equal(saved.data.project.activeClipId, 'active');
  assert.equal(saved.data.project.settings.performanceMode, '高性能');
  assert.equal(app.services.projects.loadCurrent().export.directory, fs.realpathSync(app.root));
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: current.revision, name: 'stale' })).status, 409);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, detectionResult: { runId: 'fake' } })).status, 400);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, export: { directory: '/etc' } })).status, 400);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, activeClipId: 'missing' })).status, 400);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, view: { timelineVisibleSeconds: 7 } })).status, 400);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, settings: { performanceMode: 'turbo' } })).status, 400);
  assert.equal(app.services.projects.loadCurrent().name, 'Test project');
});

test('invalid selection batch is atomic and tasks block mutations', async t => {
  const app = await fixture(t); await app.create();
  let project = app.services.projects.loadCurrent();
  project.clips = [{ id: 'one', name: 'one', source: 'manual', start: 1, duration: 3, selected: false }];
  app.services.projects.save(project);
  const current = (await app.request()).data.project;
  const result = await app.request('/current', 'PATCH', { revision: current.revision, selections: [{ clipId: 'one', selected: true }, { clipId: 'missing', selected: true }] });
  assert.equal(result.status, 400); assert.equal(app.services.projects.loadCurrent().clips[0].selected, false);
  assert.equal((await app.request('/current', 'PATCH', { revision: current.revision, selections: [{ clipId: 'one', selected: true }] })).status, 200);
  app.services.tasks.create('detection', {});
  assert.equal((await app.request('/current', 'PATCH', { revision: current.revision, name: 'busy' })).status, 409);
});

async function seedManual(app) {
  await app.create(); const project = app.services.projects.loadCurrent();
  project.clips = [{ id: 'manual', name: 'manual', source: 'manual', start: 1, duration: 3, selected: false, feedbackIdentity: 'manual-stable-identity' }];
  app.services.projects.save(project);
  return (await app.request()).data.project;
}

test('manual feedback derives identity and range, remains immutable after editing, can be revoked', async t => {
  const app = await fixture(t); const current = await seedManual(app);
  const body = { revision: current.revision, clipId: 'manual', status: 'confirmed_goal' };
  const first = await app.request('/current/feedback', 'POST', body); assert.equal(first.status, 201);
  assert.equal(first.data.feedback.clipId, 'manual');
  assert.equal(first.data.feedback.candidateStableId, undefined);
  assert.equal(first.data.project.clips[0].missedGoal, true);
  const snapshot = app.services.feedback.list(current.id)[0];
  assert.equal(snapshot.eventTime, undefined); assert.equal(snapshot.missedGoal, true);
  assert.deepEqual(snapshot.clipRange, { start: 1, end: 4 });
  assert.equal(snapshot.candidateStableId, 'manual-stable-identity');
  assert.equal(app.services.projects.loadCurrent().clips[0].selected, false);
  assert.equal((await app.request('/current/feedback', 'POST', body)).status, 409);
  const project = app.services.projects.loadCurrent(); project.clips[0].start = 2; app.services.projects.save(project);
  body.revision = (await app.request()).data.project.revision;
  assert.equal((await app.request('/current/feedback', 'POST', body)).status, 409);
  assert.deepEqual(app.services.feedback.list(current.id)[0].clipRange, { start: 1, end: 4 });
  const list = await app.request('/current/feedback'); assert.equal(list.data.feedback.length, 1);
  assert.equal((await app.request(`/other/feedback/${snapshot.id}`, 'DELETE', { revision: body.revision })).status, 404);
  const removed = await app.request(`/current/feedback/${snapshot.id}`, 'DELETE', { revision: body.revision });
  assert.equal(removed.data.deleted, true);
  assert.equal(removed.data.project.clips[0].missedGoal, false);
  assert.equal((await app.request('/current/feedback', 'POST', body)).status, 201);
});

test('feedback rejects forged provenance, invalid reasons, missing clips and unauthorized media', async t => {
  const app = await fixture(t); const current = await seedManual(app);
  const body = { revision: current.revision, clipId: 'manual', status: 'confirmed_goal' };
  for (const extra of [{ runId: 'fake' }, { candidateStableId: 'fake' }, { algorithm: {} }, { eventTime: 7 }]) {
    assert.equal((await app.request('/current/feedback', 'POST', { ...body, ...extra })).status, 400);
  }
  assert.equal((await app.request('/current/feedback', 'POST', { ...body, clipId: 'no' })).status, 404);
  assert.equal((await app.request('/current/feedback', 'POST', { ...body, status: 'false_positive', reason: 'bad' })).status, 400);
  fs.renameSync(path.join(app.media, 'game.mp4'), path.join(app.media, 'removed.txt'));
  assert.equal((await app.request()).data.project.sourceStatus, 'unavailable');
  const unavailable = await app.request('/current/feedback', 'POST', body);
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.error.message, '素材不可用或识别结果已过期');
  assert.equal(JSON.stringify(unavailable.data).includes('授权'), false);
  assert.equal(app.services.feedback.list(current.id).length, 0);
});

test('project HTTP guards enforce authentication, JSON size/type and malformed input', async t => {
  const app = await fixture(t);
  assert.equal((await app.request('/current', 'GET', undefined, { [SESSION_HEADER]: '' })).status, 401);
  assert.equal((await app.request('', 'POST', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await app.request('', 'POST', { name: 'x'.repeat(66000) })).status, 413);
  const malformed = await fetch(`${app.origin}/api/v1/projects`, { method: 'POST', headers: { [SESSION_HEADER]: app.server.sessionToken, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal(app.services.projects.loadCurrent(), null);
});

test('automatic feedback uses stored batch provenance and keeps previous batches unchanged', async t => {
  const app = await fixture(t); await app.create();
  const project = app.services.projects.loadCurrent();
  const stableId = 'video.automatic.5000.1';
  project.clips = [{ id: 'auto', source: 'automatic', start: 2, duration: 4, eventTime: 5, candidateStableId: stableId }];
  const firstRun = 'run-first-12345678';
  project.detectionResult = { runId: firstRun, model: { algorithm: { detector: { ruleVersion: 'untrusted-page' } } } };
  app.services.projects.save(project);
  app.services.detectionRecords.write(project.id, { recordId: `dr-${firstRun}`, runId: firstRun, status: 'complete', source: 'automatic', videoIdentity: 'content-v2', candidates: [{ candidateStableId: stableId }], algorithm: { detector: { ruleVersion: 'frozen-rule', status: 'executed' } } });
  let body = { revision: (await app.request()).data.project.revision, clipId: 'auto', status: 'false_positive', reason: 'wrong_track' };
  assert.equal((await app.request('/current/feedback', 'POST', body)).status, 201);
  const first = app.services.feedback.list(project.id)[0];
  assert.equal(first.algorithm.detector.ruleVersion, 'frozen-rule'); assert.equal(first.attribution.linked, true);
  assert.equal(first.reason, 'wrong_track');
  const next = app.services.projects.loadCurrent(); next.detectionResult.runId = 'run-second-87654321'; app.services.projects.save(next);
  body.revision = (await app.request()).data.project.revision;
  assert.equal((await app.request('/current/feedback', 'POST', body)).status, 201);
  const snapshots = app.services.feedback.list(project.id);
  assert.equal(snapshots.length, 2);
  const second = snapshots.find(item => item.runId !== firstRun);
  assert.equal(second.algorithm, null); assert.equal(second.attribution.reason, 'record_missing');
  assert.deepEqual(snapshots.find(item => item.runId === firstRun), first);
});

test('concurrent project creation is rejected without overwriting the winner', async t => {
  const app = await fixture(t);
  let release;
  const api = createLocalProjectApi({ services: app.services, fileRegistry: app.registry, createVideoFile: async file => {
    await new Promise(resolve => { release = resolve; });
    return { path: file, name: 'game.mp4', duration: 20, width: 1280, height: 720, fps: 30 };
  } });
  const first = api.handle('POST', '/api/v1/projects', { assetId: app.asset.id });
  await assert.rejects(api.handle('POST', '/api/v1/projects', { assetId: app.asset.id }), error => error.code === 'PROJECT_BUSY');
  release(); assert.equal((await first).status, 201);
});

async function seedRanges(app) {
  await app.create();
  const project = app.services.projects.loadCurrent();
  project.clips = [
    { id: 'left', name: 'Left', source: 'automatic', start: 1, duration: 3, eventTime: 2, aiStart: 1, aiDuration: 3 },
    { id: 'middle', name: 'Middle', source: 'automatic', start: 4, duration: 3, eventTime: 5, aiStart: 3, aiDuration: 5, candidateStableId: 'stable-middle' },
    { id: 'right', name: 'Right', source: 'automatic', start: 7, duration: 3, eventTime: 9, aiStart: 7, aiDuration: 3 },
  ];
  project.view.committedPlaybackTime = 4;
  app.services.projects.save(project);
  return { revision: (await app.request()).data.project.revision, clipId: 'middle', context: 'clip', action: 'resize', start: 3, duration: 5 };
}

test('range preview does not write; confirmation atomically adjusts both neighbors and preserves AI identity', async t => {
  const app = await fixture(t); const body = await seedRanges(app);
  const before = app.services.projects.loadCurrent();
  const preview = await app.request('/current/clip-range/preview', 'POST', body);
  assert.equal(preview.status, 200); assert.equal(preview.data.status, 'needs-confirmation');
  assert.equal(preview.data.changes.length, 3);
  assert.deepEqual(app.services.projects.loadCurrent(), before); // cancel = no commit, nothing was written
  assert.equal((await app.request('/current/clip-range/commit', 'POST', body)).status, 409);
  const confirmed = await app.request('/current/clip-range/commit', 'POST', { ...body, confirmationToken: preview.data.confirmationToken });
  assert.equal(confirmed.status, 200);
  const after = app.services.projects.loadCurrent();
  assert.deepEqual(after.clips.map(c => [c.start, c.duration]), [[1, 2], [3, 5], [8, 2]]);
  assert.deepEqual(after.clips.map(c => [c.aiStart, c.aiDuration, c.candidateStableId]), before.clips.map(c => [c.aiStart, c.aiDuration, c.candidateStableId]));
  assert.equal((await app.request('/current/clip-range/commit', 'POST', { ...body, confirmationToken: preview.data.confirmationToken })).status, 409);
});

test('source timeline blocks neighbor shifts; touching boundaries is allowed', async t => {
  const app = await fixture(t); const body = await seedRanges(app);
  const before = app.services.projects.loadCurrent();
  const blocked = await app.request('/current/clip-range/preview', 'POST', { ...body, context: 'source' });
  assert.equal(blocked.status, 409); assert.equal(blocked.data.error.code, 'RANGE_BLOCKED');
  assert.match(blocked.data.error.requestId, /^[a-f0-9]{24}$/);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  const touching = await app.request('/current/clip-range/preview', 'POST', { ...body, context: 'source', start: 4, duration: 3 });
  assert.equal(touching.data.status, 'ready');
});

test('range confirmation binds exact intent and project revision, rejects invalid bounds', async t => {
  const app = await fixture(t); const body = await seedRanges(app);
  const preview = await app.request('/current/clip-range/preview', 'POST', body);
  const token = preview.data.confirmationToken;
  assert.equal((await app.request('/current/clip-range/commit', 'POST', { ...body, start: 3.1, confirmationToken: token })).status, 409);
  for (const range of [{ start: -1, duration: 3 }, { start: 4, duration: 0 }, { start: 4, duration: -1 }, { start: 4, duration: 18 }, { start: 0, duration: 10 }, { start: 1.5, duration: 5 }]) {
    assert.equal((await app.request('/current/clip-range/preview', 'POST', { ...body, ...range })).status, 409);
  }
  assert.equal((await app.request('/current/clip-range/preview', 'POST', { ...body, start: '3' })).status, 400);
  await app.request('/current', 'PATCH', { revision: body.revision, name: 'Changed' });
  const stale = await app.request('/current/clip-range/commit', 'POST', { ...body, confirmationToken: token });
  assert.equal(stale.status, 409); assert.equal(stale.data.error.code, 'PROJECT_CONFLICT');
});

test('restore AI uses persisted range and conflict flow; left trim clamps playback to new start', async t => {
  const app = await fixture(t); const body = await seedRanges(app);
  const trim = { ...body, start: 4.5, duration: 2.5 };
  const preview = await app.request('/current/clip-range/preview', 'POST', trim);
  await app.request('/current/clip-range/commit', 'POST', { ...trim, confirmationToken: preview.data.confirmationToken });
  assert.equal(app.services.projects.loadCurrent().view.committedPlaybackTime, 4.5);
  const restore = { revision: (await app.request()).data.project.revision, clipId: 'middle', context: 'clip', action: 'restore-ai' };
  assert.equal((await app.request('/current/clip-range/preview', 'POST', { ...restore, start: 0 })).status, 400);
  const ai = await app.request('/current/clip-range/preview', 'POST', restore);
  assert.equal(ai.data.status, 'needs-confirmation');
  const result = await app.request('/current/clip-range/commit', 'POST', { ...restore, confirmationToken: ai.data.confirmationToken });
  assert.equal(result.status, 200);
  assert.equal(result.data.project.view.timelineVisibleSeconds, 5);
  assert.equal(result.data.project.view.committedPlaybackTime, 3);
});

test('range confirmation expires and cannot survive adapter restart', async t => {
  const app = await fixture(t); const body = await seedRanges(app);
  let clock = 1000;
  const options = { services: app.services, fileRegistry: app.registry, createVideoFile: async () => null, now: () => clock };
  const api = createLocalProjectApi(options);
  const preview = await api.handle('POST', '/api/v1/projects/current/clip-range/preview', body);
  const confirmed = { ...body, confirmationToken: preview.data.confirmationToken };
  await assert.rejects(createLocalProjectApi(options).handle('POST', '/api/v1/projects/current/clip-range/commit', confirmed), e => e.code === 'CONFIRMATION_REQUIRED');
  clock += 300000;
  await assert.rejects(api.handle('POST', '/api/v1/projects/current/clip-range/commit', confirmed), e => e.code === 'CONFIRMATION_REQUIRED');
  assert.equal(app.services.projects.loadCurrent().clips[1].start, 4);
});

test('explicit range cancel discards the token without changing project or playback', async t => {
  const app = await fixture(t); const body = await seedRanges(app);
  const before = app.services.projects.loadCurrent();
  const preview = await app.request('/current/clip-range/preview', 'POST', body);
  const confirmationToken = preview.data.confirmationToken;
  assert.equal((await app.request('/current/clip-range/cancel', 'POST', { confirmationToken })).data.cancelled, true);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  assert.equal((await app.request('/current/clip-range/commit', 'POST', { ...body, confirmationToken })).status, 409);
});

test('setup commands unlock without navigation and require explicit marking entry', async t => {
  const app = await fixture(t); const initial = await app.create();
  assert.equal(initial.setup.activePanel, 'source-preview');
  assert.equal(initial.regionConfirmed, false);
  const region = { x: 0.2, y: 0.2, width: 0.2, height: 0.2 };
  assert.equal((await app.request('/current/setup', 'POST', { revision: initial.revision, action: 'open-ball' })).status, 409);
  assert.equal((await app.request('/current/setup', 'POST', { revision: initial.revision, action: 'confirm-hoop', region })).status, 409);
  const opened = await app.request('/current/setup', 'POST', { revision: initial.revision, action: 'open-hoop' });
  assert.equal(opened.data.project.setup.activePanel, 'hoop-marking');
  const confirmed = await app.request('/current/setup', 'POST', { revision: opened.data.project.revision, action: 'confirm-hoop', region });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.project.regionConfirmed, true);
  assert.equal(confirmed.data.project.setup.activePanel, 'source-preview');
  assert.equal(confirmed.data.project.setup.ballValidation, null);
  const ball = await app.request('/current/setup', 'POST', { revision: confirmed.data.project.revision, action: 'open-ball' });
  assert.equal(ball.data.project.setup.activePanel, 'ball-marking');
  assert.equal(app.services.projects.loadCurrent().setup.activePanel, 'ball-marking');
});

test('setup changes preserve results as stale and clear dependent validation without legacy resurrection', async t => {
  const app = await fixture(t); await seedRanges(app);
  const project = app.services.projects.loadCurrent();
  project.hoopRegion = { x: 0.2, y: 0.2, width: 0.2, height: 0.2 }; project.regionConfirmed = true;
  project.ballMark = { x: 0.2, y: 0.2, width: 0.03, height: 0.03, time: 3 };
  project.ballTrackingResult = { start: 2, end: 4, summary: { trackedFrames: 2 } };
  project.detectionResult = { runId: 'run-existing-12345678' };
  app.services.projects.save(project);
  let state = (await app.request()).data.project;
  assert.equal(state.setup.ballValidation.status, 'valid');
  state = (await app.request('/current/setup', 'POST', { revision: state.revision, action: 'clear-hoop' })).data.project;
  assert.equal(state.regionConfirmed, false); assert.equal(state.ballMark, null);
  assert.equal(state.setup.ballValidation, null); assert.equal(state.setup.resultsStale, true);
  assert.equal(state.clips.length, 3);
  assert.equal(app.services.projects.loadCurrent().detectionResult.runId, 'run-existing-12345678');
  state = (await app.request('/current/setup', 'POST', { revision: state.revision, action: 'open-hoop' })).data.project;
  state = (await app.request('/current/setup', 'POST', { revision: state.revision, action: 'confirm-hoop', region: project.hoopRegion })).data.project;
  assert.equal(state.setup.activePanel, 'source-preview');
  assert.equal(state.setup.ballValidation, null); assert.equal(state.setup.resultsStale, true);
});

test('setup API rejects forged validation and invalid regions atomically', async t => {
  const app = await fixture(t); const created = await app.create();
  const opened = (await app.request('/current/setup', 'POST', { revision: created.revision, action: 'open-hoop' })).data.project;
  const before = app.services.projects.loadCurrent();
  for (const region of [{ x: 0, y: 0, width: 0, height: 0.3 }, { x: 0.9, y: 0, width: 0.2, height: 0.2 }, { x: '0', y: 0, width: 0.2, height: 0.2 }]) {
    assert.equal((await app.request('/current/setup', 'POST', { revision: opened.revision, action: 'confirm-hoop', region })).status, 400);
  }
  assert.equal((await app.request('/current/setup', 'POST', { revision: opened.revision, action: 'open-ball', ballValidation: { status: 'valid' } })).status, 400);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  assert.equal((await app.request('/current/setup', 'POST', { revision: created.revision, action: 'source-preview' })).status, 409);
});

async function reimportFixture(app) {
  await seedManual(app);
  const project = app.services.projects.loadCurrent();
  project.clips.push({ id: 'auto', source: 'automatic', start: 5, duration: 4, eventTime: 7, aiStart: 5, aiDuration: 4 });
  project.hoopRegion = { x: 0.2, y: 0.2, width: 0.2, height: 0.2 }; project.regionConfirmed = true;
  project.detectionResult = { runId: 'run-old-12345678' };
  app.services.projects.save(project);
  fs.writeFileSync(path.join(app.media, 'replacement.mp4'), 'replacement');
  const asset = app.registry.refreshAssets().find(item => item.name === 'replacement.mp4');
  return { revision: (await app.request()).data.project.revision, assetId: asset.id };
}

test('reimport preview and cancellation never modify original state', async t => {
  const app = await fixture(t); const body = await reimportFixture(app);
  const before = app.services.projects.loadCurrent();
  const preview = await app.request('/current/reimport/preview', 'POST', body);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.impact.removedAutomaticClips.length, 1);
  assert.equal(preview.data.impact.removedManualClips.length, 1);
  assert.equal(preview.data.impact.startsNewProject, true);
  assert.equal(JSON.stringify(preview.data).includes(app.root), false);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  const token = preview.data.confirmationToken;
  assert.equal((await app.request('/current/reimport/cancel', 'POST', { confirmationToken: token })).data.cancelled, true);
  assert.equal((await app.request('/current/reimport/commit', 'POST', { ...body, confirmationToken: token })).status, 409);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
});

test('reimport starts clean with no inherited manual clips, settings or feedback', async t => {
  const app = await fixture(t); const body = await reimportFixture(app);
  const old = app.services.projects.loadCurrent();
  old.deletedClips = [{ id: 'deleted-manual', source: 'manual', start: 8, duration: 2, isDeleted: true }];
  old.export = { directory: app.root, quality: 'original', mode: 'individual', includeAudio: false };
  old.settings.performanceMode = '高性能';
  app.services.projects.save(old);
  body.revision = (await app.request()).data.project.revision;
  const feedback = app.services.feedback.submit({ projectId: old.id, candidateStableId: 'historical', source: 'manual', status: 'confirmed_goal', clipRange: { start: 1, end: 4 } });
  const preview = await app.request('/current/reimport/preview', 'POST', body);
  const result = await app.request('/current/reimport/commit', 'POST', { ...body, confirmationToken: preview.data.confirmationToken });
  assert.equal(result.status, 200);
  const saved = app.services.projects.loadCurrent();
  assert.notEqual(saved.id, old.id); assert.equal(saved.sourceVideo.name, 'replacement.mp4');
  assert.deepEqual(saved.clips, []); assert.deepEqual(saved.deletedClips, []);
  assert.deepEqual(saved.candidateReviews, []); assert.equal(saved.activeClipId, null);
  assert.deepEqual(saved.export, { directory: null, quality: '720p', mode: 'combined', includeAudio: true });
  assert.equal(saved.settings.performanceMode, '均衡');
  assert.equal(saved.detectionResult, null); assert.equal(saved.hoopRegion, null); assert.equal(saved.ballTrackingResult, null);
  assert.equal(saved.setup.activePanel, 'source-preview'); assert.equal(saved.view.committedPlaybackTime, 0);
  assert.deepEqual(app.services.feedback.list(old.id), [JSON.parse(JSON.stringify(feedback))]);
  assert.deepEqual((await app.request('/current/feedback')).data.feedback, []);
  assert.equal((await app.request(`/${old.id}/feedback`)).status, 404);
  assert.equal(fs.existsSync(path.join(app.media, 'game.mp4')), true);
  assert.equal((await app.request('/current', 'PATCH', { revision: result.data.project.revision, selections: [{ clipId: 'manual', selected: true }] })).status, 400);
  assert.equal((await app.request('/current/feedback', 'POST', { revision: result.data.project.revision, clipId: 'manual', status: 'confirmed_goal' })).status, 404);
});

test('reimport rejects stale version, altered asset, changed file and absent authorization', async t => {
  const app = await fixture(t); const body = await reimportFixture(app);
  const preview = await app.request('/current/reimport/preview', 'POST', body);
  const confirmed = { ...body, confirmationToken: preview.data.confirmationToken };
  assert.equal((await app.request('/current/reimport/commit', 'POST', { ...confirmed, assetId: app.asset.id })).status, 409);
  fs.appendFileSync(path.join(app.media, 'replacement.mp4'), 'changed');
  assert.equal((await app.request('/current/reimport/commit', 'POST', confirmed)).data.error.code, 'ASSET_CHANGED');
  await app.request('/current', 'PATCH', { revision: body.revision, name: 'Edited' });
  assert.equal((await app.request('/current/reimport/commit', 'POST', confirmed)).data.error.code, 'PROJECT_CONFLICT');
  const current = (await app.request()).data.project;
  assert.equal((await app.request('/current/reimport/preview', 'POST', { revision: current.revision, assetId: 'unregistered' })).status, 404);
  assert.equal(app.services.projects.loadCurrent().sourceVideo.name, 'game.mp4');
});

test('short replacement starts clean; expired confirmations cannot commit', async t => {
  const app = await fixture(t); const body = await reimportFixture(app);
  let duration = 2, clock = 1000;
  const options = { services: app.services, fileRegistry: app.registry, now: () => clock, createVideoFile: async file => ({ path: file, name: 'replacement.mp4', duration, width: 1280, height: 720 }) };
  const api = createLocalProjectApi(options);
  const before = app.services.projects.loadCurrent();
  const preview = await api.handle('POST', '/api/v1/projects/current/reimport/preview', body);
  assert.equal(preview.status, 200);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  const confirmed = { ...body, confirmationToken: preview.data.confirmationToken };
  await assert.rejects(createLocalProjectApi(options).handle('POST', '/api/v1/projects/current/reimport/commit', confirmed), error => error.code === 'CONFIRMATION_REQUIRED');
  clock += 300000;
  await assert.rejects(api.handle('POST', '/api/v1/projects/current/reimport/commit', confirmed), error => error.code === 'CONFIRMATION_REQUIRED');
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  const fresh = await api.handle('POST', '/api/v1/projects/current/reimport/preview', body);
  const result = await api.handle('POST', '/api/v1/projects/current/reimport/commit', { ...body, confirmationToken: fresh.data.confirmationToken });
  assert.equal(result.data.project.sourceVideo.duration, 2);
  assert.deepEqual(result.data.project.clips, []);
});

test('failed replacement probe leaves original project intact', async t => {
  const app = await fixture(t); const body = await reimportFixture(app);
  let failProbe = false;
  const api = createLocalProjectApi({ services: app.services, fileRegistry: app.registry, createVideoFile: async file => {
    if (failProbe) throw new Error('probe failed');
    return { path: file, duration: 20, width: 1280, height: 720 };
  } });
  const before = app.services.projects.loadCurrent();
  const preview = await api.handle('POST', '/api/v1/projects/current/reimport/preview', body);
  failProbe = true;
  await assert.rejects(api.handle('POST', '/api/v1/projects/current/reimport/commit', { ...body, confirmationToken: preview.data.confirmationToken }), /probe failed/);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
});

test('project changes during replacement probe are checked again before writing', async t => {
  const app = await fixture(t); const body = await reimportFixture(app);
  const api = createLocalProjectApi({ services: app.services, fileRegistry: app.registry, createVideoFile: async file => {
    const project = app.services.projects.loadCurrent(); project.name = 'Concurrent edit'; app.services.projects.save(project);
    return { path: file, duration: 20, width: 1280, height: 720 };
  } });
  await assert.rejects(api.handle('POST', '/api/v1/projects/current/reimport/preview', body), error => error.code === 'PROJECT_CONFLICT');
  assert.equal(app.services.projects.loadCurrent().name, 'Concurrent edit');
  assert.equal(app.services.projects.loadCurrent().sourceVideo.name, 'game.mp4');
});

test('manual creation generates persistent identities without detection event metadata', async t => {
  const app = await fixture(t); const initial = await app.create();
  const added = await app.request('/current/clips', 'POST', { revision: initial.revision, action: 'add-manual', start: 1, duration: 3, name: 'My goal' });
  assert.equal(added.status, 201);
  const clip = app.services.projects.loadCurrent().clips[0];
  assert.equal(clip.id, added.data.clipId); assert.equal(clip.selected, true);
  assert.match(clip.feedbackIdentity, /^[a-f0-9-]{36}$/);
  assert.equal(clip.eventTime, undefined); assert.equal(clip.aiStart, undefined); assert.equal(clip.eventConfidence, undefined);
  const review = await app.request('/current/feedback', 'POST', { revision: added.data.project.revision, clipId: clip.id, status: 'confirmed_goal' });
  assert.equal(review.status, 201); assert.equal(review.data.feedback.missedGoal, true);
  assert.equal(app.services.feedback.list(initial.id)[0].candidateStableId, clip.feedbackIdentity);
});

test('manual add permits touching but rejects overlap and straddling occupied clips', async t => {
  const app = await fixture(t); await seedRanges(app);
  const before = app.services.projects.loadCurrent();
  const revision = (await app.request()).data.project.revision;
  for (const range of [{ start: 0, duration: 5 }, { start: 2, duration: 0.5 }, { start: 0, duration: 11 }]) {
    assert.equal((await app.request('/current/clips', 'POST', { revision, action: 'add-manual', ...range })).status, 409);
  }
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  assert.equal((await app.request('/current/clips', 'POST', { revision, action: 'add-manual', start: 10, duration: 1 })).status, 201);
  assert.equal(app.services.projects.loadCurrent().clips.length, 4);
});

test('soft deletion and restoration preserve identity and snapshots, leave selection off', async t => {
  const app = await fixture(t); const initial = await seedManual(app);
  await app.request('/current/feedback', 'POST', { revision: initial.revision, clipId: 'manual', status: 'confirmed_goal' });
  const snapshots = app.services.feedback.list(initial.id);
  const removed = await app.request('/current/clips', 'POST', { revision: initial.revision, action: 'delete', clipId: 'manual' });
  assert.equal(removed.data.project.clips[0].isDeleted, true);
  const restored = await app.request('/current/clips', 'POST', { revision: removed.data.project.revision, action: 'restore', clipId: 'manual' });
  assert.equal(restored.status, 200);
  const clip = app.services.projects.loadCurrent().clips[0];
  assert.equal(clip.feedbackIdentity, 'manual-stable-identity');
  assert.equal(clip.isDeleted, false); assert.equal(clip.selected, false);
  assert.deepEqual(app.services.feedback.list(initial.id), snapshots);
});

test('deleted clips and automatic false positives do not block creation; occupied restoration is atomic', async t => {
  const app = await fixture(t); const initial = await seedManual(app);
  let state = (await app.request('/current/clips', 'POST', { revision: initial.revision, action: 'delete', clipId: 'manual' })).data.project;
  state = (await app.request('/current/clips', 'POST', { revision: state.revision, action: 'add-manual', start: 1, duration: 3 })).data.project;
  const before = app.services.projects.loadCurrent();
  assert.equal((await app.request('/current/clips', 'POST', { revision: state.revision, action: 'restore', clipId: 'manual' })).status, 409);
  assert.deepEqual(app.services.projects.loadCurrent(), before);
  before.clips.push({ id: 'false', source: 'automatic', start: 7, duration: 3, reviewStatus: 'false_positive' });
  app.services.projects.save(before);
  state = (await app.request()).data.project;
  assert.equal((await app.request('/current/clips', 'POST', { revision: state.revision, action: 'add-manual', start: 7, duration: 3 })).status, 201);
});

test('manual commands reject forged identities, stale versions, invalid ranges and running tasks', async t => {
  const app = await fixture(t); const initial = await app.create();
  const command = { revision: initial.revision, action: 'add-manual', start: 1, duration: 3 };
  for (const extra of [{ feedbackIdentity: 'fake' }, { id: 'fake' }, { eventTime: 2 }, { source: 'automatic' }, { start: -1 }, { duration: 0.1 }, { start: '1' }, { duration: 30 }]) {
    assert.equal((await app.request('/current/clips', 'POST', { ...command, ...extra })).status, 400);
  }
  assert.deepEqual(app.services.projects.loadCurrent().clips, []);
  const added = await app.request('/current/clips', 'POST', command);
  assert.equal((await app.request('/current/clips', 'POST', command)).status, 409);
  assert.equal((await app.request('/current/clips', 'POST', { revision: added.data.project.revision, action: 'delete', clipId: 'missing' })).status, 404);
  app.services.tasks.create('detection', {});
  assert.equal((await app.request('/current/clips', 'POST', { ...command, revision: added.data.project.revision, start: 10 })).status, 409);
});
