const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalPreviewService } = require('../electron/local-preview-service.cjs');

function fixture(t, codec = 'hevc') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-preview-'));
  const source = path.join(root, 'source.mov'); fs.writeFileSync(source, 'source');
  const calls = [];
  const service = createLocalPreviewService({ dataDirectory: root, runFfmpeg: async (args, options) => {
    calls.push({ args, options });
    options.onProgress?.(50);
    fs.writeFileSync(args.at(-1), args.includes('-frames:v') ? 'jpeg' : 'mp4');
  } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, source, calls, service, video: { path: source, fingerprintV2: 'content-v2', videoCodec: codec, duration: 20, width: 1280, height: 720 } };
}

test('HEVC preview is atomically transcoded once and restored from the content cache', async t => {
  const app = fixture(t);
  assert.equal(app.service.current(app.video).previewReady, false);
  const progress = [];
  const prepared = await app.service.prepare(app.video, { onProgress: value => progress.push(value) });
  assert.equal(prepared.previewReady, true); assert.equal(prepared.complete, true);
  assert.match(prepared.thumbnailUrl, /^data:image\/jpeg;base64,/);
  assert.equal(app.calls.length, 2);
  assert.ok(app.calls[0].args.includes('libx264'));
  assert.ok(app.calls[1].args.includes('-frames:v'));
  assert.equal(fs.readdirSync(path.dirname(prepared.previewPath)).some(name => name.startsWith('.')), false);
  await app.service.prepare(app.video);
  assert.equal(app.calls.length, 2);
  assert.equal(progress.at(-1), 100);
});

test('H.264 source remains the preview and only receives a cached thumbnail', async t => {
  const app = fixture(t, 'h264');
  assert.equal(app.service.current(app.video).previewPath, app.source);
  const prepared = await app.service.prepare(app.video);
  assert.equal(prepared.previewPath, app.source);
  assert.equal(app.calls.length, 1);
  assert.ok(app.calls[0].args.includes('-frames:v'));
});

test('cancelled preview never publishes a partial cache file', async t => {
  const app = fixture(t);
  let cancelled = false;
  const service = createLocalPreviewService({ dataDirectory: app.root, runFfmpeg: async (args, options) => {
    fs.writeFileSync(args.at(-1), 'partial'); cancelled = true; options.onProgress?.(20);
  } });
  await assert.rejects(service.prepare({ ...app.video, fingerprintV2: 'cancelled' }, { isCancelled: () => cancelled }), /取消/);
  const paths = service.cachePaths({ ...app.video, fingerprintV2: 'cancelled' });
  assert.equal(fs.existsSync(paths.previewPath), false);
  assert.equal(fs.readdirSync(path.dirname(paths.previewPath)).some(name => name.includes('cancelled')), false);
});
