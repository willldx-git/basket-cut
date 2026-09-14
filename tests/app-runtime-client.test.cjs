const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function dto(overrides = {}) {
  return {
    id: '12345678-1234-4123-8123-123456789abc', name: '比赛', createdAt: '2026-09-12T00:00:00.000Z', updatedAt: '2026-09-12T00:00:01.000Z',
    revision: 'revision-1', sourceStatus: 'available',
    sourceVideo: { assetId: 'asset_0123456789abcdef0123456789abcdef', previewAssetId: 'asset_abcdef0123456789abcdef0123456789', previewReady: true, thumbnailUrl: 'data:image/jpeg;base64,anBlZw==', name: 'game.mp4', size: 4096, duration: 20, width: 1280, height: 720, fps: 30, videoCodec: 'h264', audioCodec: 'aac' },
    hoopRegion: null, regionConfirmed: false, ballMark: null,
    setup: { activePanel: 'source-preview', ballValidation: null, resultsStale: false },
    clips: [{ id: 'clip-1', name: '候选', start: 2, duration: 4, selected: true, source: 'automatic', eventTime: 5, eventConfidence: 0.7 }],
    activeClipId: 'clip-1', view: { committedPlaybackTime: 3, timelineVisibleSeconds: 4, rightPanelCollapsed: true, muted: true },
    export: { quality: '1080p', mode: 'individual', includeAudio: true, outputDirectoryId: null, outputDirectoryLabel: null }, settings: { performanceMode: '高性能' },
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
  assert.equal(result.video.previewUrl, 'http://127.0.0.1:4567/api/v1/assets/asset_abcdef0123456789abcdef0123456789/media');
  assert.equal(result.video.thumbnailUrl, 'data:image/jpeg;base64,anBlZw==');
  assert.equal(result.video.videoCodec, 'h264');
  assert.equal(result.project.revision, 'revision-1');
  assert.equal(result.project.activeClipId, 'clip-1');
  assert.equal(result.project.clips[0].time, '');
  assert.equal(result.project.settings.performanceMode, '高性能');
  assert.equal(result.project.export.directory, null);
  assert.equal(result.project.view.rightPanelCollapsed, true);
  assert.equal(JSON.stringify(result).includes('/Users/'), false);

  const unavailable = projectResultFromWeb(dto({ sourceStatus: 'unavailable' }), client);
  assert.equal(unavailable.video, null);
  assert.equal(unavailable.sourceStatus, 'missing');
  assert.deepEqual(projectResultFromWeb(null, client), { project: null, video: null, sourceStatus: 'empty' });
});

test('Web video drop asks the native picker to confirm the same file without copying or exposing a path', async () => {
  const { appRuntimeClient } = await import('../src/app-runtime-client.ts');
  const selectedAsset = { id: 'asset_0123456789abcdef0123456789abcdef', name: 'game.mp4', displayPath: 'game.mp4', size: 4096 };
  const calls = [];
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    selectVideo: async () => { calls.push('select'); return { cancelled: false, asset: selectedAsset }; },
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      return { project: dto({ revision: 'revision-created' }) };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const dropped = await runtime.resolveDroppedVideo({ name: 'game.mp4', size: 4096 });
  assert.equal(dropped.assetId, selectedAsset.id);
  assert.equal(dropped.path, '');
  assert.equal(JSON.stringify(dropped).includes('/Users/'), false);
  const created = await runtime.createProjectFromVideo(dropped, null);
  assert.equal(created.project.revision, 'revision-created');
  assert.deepEqual(calls, [
    'select',
    { pathname: '/api/v1/projects', init: { method: 'POST', body: { assetId: selectedAsset.id } } },
  ]);
});

