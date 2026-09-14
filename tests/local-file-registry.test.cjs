const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { assetId, createLocalFileRegistry } = require("../electron/local-file-registry.cjs");

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-file-registry-"));
  const assets = path.join(root, "assets");
  const output = path.join(root, "output");
  fs.mkdirSync(path.join(assets, "game-a"), { recursive: true });
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(assets, "game-a", "clip.mp4"), "video");
  fs.writeFileSync(path.join(assets, "notes.txt"), "private note");
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, assets, output };
}

test("素材目录只接受唯一安全 id 与真实绝对目录", (context) => {
  const files = fixture(context);
  assert.throws(() => createLocalFileRegistry({ assetDirectories: [{ id: "bad/id", path: files.assets }] }), /id 无效/);
  assert.throws(() => createLocalFileRegistry({ assetDirectories: [{ id: "same", path: files.assets }, { id: "same", path: files.assets }] }), /重复/);
  assert.throws(() => createLocalFileRegistry({ assetDirectories: [{ id: "first", path: files.assets }, { id: "second", path: files.assets }] }), /真实目录重复/);
  assert.throws(() => createLocalFileRegistry({ assetDirectories: [{ id: "relative", path: "assets" }] }), /绝对目录/);
  assert.throws(() => createLocalFileRegistry({ assetDirectories: [{ id: "path-label", path: files.assets, label: files.assets }] }), /label 无效/);
  assert.throws(() => createLocalFileRegistry({ assetDirectories: [{ id: "extra", path: files.assets, extra: true }] }), /配置字段无效/);
});

test("发现结果仅包含支持的视频和脱敏相对显示名，assetId 可稳定复现", (context) => {
  const files = fixture(context);
  const registry = createLocalFileRegistry({ assetDirectories: [{ id: "source", path: files.assets }] });
  const first = registry.refreshAssets();
  const second = registry.refreshAssets();
  assert.deepEqual(first, second);
  assert.deepEqual(first, [{ id: assetId("source", "game-a/clip.mp4"), rootId: "source", name: "clip.mp4", displayPath: "game-a/clip.mp4" }]);
  assert.equal(JSON.stringify(first).includes(files.root), false);
  assert.equal(JSON.stringify(first).includes("notes.txt"), false);
});

test("assetId 只能解析已发现对象，且返回路径不由调用方提供", (context) => {
  const files = fixture(context);
  const registry = createLocalFileRegistry({ assetDirectories: [{ id: "source", path: files.assets }] });
  const [listed] = registry.refreshAssets();
  assert.equal(registry.resolveAsset("asset_not_registered"), null);
  const resolved = registry.resolveAsset(listed.id);
  assert.equal(resolved.path, fs.realpathSync(path.join(files.assets, "game-a", "clip.mp4")));
  assert.equal(resolved.id, listed.id);
});

test("目录外符号链接不会登记，已登记对象被替换后会失效", (context) => {
  const files = fixture(context);
  const outside = path.join(files.root, "outside.mp4");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(files.assets, "escape.mp4"));
  const registry = createLocalFileRegistry({ assetDirectories: [{ id: "source", path: files.assets }] });
  const listed = registry.refreshAssets();
  assert.equal(listed.some((entry) => entry.name === "escape.mp4"), false);

  const clip = path.join(files.assets, "game-a", "clip.mp4");
  const clipId = listed.find((entry) => entry.name === "clip.mp4").id;
  fs.unlinkSync(clip);
  fs.symlinkSync(outside, clip);
  assert.equal(registry.resolveAsset(clipId), null);
});

test("导出目录只以 outputDirectoryId 对外，未知 id 和被替换目录拒绝解析", (context) => {
  const files = fixture(context);
  const registry = createLocalFileRegistry({ outputDirectories: [{ id: "exports", path: files.output, label: "比赛导出" }] });
  assert.deepEqual(registry.listOutputDirectories(), [{ id: "exports", label: "比赛导出" }]);
  assert.equal(JSON.stringify(registry.listOutputDirectories()).includes(files.output), false);
  assert.equal(registry.resolveOutputDirectory("unknown"), null);
  assert.equal(registry.resolveOutputDirectory("exports").path, fs.realpathSync(files.output));
});

test("系统选择的视频和导出目录持久登记，网页只获得脱敏对象 ID", (context) => {
  const files = fixture(context);
  const selectedVideo = path.join(files.root, "picked.mkv");
  fs.writeFileSync(selectedVideo, "selected-video");
  const first = createLocalFileRegistry({ stateDirectory: files.root });
  const asset = first.registerSelectedAsset(selectedVideo);
  const output = first.registerSelectedOutputDirectory(files.output);
  assert.match(asset.id, /^asset_[a-f0-9]{32}$/);
  assert.equal(asset.size, fs.statSync(selectedVideo).size);
  assert.match(output.id, /^output_[a-f0-9]{32}$/);
  assert.equal(JSON.stringify({ asset, output }).includes(files.root), false);

  const restored = createLocalFileRegistry({ stateDirectory: files.root });
  assert.equal(restored.resolveAsset(asset.id).path, fs.realpathSync(selectedVideo));
  assert.equal(restored.resolveOutputDirectory(output.id).path, fs.realpathSync(files.output));
  assert.deepEqual(restored.refreshAssets(), [asset]);
  assert.deepEqual(restored.listOutputDirectories(), [output]);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(files.root, "local-file-selections.json")).mode & 0o077, 0);

  fs.appendFileSync(selectedVideo, "changed");
  assert.equal(restored.resolveAsset(asset.id), null);
});

test("持久登记文件不信任磁盘中伪造的显示名称或无效身份", (context) => {
  const files = fixture(context);
  const selectedVideo = path.join(files.root, "safe.mp4");
  fs.writeFileSync(selectedVideo, "video");
  const realVideo = fs.realpathSync(selectedVideo);
  const realOutput = fs.realpathSync(files.output);
  const stat = fs.statSync(realVideo);
  const outputStat = fs.statSync(realOutput);
  fs.writeFileSync(path.join(files.root, "local-file-selections.json"), JSON.stringify({
    schemaVersion: 1,
    assets: [{ id: `asset_${"a".repeat(32)}`, path: realVideo, name: files.root, identity: { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } }],
    outputs: [{ id: `output_${"b".repeat(32)}`, path: realOutput, label: files.root, identity: { dev: outputStat.dev } }],
  }));
  const registry = createLocalFileRegistry({ stateDirectory: files.root });
  assert.equal(registry.refreshAssets()[0].name, "safe.mp4");
  assert.equal(JSON.stringify(registry.refreshAssets()).includes(files.root), false);
  assert.deepEqual(registry.listOutputDirectories(), []);
});
