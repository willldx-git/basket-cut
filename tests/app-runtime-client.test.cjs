const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function dto(overrides = {}) {
  return {
    id: '12345678-1234-4123-8123-123456789abc', name: '比赛', createdAt: '2026-09-12T00:00:00.000Z', updatedAt: '2026-09-12T00:00:01.000Z',
    revision: 'revision-1', sourceStatus: 'available',
    sourceVideo: { assetId: 'asset_0123456789abcdef0123456789abcdef', name: 'game.mp4', size: 4096, duration: 20, width: 1280, height: 720, fps: 30, videoCodec: 'h264', audioCodec: 'aac' },
    hoopRegion: null, regionConfirmed: false, ballMark: null,
    setup: { activePanel: 'source-preview', ballValidation: null, resultsStale: false },
    clips: [{ id: 'clip-1', name: '候选', start: 2, duration: 4, selected: true, source: 'automatic', eventTime: 5, eventConfidence: 0.7 }],
    activeClipId: 'clip-1', view: { committedPlaybackTime: 3, timelineVisibleSeconds: 4, rightPanelCollapsed: true, muted: true },
    export: { quality: '1080p', mode: 'individual', includeAudio: true, outputDirectoryId: null }, settings: { performanceMode: '高性能' },
    ...overrides,
  };
}

