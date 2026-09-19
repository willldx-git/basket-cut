const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

test("本地 Web 源码部署固定 Node 24 与 npm 11 且不再发布 Electron 入口", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.deepEqual(manifest.engines, { node: "24.x", npm: ">=11 <12" });
  assert.equal(manifest.scripts.start, "node electron/local-web-cli.cjs start --default");
  assert.equal(manifest.scripts.stop, "node electron/local-web-cli.cjs stop --default");
  assert.equal(manifest.scripts.dev, "npm run build && node electron/local-web-cli.cjs start --default");
  assert.equal(manifest.main, undefined);
  assert.equal(manifest.scripts["start:electron"], undefined);
  assert.equal(manifest.devDependencies.electron, undefined);
  assert.equal(manifest.devDependencies.concurrently, undefined);
  assert.equal(manifest.devDependencies["wait-on"], undefined);
});

test("直接依赖全部使用精确版本且与 lockfile 根声明一致", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  for (const section of ["dependencies", "devDependencies"]) {
    assert.deepEqual(lock.packages[""][section], manifest[section]);
    for (const [name, version] of Object.entries(manifest[section])) {
      assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `${name} 必须固定精确版本`);
    }
  }
  assert.deepEqual(lock.packages[""].engines, manifest.engines);
});

test("Node 类型定义与冻结主版本一致", () => {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.match(lock.packages["node_modules/@types/node"].version, /^24\./);
});