test('Web video drop rejects a different picker selection and treats picker cancellation as cancellation', async () => {
  const { appRuntimeClient } = await import('../src/app-runtime-client.ts');
  let selection = { cancelled: false, asset: { id: 'asset_0123456789abcdef0123456789abcdef', name: 'other.mp4', displayPath: 'other.mp4', size: 4096 } };
  const client = { selectVideo: async () => selection };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  await assert.rejects(() => runtime.resolveDroppedVideo({ name: 'game.mp4', size: 4096 }), /不一致/);
  selection = { cancelled: false, asset: { ...selection.asset, name: 'game.mp4', size: 2048 } };
  await assert.rejects(() => runtime.resolveDroppedVideo({ name: 'game.mp4', size: 4096 }), /不一致/);
  selection = { cancelled: true };
  assert.equal(await runtime.resolveDroppedVideo({ name: 'game.mp4', size: 4096 }), null);
});

test('Web project save persists only editable preferences through the revision-bound API', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const original = dto();
  const calls = [];
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      return { project: { ...original, revision: 'revision-2' } };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const project = projectResultFromWeb(original, client).project;
  const saved = await runtime.saveProject(project);
  assert.equal(saved.revision, 'revision-2');
  assert.deepEqual(calls, [{
    pathname: `/api/v1/projects/${project.id}`,
    init: {
      method: 'PATCH',
      body: {
        revision: 'revision-1', name: '比赛', activeClipId: 'clip-1',
        view: { committedPlaybackTime: 3, timelineVisibleSeconds: 4, rightPanelCollapsed: true, muted: true },
        export: { quality: '1080p', mode: 'individual', includeAudio: true },
        settings: { performanceMode: '高性能' },
      },
    },
  }]);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
});

test('Web video removal uses a revision-bound command and returns an empty source project', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const original = dto();
  const cleared = { ...original, revision: 'revision-cleared', sourceStatus: 'unavailable', sourceVideo: null, clips: [], activeClipId: null };
  const calls = [];
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    request: async (pathname, init) => { calls.push({ pathname, init }); return { project: cleared }; },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const project = projectResultFromWeb(original, client).project;
  const result = await runtime.clearCurrentProjectVideo(project);
  assert.equal(result.project.revision, 'revision-cleared');
  assert.equal(result.video, null);
  assert.equal(result.sourceStatus, 'empty');
  assert.deepEqual(calls, [{ pathname: `/api/v1/projects/${project.id}/source`, init: { method: 'DELETE', body: { revision: 'revision-1' } } }]);
});

test('Web task snapshots reject old projects and stale terminal refreshes', async () => {
  const { taskSnapshotBelongsToProject, terminalSnapshotIsCurrent } = await import('../src/app-runtime-client.ts');
  const oldTerminal = { revision: 'epoch:old', task: { id: 'old-task', projectId: 'old-project' } };
  const currentTerminal = { revision: 'epoch:current', task: { id: 'current-task', projectId: 'current-project' } };
  const newerRunning = { revision: 'epoch:new', task: { id: 'new-task', projectId: 'current-project' } };
  assert.equal(taskSnapshotBelongsToProject(oldTerminal, 'current-project'), false);
  assert.equal(taskSnapshotBelongsToProject(currentTerminal, 'current-project'), true);
  assert.equal(terminalSnapshotIsCurrent(currentTerminal, currentTerminal, 'current-project'), true);
  assert.equal(terminalSnapshotIsCurrent(currentTerminal, newerRunning, 'current-project'), false);
  assert.equal(terminalSnapshotIsCurrent(currentTerminal, currentTerminal, 'another-project'), false);
});

