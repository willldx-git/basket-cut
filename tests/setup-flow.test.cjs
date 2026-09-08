const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeSetupState, confidenceTier } = require("../electron/setup-flow.cjs");

const styles = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");

const sourceVideo = { path: "/tmp/game.mp4" };

test("准备流程初始停留原视频，步骤解锁不会自动跳转", () => {
  assert.deepEqual(normalizeSetupState({ setup: { activePanel: "hoop-marking" }, clips: [] }, null), {
    activePanel: "source-preview", ballValidation: null, resultsStale: false,
  });
  const imported = normalizeSetupState({ regionConfirmed: false, hoopRegion: null, setup: { activePanel: "source-preview" }, clips: [] }, sourceVideo);
  assert.equal(imported.activePanel, "source-preview");
});

test("篮球页和分析页必须满足前置步骤，恢复时会安全回退", () => {
  const missingHoop = normalizeSetupState({ setup: { activePanel: "ball-marking" }, clips: [] }, sourceVideo);
  assert.equal(missingHoop.activePanel, "source-preview");
  const hoopOnly = normalizeSetupState({ regionConfirmed: true, hoopRegion: { x: 0.5 }, setup: { activePanel: "analysis-progress" }, clips: [] }, sourceVideo);
  assert.equal(hoopOnly.activePanel, "source-preview");
  const ready = normalizeSetupState({ regionConfirmed: true, hoopRegion: { x: 0.5 }, ballMark: { time: 4 }, setup: { activePanel: "analysis-progress", ballValidation: { status: "valid", start: 2.75, end: 5.25, trackedFrames: 8, checkedAt: "2026-08-31T00:00:00.000Z" } }, clips: [] }, sourceVideo);
  assert.equal(ready.activePanel, "analysis-progress");
  assert.equal(ready.ballValidation.trackedFrames, 8);
});

test("结果页恢复需要真实自动结果，过期状态仅随结果保留", () => {
  const empty = normalizeSetupState({ setup: { activePanel: "results", resultsStale: true }, clips: [] }, sourceVideo);
  assert.equal(empty.activePanel, "source-preview");
  assert.equal(empty.resultsStale, false);
  const results = normalizeSetupState({ setup: { activePanel: "results", resultsStale: true }, clips: [{ source: "automatic" }] }, sourceVideo);
  assert.equal(results.activePanel, "results");
  assert.equal(results.resultsStale, true);
});

test("事件可信度按 60 和 30 分界分档", () => {
  assert.deepEqual(confidenceTier(0.6), { percent: 60, tier: "high", label: "高" });
  assert.deepEqual(confidenceTier(0.599), { percent: 60, tier: "high", label: "高" });
  assert.deepEqual(confidenceTier(0.59), { percent: 59, tier: "medium", label: "中" });
  assert.deepEqual(confidenceTier(0.29), { percent: 29, tier: "low", label: "低" });
});

test("旧项目已有真实局部轨迹时兼容恢复篮球步骤", () => {
  const restored = normalizeSetupState({
    updatedAt: "2026-08-30T00:00:00.000Z",
    regionConfirmed: true,
    hoopRegion: { x: 0.5 },
    ballMark: { time: 8 },
    ballTrackingResult: { start: 6.75, end: 9.25, summary: { trackedFrames: 6 } },
    setup: { activePanel: "source-preview" },
    clips: [],
  }, sourceVideo);
  assert.equal(restored.ballValidation.status, "valid");
  assert.equal(restored.ballValidation.trackedFrames, 6);
});

test("识别按钮所有状态都给可点击光标，仅禁用时显示禁用光标", () => {
  // 0099：默认态（开始识别/重新识别）此前没有 cursor，鼠标悬停不变手型，只有 .ready 高亮态才变。
  assert.match(app, /className=\{`setup-detect-button \$\{detectHighlighted/);
  assert.match(styles, /\.setup-detect-button\{[^}]*cursor:pointer\}/);
  assert.match(styles, /\.setup-detect-button:disabled\{cursor:not-allowed/);
});

test("识别完成后的 renderer 二次规范化必须携带视频身份，不能覆盖掉稳定候选 ID", () => {
  assert.match(
    app,
    /normalizeAutomaticClips\([\s\S]*?result\.goalCandidates \?\? \[\],[\s\S]*?candidateReviews, video\.fingerprintV2 \|\| video\.fingerprint/,
  );
});
