const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCoreServices } = require('../electron/core-services.cjs');
const { createLocalFileRegistry } = require('../electron/local-file-registry.cjs');
const { createLocalProjectApi } = require('../electron/local-project-api.cjs');
const { createLocalWebServer, SESSION_HEADER } = require('../electron/local-web-server.cjs');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-project-api-'));
  const media = path.join(root, 'media'); fs.mkdirSync(media);
  fs.writeFileSync(path.join(media, 'game.mp4'), 'fixture-not-video');
  const createVideoFile = async file => ({ path: file, name: 'game.mp4', duration: 20, width: 1280, height: 720, fps: 30, fingerprintV2: 'content-v2' });
  const services = createCoreServices({ dataDirectory: path.join(root, 'data'), createVideoFile });
  const registry = createLocalFileRegistry({ assetDirectories: [{ id: 'media', path: media }], outputDirectories: [{ id: 'out', path: root }] });
  const [asset] = registry.refreshAssets();
  const api = createLocalProjectApi({ services, fileRegistry: registry, createVideoFile });
  const server = createLocalWebServer({ staticDirectory: root, projectApi: api });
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

test('project patch saves whitelisted state, rejects stale revisions and forged detection', async t => {
  const app = await fixture(t); const initial = await app.create();
  const saved = await app.request(`/${initial.id}`, 'PATCH', { revision: initial.revision, name: 'Test project', view: { committedPlaybackTime: 9, muted: true }, export: { outputDirectoryId: 'out', quality: '1080p', mode: 'individual' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.project.export.outputDirectoryId, 'out');
  assert.equal(saved.data.project.view.committedPlaybackTime, 9);
  assert.equal(app.services.projects.loadCurrent().export.directory, fs.realpathSync(app.root));
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: initial.revision, name: 'stale' })).status, 409);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, detectionResult: { runId: 'fake' } })).status, 400);
  assert.equal((await app.request(`/${initial.id}`, 'PATCH', { revision: saved.data.project.revision, export: { directory: '/etc' } })).status, 400);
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
  assert.equal((await app.request(`/current/feedback/${snapshot.id}`, 'DELETE', { revision: body.revision })).data.deleted, true);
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
  assert.equal((await app.request('/current/feedback', 'POST', body)).status, 409);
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