test('Web candidate selection and export use revision-only project commands', async () => {
  const { appRuntimeClient } = await import('../src/app-runtime-client.ts');
  const calls = [];
  const original = dto({ export: { quality: '720p', mode: 'combined', includeAudio: true, outputDirectoryId: 'output_a', outputDirectoryLabel: '成片' } });
  const saved = { ...original, revision: 'revision-2' };
  const exportTask = { id: 'task_export', type: 'export', status: 'running', projectId: original.id, progress: 1, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, processedVideoSeconds: 0, processingSpeed: 0, estimatedRemainingSeconds: 0, message: '导出中', error: null, recoveryRequired: false };
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    selectOutputDirectory: async () => ({ cancelled: false, outputDirectory: { id: 'output_a', label: '成片' } }),
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      if (pathname.endsWith('/clip-range/preview')) return { status: 'needs-confirmation', changes: [{ before: { id: 'clip-1', name: '候选', start: 2, duration: 4 }, after: { id: 'clip-1', name: '候选', start: 2.5, duration: 3.5 } }], confirmationToken: 'confirm-range' };
      if (pathname.endsWith('/clip-range/cancel')) return { cancelled: true };
      if (pathname.endsWith('/export/preflight')) return { export: { clipCount: 1, totalDuration: 4, estimatedBytes: 100, filenames: ['比赛 (2).mp4'], conflictsRenamed: ['比赛.mp4'] } };
      if (pathname.endsWith('/export')) return { task: exportTask };
      return { project: saved };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = { ...projectResultFromDto(original), revision: 'revision-1' };
  const selected = await runtime.web.updateSelections(state, [{ clipId: 'clip-1', selected: false }]);
  assert.equal(selected.project.revision, 'revision-2');
  const output = await runtime.web.selectOutputDirectory(state, { quality: '720p', mode: 'combined', includeAudio: true });
  assert.equal(output.project.export.directory, '成片');
  const prepared = await runtime.web.prepareExport(state, { quality: '720p', mode: 'combined', includeAudio: true });
  assert.deepEqual(prepared.preflight.proposedPaths, ['比赛 (2).mp4']);
  assert.deepEqual(prepared.preflight.conflicts, []);
  const started = await runtime.web.startExport(state, { quality: '720p', mode: 'combined', includeAudio: true });
  assert.equal(started.analysis.taskType, 'export');
  const rangeIntent = { clipId: 'clip-1', context: 'clip', action: 'resize', start: 2.5, duration: 3.5 };
  const preview = await runtime.web.previewClipRange(state, rangeIntent);
  assert.equal(preview.confirmationToken, 'confirm-range');
  assert.equal((await runtime.web.commitClipRange(state, rangeIntent, preview.confirmationToken)).project.revision, 'revision-2');
  await runtime.web.cancelClipRange(state, preview.confirmationToken);
  assert.equal(calls.some(call => JSON.stringify(call).includes('outputDirectory')), true);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
  assert.deepEqual(calls.filter(call => call.pathname.endsWith('/export')).map(call => call.init.body), [{ revision: 'revision-2' }]);
  assert.deepEqual(calls.find(call => call.pathname.endsWith('/clip-range/commit')).init.body, { revision: 'revision-1', ...rangeIntent, confirmationToken: 'confirm-range' });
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

test('Web runtime relocates matching sources immediately and defers mismatches to the existing confirmation dialog', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const project = dto();
  const calls = [];
  let mismatch = false;
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    selectVideo: async () => ({ cancelled: false, asset: { id: 'asset_relocated', name: 'relocated.mp4', displayPath: 'relocated.mp4' } }),
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      if (pathname.endsWith('/preview')) return { comparison: { differences: mismatch ? [{ field: 'duration', before: 20, after: 10 }] : [], requiresConfirmation: mismatch }, confirmationToken: mismatch ? 'relocate-mismatch' : 'relocate-match' };
      return { project: { ...project, revision: 'revision-relocated', sourceVideo: { ...project.sourceVideo, name: 'relocated.mp4' } } };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = projectResultFromWeb(project, client).project;
  const matching = await runtime.chooseReplacementVideo(state);
  assert.equal(matching.result.project.sourceVideo.name, 'relocated.mp4');
  mismatch = true;
  const pending = await runtime.chooseReplacementVideo(state);
  assert.equal(pending.choice.candidateName, 'relocated.mp4');
  assert.equal(pending.choice.video, undefined);
  assert.equal((await runtime.confirmReplacementVideo(state, pending.choice)).project.revision, 'revision-relocated');
  assert.deepEqual(calls.filter(call => call.pathname.endsWith('/commit')).map(call => call.init.body), [
    { revision: 'revision-1', assetId: 'asset_relocated', confirmationToken: 'relocate-match' },
    { revision: 'revision-1', assetId: 'asset_relocated', confirmationToken: 'relocate-mismatch' },
  ]);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
});

test('Web runtime replaces an existing project through confirmed reimport instead of create', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const calls = [];
  const project = dto();
  const replacement = { ...project, id: 'project-new', revision: 'revision-new', name: 'replacement' };
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    selectVideo: async () => ({ cancelled: false, asset: { id: 'asset_replacement', name: 'replacement.mp4', displayPath: 'replacement.mp4' } }),
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      if (pathname === '/api/v1/projects/current') return { project: { ...project, revision: 'revision-persisted' } };
      if (pathname.endsWith('/preview')) return { confirmationToken: 'reimport-confirmation' };
      if (pathname.endsWith('/commit')) return { project: replacement };
      throw new Error(`unexpected request: ${pathname}`);
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const result = await runtime.selectAndCreateProject(async () => {
    calls.push({ action: 'persist' });
    return true;
  }, projectResultFromWeb(project, client).project);

  assert.equal(result.project.id, 'project-new');
  assert.deepEqual(calls, [
    { action: 'persist' },
    { pathname: '/api/v1/projects/current', init: undefined },
    { pathname: `/api/v1/projects/${project.id}/reimport/preview`, init: { method: 'POST', body: { revision: 'revision-persisted', assetId: 'asset_replacement' } } },
    { pathname: `/api/v1/projects/${project.id}/reimport/commit`, init: { method: 'POST', body: { revision: 'revision-persisted', assetId: 'asset_replacement', confirmationToken: 'reimport-confirmation' } } },
  ]);
  assert.equal(JSON.stringify(calls).includes('/api/v1/projects"'), false);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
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
  await runtime.web.pauseTask(state, started);
  await runtime.web.resumeTask(state, started);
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
    `/api/v1/projects/${project.id}/tasks/task_1/pause`,
    `/api/v1/projects/${project.id}/tasks/task_1/resume`,
    `/api/v1/projects/${project.id}/detection/cancel`,
  ]);
  assert.equal(analysisStateFromTask(task).taskId, 'task_1');
});

