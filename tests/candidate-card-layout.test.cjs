const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");

test("候选卡片按摘要、复核操作和片段操作的顺序排列", () => {
  const mainIndex = app.indexOf('className="clip-card-main"');
  const reviewIndex = app.indexOf('className="clip-review-actions"', mainIndex);
  const primaryIndex = app.indexOf('className="clip-primary-actions"', reviewIndex);

  assert.notEqual(mainIndex, -1);
  assert.ok(reviewIndex > mainIndex);
  assert.ok(primaryIndex > reviewIndex);
});

test("确认进球和标记误报仅在调试模式显示", () => {
  assert.match(app, /debugModeEnabled && !clip\.isDeleted && \(clip\.source === "automatic" \|\| clip\.source === "manual-ball"\) && <div className="clip-review-actions">/);
});

test("候选卡片操作按钮进入正常布局流并随内容自然增高", () => {
  assert.match(styles, /\.clip-card \{ height: auto; min-height: 0; padding: 9px; flex-direction: column; gap: 7px; \}/);
  assert.match(styles, /\.clip-card-main \{ position: relative; display: flex; width: 100%; min-width: 0; gap: 10px; \}/);
  assert.match(styles, /\.clip-review-actions \{ position: static !important; inset: auto !important;[^}]+width: 100%;/);
  assert.match(styles, /\.clip-primary-actions \{ position: static !important; inset: auto !important;[^}]+width: 100%;/);
});
