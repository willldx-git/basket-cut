const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runFullVideoDetection, scanCrop } = require("../electron/vision/full-video-scan.cjs");
const { performanceSettings, inferenceSessionOptions } = require("../electron/vision/performance.cjs");

function fakeFfmpeg(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-full-scan-test-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "fake-ffmpeg.cjs");
  fs.writeFileSync(executable, [
    "#!/usr/bin/env node",
    "const size = 416 * 416 * 3;",
    "process.stdout.write(Buffer.alloc(size * 2));",
    "",
  ].join("\n"), "utf8");
  fs.chmodSync(executable, 0o755);
  return executable;
}

test("性能模式会映射到扫描帧率和解码推理线程", () => {
  assert.deepEqual(performanceSettings("节能"), { mode: "节能", sampleFps: 6, ffmpegThreads: 2, onnxThreads: 2 });
  assert.deepEqual(performanceSettings("均衡"), { mode: "均衡", sampleFps: 8, ffmpegThreads: 4, onnxThreads: 4 });
  assert.deepEqual(performanceSettings("高性能"), { mode: "高性能", sampleFps: 8, ffmpegThreads: 8, onnxThreads: 8 });
  assert.equal(inferenceSessionOptions(performanceSettings("节能")).intraOpNumThreads, 2);
});

test("整段扫描会输出真实进度、进程句柄和检测结果结构", async (context) => {
  const executable = fakeFfmpeg(context);
  const progress = [];
  const processes = [];
  const result = await runFullVideoDetection({
    ffmpegPath: executable,
    videoPath: "/tmp/basketcut-test.mov",
    width: 1920,
    height: 1080,
    duration: 1,
    hoopRegion: { x: 0.5, y: 0.4, width: 0.06, height: 0.08 },
    visualVerifier: false,
    onProgress: (value) => progress.push(value),
    onProcess: (process) => processes.push(process),
    isCancelled: () => false,
  });

  assert.equal(result.summary.sampledFrames, 2);
  assert.equal(result.summary.evidenceFrames, 0);
  assert.equal(result.goalCandidates.length, 0);
  assert.equal(result.model.performanceMode, "均衡");
  assert.equal(result.model.sampleFps, 8);
  assert.ok(progress.some((item) => item.phase === "full-scan" && item.performanceMode === "均衡"));
  assert.ok(progress.some((item) => item.phase === "tracking"));
  assert.equal(processes.filter(Boolean).length, 1);
  assert.equal(processes.at(-1), null);
});

test("整段扫描 ROI 会保持在视频边界内", () => {
  const crop = scanCrop(1920, 1080, { x: 0.98, y: 0.9, width: 0.02, height: 0.03 });
  assert.equal(crop.x + crop.width, 1920);
  assert.equal(crop.y + crop.height, 1080);
});
