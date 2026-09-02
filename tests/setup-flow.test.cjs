const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeSetupState, prepareManualClipsForReimport, confidenceTier } = require("../electron/setup-flow.cjs");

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

test("重新导入只保留手动片段并标记需要重新确认", () => {
  const clips = prepareManualClipsForReimport([
    { id: "manual", source: "manual", start: 8, duration: 5, selected: true, aiStart: 8, aiDuration: 5, eventTime: 11, reviewStatus: "confirmed_goal" },
    { id: "auto", source: "automatic", start: 12, duration: 4 },
  ], 10);
  assert.equal(clips.length, 1);
  assert.equal(clips[0].id, "manual");
  assert.equal(clips[0].needsReconfirmation, true);
  assert.equal(clips[0].selected, false);
  assert.equal(clips[0].start + clips[0].duration, 10);
  assert.equal(clips[0].eventTime, undefined);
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