test('Web compatible preview starts once and maps a completed safe preview asset', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const pendingDto = dto({ sourceVideo: { ...dto().sourceVideo, videoCodec: 'hevc', previewAssetId: null, previewReady: false, thumbnailUrl: null } });
  const readyDto = dto({ sourceVideo: { ...dto().sourceVideo, videoCodec: 'hevc', previewAssetId: 'asset_preview0123456789abcdef01234567', previewReady: true, thumbnailUrl: 'data:image/jpeg;base64,anBlZw==' } });
  const calls = [];
  const client = { mediaUrl: id => `http://127.0.0.1/media/${id}`, request: async (pathname, init) => { calls.push({ pathname, init }); return calls.length === 1 ? { task: { id: 'preview' } } : { project: readyDto }; } };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = projectResultFromWeb(pendingDto, client);
  const pending = await runtime.prepareVideoPreview(state.video, state.project);
  assert.equal(pending.previewReady, false);
  const ready = await runtime.prepareVideoPreview(state.video, state.project);
  assert.equal(ready.previewReady, true); assert.match(ready.previewUrl, /asset_preview/);
  assert.deepEqual(calls.map(call => call.init.body), [{ revision: 'revision-1' }, { revision: 'revision-1' }]);
});

test('Web hoop localization uses the project revision and maps safe candidates back to the existing UI', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const project = dto();
  const candidate = { id: 'hoop-1', region: { x: 0.4, y: 0.2, width: 0.1, height: 0.12 }, confidence: 0.88, supportFrames: 4 };
  const calls = [];
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      return { project: { ...project, revision: 'revision-2', hoopCandidates: [candidate] }, localization: { candidates: [candidate], representativeTime: 6 } };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = projectResultFromWeb(project, client).project;
  const result = await runtime.web.locateHoops(state);
  assert.equal(result.representativeTime, 6);
  assert.deepEqual(result.project.project.hoopCandidates, [candidate]);
  assert.deepEqual(calls, [{ pathname: `/api/v1/projects/${project.id}/hoop-location`, init: { method: 'POST', body: { revision: 'revision-1' } } }]);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
});

