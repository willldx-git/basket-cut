const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

test("仓库根许可证与 npm 元数据统一为 Apache-2.0", () => {
  const license = fs.readFileSync(path.join(root, "LICENSE"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const packageLock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));

  assert.match(license, /Apache License\s+Version 2\.0, January 2004/);
  assert.match(license, /Copyright 2026 willldx-git/);
  assert.match(license, /END OF TERMS AND CONDITIONS/);
  assert.equal(packageJson.license, "Apache-2.0");
  assert.equal(packageLock.packages[""].license, "Apache-2.0");
});
