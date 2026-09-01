const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  sanitizeBaseName, normalizeExportRequest, buildOutputPlan, estimateExportBytes, qualitySettings, buildClipTranscodeArgs,
} = require("../electron/exporter.cjs");

const mainProcessSource = fs.readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");

function request(overrides = {}) {
  return normalizeExportRequest({
    projectId: "project-1",
    sourcePath: "/tmp/game.mp4",
    outputDirectory: "/tmp/exports",
    clips: [{ id: 1, name: "进球候选 1", start: 12, duration: 11 }, { id: 2, name: "进球候选 2", start: 30, duration: 9 }],
    quality: "720p",
    mode: "combined",
    includeAudio: true,
    conflictPolicy: "rename",
    baseName: "周六比赛",
    ...overrides,
  }, 60);
}

test("导出请求会验证片段边界并按比赛时间排序", () => {
  const normalized = request({ clips: [{ id: 2, name: "后", start: 30, duration: 5 }, { id: 1, name: "前", start: 3, duration: 6 }] });
  assert.deepEqual(normalized.clips.map((clip) => clip.id), [1, 2]);
  assert.throws(() => request({ clips: [{ start: 58, duration: 5 }] }), /超出视频时长/);
  assert.throws(() => request({ outputDirectory: "relative" }), /导出目录无效/);
  assert.throws(() => request({ clips: [{ id: 1, start: 3, duration: 5 }, { id: 2, start: 7, duration: 3 }] }), /发生重叠/);
});

test("合并导出生成一个稳定文件名，独立导出为每个片段生成文件", () => {
  const combined = buildOutputPlan(request());
  assert.equal(combined.outputPaths.length, 1);
  assert.equal(path.basename(combined.outputPaths[0]), "周六比赛-进球集锦.mp4");
  const individual = buildOutputPlan(request({ mode: "individual" }));
  assert.deepEqual(individual.outputPaths.map((item) => path.basename(item)), ["周六比赛-01-进球候选 1.mp4", "周六比赛-02-进球候选 2.mp4"]);
});

test("同名文件可自动重命名或按覆盖策略保留原路径", () => {
  const original = "/tmp/exports/周六比赛-进球集锦.mp4";
  const renamed = buildOutputPlan(request(), (filePath) => filePath === original);
  assert.deepEqual(renamed.conflicts, [original]);
  assert.equal(path.basename(renamed.outputPaths[0]), "周六比赛-进球集锦 (2).mp4");
  const overwrite = buildOutputPlan(request({ conflictPolicy: "overwrite" }), (filePath) => filePath === original);
  assert.equal(overwrite.outputPaths[0], original);
});

test("文件名会移除路径与系统保留字符", () => {
  assert.equal(sanitizeBaseName('  决赛/:*?"<>|.mp4  '), "决赛--------");
  assert.equal(sanitizeBaseName(""), "BasketCut");
});

test("导出大小预估会随时长、清晰度和声音变化", () => {
  const base = request();
  const withAudio = estimateExportBytes({ clips: base.clips, quality: "720p", includeAudio: true, width: 1920, height: 1080, fps: 30 });
  const muted = estimateExportBytes({ clips: base.clips, quality: "720p", includeAudio: false, width: 1920, height: 1080, fps: 30 });
  const original = estimateExportBytes({ clips: base.clips, quality: "original", includeAudio: true, width: 1920, height: 1080, fps: 30 });
  assert.ok(withAudio > muted);
  assert.ok(original > withAudio);
  assert.deepEqual(qualitySettings("540p"), { scale: "scale=-2:'min(540,ih)'", crf: "26" });
});

test("片段导出保持原始边界且不添加视频或音频淡入淡出", () => {
  assert.match(mainProcessSource, /buildClipTranscodeArgs\(\{ sourcePath, outputPath, clip, quality, includeAudio \}\)/);
  assert.doesNotMatch(mainProcessSource, /fade=t|afade=t/);
  const withAudio = buildClipTranscodeArgs({
    sourcePath: "/tmp/game.mp4",
    outputPath: "/tmp/clip.mp4",
    clip: { start: 12, duration: 4 },
    quality: "720p",
    includeAudio: true,
  });
  assert.equal(withAudio.duration, 4);
  assert.equal(withAudio.args.includes("-af"), false);
  assert.equal(withAudio.args.join(" ").includes("fade="), false);
  assert.equal(withAudio.args.join(" ").includes("afade="), false);
  assert.deepEqual(withAudio.args.slice(withAudio.args.indexOf("-ss"), withAudio.args.indexOf("-i") + 2), ["-ss", "12", "-t", "4", "-i", "/tmp/game.mp4"]);

  const originalMuted = buildClipTranscodeArgs({
    sourcePath: "/tmp/game.mp4",
    outputPath: "/tmp/clip-muted.mp4",
    clip: { start: 2, duration: 3 },
    quality: "original",
    includeAudio: false,
  });
  assert.equal(originalMuted.args.includes("-vf"), false);
  assert.equal(originalMuted.args.includes("-an"), true);
});