test('Web candidate thumbnails use a path-free read endpoint', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const project = dto();
  const thumbnails = [{ clipId: 'clip-1', thumbnailUrl: 'data:image/jpeg;base64,/9j/2Q==' }];
  const calls = [];
  const client = { mediaUrl: id => `http://127.0.0.1/media/${id}`, request: async (pathname, init) => { calls.push({ pathname, init }); return { thumbnails }; } };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = projectResultFromWeb(project, client).project;
  assert.deepEqual(await runtime.web.getClipThumbnails(state), thumbnails);
  assert.deepEqual(calls, [{ pathname: `/api/v1/projects/${project.id}/clips/thumbnails`, init: undefined }]);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
});

test('Web debug metadata and paginated evidence use clip-scoped read endpoints', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const project = dto();
  const calls = [];
  const debug = {
    clip: { id: 'clip/unsafe', name: '候选', source: 'automatic', start: 2, duration: 4, eventTime: 5, eventConfidence: 0.7, reviewStatus: null },
    runId: 'run-12345678-1234-4123-8123-123456789abc', candidate: { eventTime: 5, trackId: 7, confidence: 0.7, eventScore: 0.8, visualScore: null, visualDecision: null },
    algorithm: { detector: null, eventScorer: null, temporalScorer: null }, summary: { sampledFrames: 2, evidenceFrames: 1, ballDetections: 1, trackCount: 1, stableTrackCount: 1 },
  };
  const evidence = { scope: 'current', offset: 200, frames: [{ time: 5, detections: [] }], nextOffset: null, totalFrames: 201 };
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    request: async (pathname, init) => { calls.push({ pathname, init }); return pathname.includes('/frames/') ? { evidence } : { debug }; },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = projectResultFromWeb(project, client).project;
  assert.equal((await runtime.web.getDebugCandidate(state, 'clip/unsafe')).candidate.trackId, 7);
  assert.equal((await runtime.web.getDebugFrames(state, 'clip/unsafe', 'current', 200)).totalFrames, 201);
  assert.deepEqual(calls, [
    { pathname: `/api/v1/projects/${project.id}/debug/clip%2Funsafe`, init: undefined },
    { pathname: `/api/v1/projects/${project.id}/debug/clip%2Funsafe/frames/current/200`, init: undefined },
  ]);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
});

