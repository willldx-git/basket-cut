const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cleanManagedCache, cleanExportTempDirectory } = require("../electron/cache-manager.cjs");

function tempRoot(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-cache-test-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("cache cleanup only removes stale files from managed categories", (context) => {
  const root = tempRoot(context);
  const managed = path.join(root, "cache", "previews");
  const unmanaged = path.join(root, "cache", "private");
  fs.mkdirSync(managed, { recursive: true });
  fs.mkdirSync(unmanaged, { recursive: true });
  const stale = path.join(managed, "stale.mp4");
  const fresh = path.join(managed, "fresh.mp4");
  const untouched = path.join(unmanaged, "keep.mov");
  fs.writeFileSync(stale, "old"); fs.writeFileSync(fresh, "new"); fs.writeFileSync(untouched, "source");
  fs.utimesSync(stale, new Date(0), new Date(0));
  const result = cleanManagedCache(root, { now: Date.now(), maxAgeMs: 1000 });
  assert.equal(result.removedFiles, 1);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(untouched), true);
});

test("cache cleanup removes empty nested hash directories", (context) => {
  const root = tempRoot(context);
  const nested = path.join(root, "cache", "candidate-thumbnails", "old-source");
  fs.mkdirSync(nested, { recursive: true });
  const stale = path.join(nested, "old.jpg");
  fs.writeFileSync(stale, "old");
  fs.utimesSync(stale, new Date(0), new Date(0));
  cleanManagedCache(root, { now: Date.now(), maxAgeMs: 1000 });
  assert.equal(fs.existsSync(nested), false);
});

test("export cleanup rejects paths outside the selected output directory", (context) => {
  const root = tempRoot(context);
  const output = path.join(root, "exports");
  const safe = path.join(output, ".basketcut-export-safe");
  const source = path.join(root, "source-video");
  fs.mkdirSync(safe, { recursive: true }); fs.mkdirSync(source, { recursive: true });
  assert.equal(cleanExportTempDirectory(source, output), false);
  assert.equal(fs.existsSync(source), true);
  assert.equal(cleanExportTempDirectory(safe, output), true);
  assert.equal(fs.existsSync(safe), false);
});
