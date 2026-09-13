const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClipThumbnailService } = require('../electron/clip-thumbnail-service.cjs');

test('shared thumbnail service uses stable content identity and cached JPEG data URLs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-thumbnails-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'game.mp4'); fs.writeFileSync(source, 'video');
  const calls = [];
  const service = createClipThumbnailService({ dataDirectory: root, runFfmpeg: async args => {
    calls.push(args); fs.writeFileSync(args.at(-1), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  } });
  const project = { sourceVideo: { duration: 20, fingerprintV2: 'content-v2' }, clips: [
    { id: 'one', start: 1, duration: 4, eventTime: 3 },
    { id: 'two', start: 18, duration: 4 },
  ] };
  const first = await service.generate(project, source);
  assert.deepEqual(first.map(item => item.clipId), ['one', 'two']);
  assert.ok(first.every(item => item.thumbnailUrl.startsWith('data:image/jpeg;base64,')));
  assert.equal(calls.length, 2);
  assert.equal(calls[0][calls[0].indexOf('-ss') + 1], '3');
  assert.equal(calls[1][calls[1].indexOf('-ss') + 1], '20');
  assert.deepEqual(await service.generate(project, source), first);
  assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(first).includes(root), false);
});

test('shared thumbnail service returns null thumbnails when source is unavailable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-thumbnails-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = createClipThumbnailService({ dataDirectory: root, runFfmpeg: async () => {} });
  const project = { sourceVideo: { duration: 20 }, clips: [{ id: 'one', start: 1, duration: 4 }] };
  assert.deepEqual(await service.generate(project, path.join(root, 'missing.mp4')), [{ clipId: 'one', thumbnailUrl: null }]);
});
