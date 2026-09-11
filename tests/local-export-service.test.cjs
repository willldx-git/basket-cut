const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalExportService } = require('../electron/local-export-service.cjs');

function fixture(t, onRun) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-export-service-')));
  const source = path.join(root, 'game.mp4'), output = path.join(root, 'output');
  fs.writeFileSync(source, 'video'); fs.mkdirSync(output);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const mediaService = { runFfmpeg: async (args, options) => {
    calls.push({ args, options });
    fs.writeFileSync(args.at(-1), 'complete');
    options.onProgress?.(100);
    await onRun?.(calls.length, args, options);
  } };
  const service = createLocalExportService({ mediaService });
  const project = { id: 'project', name: '比赛', sourceVideo: { duration: 20, width: 1280, height: 720, fps: 30, audioCodec: 'aac' },
    clips: [{ id: 'a', name: 'A', start: 1, duration: 2, selected: true }, { id: 'b', name: 'B', start: 5, duration: 2, selected: true }],
    export: { directory: output, quality: '720p', mode: 'combined', includeAudio: true } };
  return { root, source, output, calls, service, project };
}

test('combined export uses final ranges, concatenates temp parts and publishes one file', async t => {
  const app = fixture(t); const plan = app.service.plan({ project: app.project, sourcePath: app.source, outputDirectory: app.output });
  assert.deepEqual(plan.public.filenames, ['比赛-进球集锦.mp4']); assert.equal(plan.public.clipCount, 2);
  const result = await app.service.run(plan, {});
  assert.equal(app.calls.length, 3); assert.deepEqual(result.filenames, plan.public.filenames);
  assert.equal(fs.readFileSync(result.outputPaths[0], 'utf8'), 'complete');
  assert.equal(fs.readdirSync(app.output).some(name => name.startsWith('.basketcut-export-')), false);
});

test('existing outputs are renamed and invalid overlapping selections fail preflight', t => {
  const app = fixture(t); fs.writeFileSync(path.join(app.output, '比赛-进球集锦.mp4'), 'existing');
  assert.deepEqual(app.service.plan({ project: app.project, sourcePath: app.source, outputDirectory: app.output }).public.filenames, ['比赛-进球集锦 (2).mp4']);
  app.project.clips[1].start = 2;
  assert.throws(() => app.service.plan({ project: app.project, sourcePath: app.source, outputDirectory: app.output }), /发生重叠/);
});

test('individual cancellation preserves completed outputs and removes only managed temp files', async t => {
  let cancelled = false;
  const app = fixture(t, count => { if (count === 2) cancelled = true; }); app.project.export.mode = 'individual';
  const plan = app.service.plan({ project: app.project, sourcePath: app.source, outputDirectory: app.output });
  await assert.rejects(app.service.run(plan, { isCancelled: () => cancelled }), /已取消/);
  assert.equal(fs.existsSync(path.join(app.output, plan.public.filenames[0])), true);
  assert.equal(fs.existsSync(path.join(app.output, plan.public.filenames[1])), false);
  assert.equal(fs.readdirSync(app.output).some(name => name.startsWith('.basketcut-export-')), false);
});

test('directory or source replacement after preflight cannot escape authorization', async t => {
  for (const changed of ['output', 'source']) {
    const app = fixture(t); const plan = app.service.plan({ project: app.project, sourcePath: app.source, outputDirectory: app.output });
    const outside = path.join(app.root, `outside-${changed}`); fs.mkdirSync(outside);
    if (changed === 'output') { fs.renameSync(app.output, `${app.output}-original`); fs.symlinkSync(outside, app.output); }
    else { fs.unlinkSync(app.source); fs.symlinkSync(path.join(outside, 'other.mp4'), app.source); fs.writeFileSync(path.join(outside, 'other.mp4'), 'other'); }
    await assert.rejects(app.service.run(plan), /变化|不可用/);
    assert.deepEqual(fs.readdirSync(outside), changed === 'source' ? ['other.mp4'] : []);
  }
});

test('a target created after preflight is never overwritten', async t => {
  const app = fixture(t); const plan = app.service.plan({ project: app.project, sourcePath: app.source, outputDirectory: app.output });
  fs.writeFileSync(plan.outputPaths[0], 'late-existing');
  await assert.rejects(app.service.run(plan), error => error?.code === 'EEXIST');
  assert.equal(fs.readFileSync(plan.outputPaths[0], 'utf8'), 'late-existing');
});