test('Web project DTO maps to the existing UI model without reconstructing an absolute path', async () => {
  const { projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const client = { mediaUrl: id => `http://127.0.0.1:4567/api/v1/assets/${id}/media` };
  const result = projectResultFromWeb(dto(), client);
  assert.equal(result.sourceStatus, 'available');
  assert.equal(result.video.path, '');
  assert.equal(result.video.assetId, 'asset_0123456789abcdef0123456789abcdef');
  assert.equal(result.video.previewUrl, 'http://127.0.0.1:4567/api/v1/assets/asset_0123456789abcdef0123456789abcdef/media');
  assert.equal(result.video.videoCodec, 'h264');
  assert.equal(result.project.revision, 'revision-1');
  assert.equal(result.project.activeClipId, 'clip-1');
  assert.equal(result.project.clips[0].time, '');
  assert.equal(result.project.settings.performanceMode, '高性能');
  assert.equal(result.project.view.rightPanelCollapsed, true);
  assert.equal(JSON.stringify(result).includes('/Users/'), false);

  const unavailable = projectResultFromWeb(dto({ sourceStatus: 'unavailable' }), client);
  assert.equal(unavailable.video, null);
  assert.equal(unavailable.sourceStatus, 'missing');
  assert.deepEqual(projectResultFromWeb(null, client), { project: null, video: null, sourceStatus: 'empty' });
});

test('Web runtime restores, selects and creates projects through assetId-only requests', async () => {
  const { appRuntimeClient } = await import('../src/app-runtime-client.ts');
  const calls = [];
  const project = dto();
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    selectVideo: async () => {
      calls.push({ action: 'select' });
      return { cancelled: false, asset: { id: project.sourceVideo.assetId, name: project.sourceVideo.name, displayPath: project.sourceVideo.name } };
    },
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      return { project: pathname.endsWith('/current') ? project : { ...project, revision: 'revision-2' } };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const restored = await runtime.loadCurrentProject();
  const created = await runtime.selectAndCreateProject(async () => {
    calls.push({ action: 'persist' });
    return true;
  });
  assert.equal(restored.project.revision, 'revision-1');
  assert.equal(created.project.revision, 'revision-2');
  assert.deepEqual(calls, [
    { pathname: '/api/v1/projects/current', init: undefined },
    { action: 'select' },
    { action: 'persist' },
    { pathname: '/api/v1/projects', init: { method: 'POST', body: { assetId: project.sourceVideo.assetId } } },
  ]);
  assert.equal(JSON.stringify(calls).includes('path'), true); // endpoint pathname only
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
});

test('Web runtime treats a cancelled native selection as no project change', async () => {
  const { appRuntimeClient } = await import('../src/app-runtime-client.ts');
  let requested = false;
  const client = { mediaUrl: () => '', selectVideo: async () => ({ cancelled: true }), request: async () => { requested = true; } };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  let persisted = false;
  assert.equal(await runtime.selectAndCreateProject(async () => { persisted = true; return true; }), null);
  assert.equal(persisted, false);
  assert.equal(requested, false);
});

test('A failed pre-create save blocks both Web and Electron project creation', async () => {
  const { appRuntimeClient } = await import('../src/app-runtime-client.ts');
  let webCreated = false;
  const web = appRuntimeClient({ mode: 'web', status: 'ready', client: {
    mediaUrl: () => '',
    selectVideo: async () => ({ cancelled: false, asset: { id: 'asset_0123456789abcdef0123456789abcdef', name: 'game.mp4', displayPath: 'game.mp4' } }),
    request: async () => { webCreated = true; },
  } });
  assert.equal(await web.selectAndCreateProject(async () => false), null);
  assert.equal(webCreated, false);

  let electronCreated = false;
  global.window = { basketCut: {
    selectVideo: async () => ({ name: 'game.mp4' }),
    createProject: async () => { electronCreated = true; },
  } };
  try {
    const electron = appRuntimeClient({ mode: 'electron' });
    assert.equal(await electron.selectAndCreateProject(async () => false), null);
    assert.equal(electronCreated, false);
  } finally {
    delete global.window;
  }
});

test('Web preparation and task commands use project revision and safe command payloads', async () => {
  const { appRuntimeClient, analysisStateFromTask } = await import('../src/app-runtime-client.ts');
  const calls = [];
  const project = dto();
  const task = { id: 'task_1', type: 'detection', status: 'running', projectId: project.id, progress: 35, stepIndex: 2, foundClips: 3, elapsedSeconds: 5, processedVideoSeconds: 10, processingSpeed: 2, estimatedRemainingSeconds: 5, message: '任务处理中', error: null, recoveryRequired: false };
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      return pathname.endsWith('/setup') ? { project: { ...project, revision: 'revision-2' } } : { task };
    },
    subscribeTaskSnapshots(listener) {
      listener({ revision: 'epoch:1', task });
      return () => {};
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = { ...projectResultFromDto(project), revision: project.revision };
  const setup = await runtime.web.setup(state, 'confirm-hoop', { x: 0.1, y: 0.2, width: 0.3, height: 0.4, time: 9 });
  assert.equal(setup.project.revision, 'revision-2');
  await runtime.web.startBallValidation(state, { x: 0.2, y: 0.3, width: 0.05, height: 0.05, time: 4 });
  const started = await runtime.web.startDetection(state);
  await runtime.web.cancelTask(state, started);
  let streamed;
  runtime.web.subscribeTasks((_snapshot, analysis) => { streamed = analysis; }, () => {});
  assert.equal(streamed.processingSpeed, 2);
  assert.equal(streamed.estimatedRemainingSeconds, 5);
  assert.deepEqual(calls[0].init.body.region, { x: 0.1, y: 0.2, width: 0.3, height: 0.4 });
  assert.equal(JSON.stringify(calls).includes('"time":9'), false);
  assert.deepEqual(calls.map(call => call.pathname), [
    `/api/v1/projects/${project.id}/setup`,
    `/api/v1/projects/${project.id}/ball-validation`,
    `/api/v1/projects/${project.id}/detection`,
    `/api/v1/projects/${project.id}/detection/cancel`,
  ]);
  assert.equal(analysisStateFromTask(task).taskId, 'task_1');
});

function projectResultFromDto(value) {
  return {
    schemaVersion: 1, id: value.id, name: value.name, createdAt: value.createdAt, updatedAt: value.updatedAt,
    sourceVideo: null, hoopRegion: null, hoopCandidates: [], regionConfirmed: false, ballMark: null, clips: [], deletedClips: [], activeClipId: null,
    pendingManualConflicts: [], detectionResult: null, ballTrackingResult: null, candidateReviews: [], setup: value.setup,
    view: { playheadSeconds: 0, committedPlaybackTime: 0, timelineZoom: 1, timelineScrollLeft: 0, showFullTimeline: true, timelineVisibleSeconds: 6, rightPanelCollapsed: false, muted: false },
    export: { directory: null, quality: '720p', mode: 'combined', includeAudio: true }, settings: { performanceMode: '均衡' },
  };
}

test('App initial restore and video selection stay wired through the dual-runtime client', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.tsx'), 'utf8');
  assert.match(source, /runtime\.loadCurrentProject\(\)/);
  assert.match(source, /selectAndCreateProject\(\s*projectRef\.current && projectReadyRef\.current \? \(\) => persistProject\(\) : undefined/);
  assert.match(source, /projectRef\.current && projectReadyRef\.current && !await persistProject\(\)/);
  assert.match(source, /web\.setup\(project, "confirm-hoop", confirmedRegion\)/);
  assert.match(source, /web\.startBallValidation\(project, ballMark\)/);
  assert.match(source, /web\.startDetection\(project\)/);
  assert.match(source, /web\.cancelTask\(project, analysis\)/);
  assert.doesNotMatch(source, /window\.basketCut\?\.loadCurrentProject\(\)/);
  assert.doesNotMatch(source, /window\.basketCut\?\.selectVideo\(\)/);
});