test('Web manual clips and immutable feedback use revision-bound project commands', async () => {
  const { appRuntimeClient, projectResultFromWeb } = await import('../src/app-runtime-client.ts');
  const project = dto();
  const calls = [];
  const feedback = { id: 'feedback-1', clipId: 'clip-1', source: 'automatic', status: 'confirmed_goal', missedGoal: false, createdAt: '2026-09-13T00:00:00.000Z' };
  const client = {
    mediaUrl: id => `http://127.0.0.1/media/${id}`,
    request: async (pathname, init) => {
      calls.push({ pathname, init });
      if (pathname.endsWith('/feedback') && !init) return { feedback: [feedback] };
      if (pathname.includes('/feedback/')) return { project: { ...project, revision: 'revision-4' }, deleted: true };
      if (pathname.endsWith('/feedback')) return { project: { ...project, revision: 'revision-3' }, feedback };
      return { project: { ...project, revision: 'revision-2' } };
    },
  };
  const runtime = appRuntimeClient({ mode: 'web', status: 'ready', client });
  const state = projectResultFromWeb(project, client).project;
  assert.equal((await runtime.web.addManualClip(state, { start: 8, end: 10, duration: 2, name: '手动片段 2' })).project.revision, 'revision-2');
  await runtime.web.changeClipState(state, 'clip-1', 'delete');
  assert.deepEqual(await runtime.web.listFeedback(state), [feedback]);
  assert.equal((await runtime.web.submitFeedback(state, 'clip-1', 'false_positive', 'wrong_track')).feedback.id, 'feedback-1');
  assert.equal((await runtime.web.deleteFeedback(state, 'feedback-1')).deleted, true);
  assert.deepEqual(calls, [
    { pathname: `/api/v1/projects/${project.id}/clips`, init: { method: 'POST', body: { revision: 'revision-1', action: 'add-manual', start: 8, duration: 2, name: '手动片段 2' } } },
    { pathname: `/api/v1/projects/${project.id}/clips`, init: { method: 'POST', body: { revision: 'revision-1', action: 'delete', clipId: 'clip-1' } } },
    { pathname: `/api/v1/projects/${project.id}/feedback`, init: undefined },
    { pathname: `/api/v1/projects/${project.id}/feedback`, init: { method: 'POST', body: { revision: 'revision-1', clipId: 'clip-1', status: 'false_positive', reason: 'wrong_track' } } },
    { pathname: `/api/v1/projects/${project.id}/feedback/feedback-1`, init: { method: 'DELETE', body: { revision: 'revision-1' } } },
  ]);
  assert.equal(JSON.stringify(calls).includes('/Users/'), false);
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
  assert.match(source, /selectAndCreateProject\(\s*projectRef\.current && projectReadyRef\.current \? \(\) => persistProject\(\) : undefined,\s*projectRef\.current/);
  assert.match(source, /projectRef\.current && projectReadyRef\.current && !await persistProject\(\)/);
  assert.match(source, /web\.setup\(project, "confirm-hoop", confirmedRegion\)/);
  assert.match(source, /web\.locateHoops\(project\)/);
  assert.match(source, /web\.getClipThumbnails\(project\)/);
  assert.match(source, /web\.startBallValidation\(project, ballMark\)/);
  assert.match(source, /web\.startDetection\(project\)/);
  assert.match(source, /web\.resumeTask\(project, analysis\)/);
  assert.match(source, /web\.cancelTask\(project, analysis\)/);
  assert.match(source, /web\.updateSelections\(project,/);
  assert.match(source, /web\.selectOutputDirectory\(project,/);
  assert.match(source, /web\.prepareExport\(currentProject,/);
  assert.match(source, /web\.startExport\(project,/);
  assert.match(source, /web\.previewClipRange\(project, intent\)/);
  assert.match(source, /web\.commitClipRange\(project,/);
  assert.match(source, /web\.cancelClipRange\(project,/);
  assert.match(source, /web\.addManualClip\(project,/);
  assert.match(source, /web\.changeClipState\(project,/);
  assert.match(source, /web\.listFeedback\(project\)/);
  assert.match(source, /web\.submitFeedback\(project,/);
  assert.match(source, /web\.deleteFeedback\(project,/);
  assert.match(source, /web\.getDebugCandidate\(project,/);
  assert.match(source, /web\.getDebugFrames\(project,/);
  assert.match(source, /runtime\?\.clearCurrentProjectVideo\(project\)/);
  assert.match(source, /resolveDroppedVideo\(file\)/);
  assert.match(source, /createProjectFromVideo\(selected, projectRef\.current\)/);
  assert.match(source, /taskSnapshotBelongsToProject\(snapshot, projectRef\.current\?\.id\)/);
  assert.match(source, /terminalSnapshotIsCurrent\(snapshot, latestWebTaskSnapshotRef\.current, projectRef\.current\?\.id\)/);
  assert.doesNotMatch(source, /window\.basketCut\?\.loadCurrentProject\(\)/);
  assert.doesNotMatch(source, /window\.basketCut\?\.selectVideo\(\)/);
  assert.doesNotMatch(source, /window\.basketCut\?\.importDroppedVideo\(file\)/);
});
