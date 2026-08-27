const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { motionDetections, linkBallTracks, detectGoalEvents, MVP_CANDIDATE_TRACKING_OPTIONS } = require("../electron/vision/yolox.cjs");

const ROOT = path.resolve(__dirname, "..");
const FRAME_SIZE = 416 * 416 * 3;

function parseTimestamp(value) {
  const text = value.trim();
  if (!text) return null;
  const colon = text.match(/^(\d+):(\d{2})$/);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  const compact = text.match(/^(\d{2})(\d{2})$/);
  if (compact) return Number(compact[1]) * 60 + Number(compact[2]);
  throw new Error(`无法解析进球时间：${value}`);
}

function readGroundTruth(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8")
    .split(/\r?\n/)
    .map(parseTimestamp)
    .filter((value) => value !== null);
}

function centeredCrop(width, height, hoopRegion) {
  const cropWidth = Math.round(width * 0.22);
  const cropHeight = Math.round(height * 0.34);
  const centerX = (hoopRegion.x + hoopRegion.width / 2) * width;
  const centerY = (hoopRegion.y + hoopRegion.height / 2) * height;
  return {
    x: Math.max(0, Math.min(width - cropWidth, Math.round(centerX - cropWidth / 2))),
    y: Math.max(0, Math.min(height - cropHeight, Math.round(centerY - cropHeight / 2))),
    width: cropWidth,
    height: cropHeight,
    source: "real-regression-hoop-roi",
  };
}

function scanVideo(sample, fps, options = {}) {
  return new Promise((resolve, reject) => {
    const videoPath = path.join(ROOT, sample.video);
    if (!fs.existsSync(videoPath)) return reject(new Error(`缺少本地回归视频：${sample.video}`));
    const crop = centeredCrop(sample.width, sample.height, sample.hoopRegion);
    const filter = `fps=${fps},crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:0:0:color=0x727272`;
    const startTime = Number.isFinite(options.startTime) ? Math.max(0, options.startTime) : 0;
    const requestedDuration = Number.isFinite(options.duration) ? Math.max(0.125, options.duration) : null;
    const inputArguments = ["-hide_banner", "-loglevel", "error"];
    if (startTime > 0) inputArguments.push("-ss", String(startTime));
    inputArguments.push("-i", videoPath);
    if (requestedDuration !== null) inputArguments.push("-t", String(Math.min(requestedDuration, sample.duration - startTime)));
    const child = spawn(ffmpegPath, [
      ...inputArguments, "-an", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1",
    ], { windowsHide: true });
    let pending = Buffer.alloc(0);
    let previous = null;
    let frameIndex = 0;
    let stderr = "";
    const frames = [];

    child.stdout.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= FRAME_SIZE) {
        const current = pending.subarray(0, FRAME_SIZE);
        pending = pending.subarray(FRAME_SIZE);
        const time = Number((startTime + frameIndex / fps).toFixed(3));
        const detections = motionDetections(previous, current, crop, sample.hoopRegion, sample.width, sample.height)
          .map(({ x1, y1, x2, y2, ...detection }) => detection);
        frames.push({ time, detections });
        previous = Buffer.from(current);
        frameIndex += 1;
        if (frameIndex % (fps * 30) === 0) process.stdout.write(`\r${sample.id}.mp4 已扫描至 ${Math.round(time)} 秒`);
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      process.stdout.write("\n");
      if (code !== 0) return reject(new Error(stderr.trim() || `FFmpeg 退出码 ${code}`));
      linkBallTracks(frames, MVP_CANDIDATE_TRACKING_OPTIONS);
      resolve({ frames, events: detectGoalEvents(frames, sample.hoopRegion, sample.duration) });
    });
  });
}

function evaluate(expected, events, tolerance) {
  const unmatchedEvents = new Set(events.map((_, index) => index));
  const matches = [];
  const misses = [];
  for (const expectedTime of expected) {
    let bestIndex = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const index of unmatchedEvents) {
      const delta = Math.abs(events[index].eventTime - expectedTime);
      if (delta <= tolerance && delta < bestDelta) {
        bestIndex = index;
        bestDelta = delta;
      }
    }
    if (bestIndex >= 0) {
      unmatchedEvents.delete(bestIndex);
      matches.push({ expected: expectedTime, detected: events[bestIndex].eventTime, delta: Number(bestDelta.toFixed(3)), event: events[bestIndex] });
    } else {
      misses.push(expectedTime);
    }
  }
  const falsePositiveEvents = [...unmatchedEvents].map((index) => events[index]);
  const falsePositives = falsePositiveEvents.map((event) => event.eventTime);
  const precision = matches.length / Math.max(1, matches.length + falsePositives.length);
  const recall = matches.length / Math.max(1, expected.length);
  const shadow = {
    mode: events.find((event) => event.verifier)?.verifier.mode || "unavailable",
    threshold: events.find((event) => event.verifier)?.verifier.threshold ?? null,
    matchedLikelyGoal: matches.filter((match) => match.event.verifier?.decision === "likely_goal").length,
    falsePositiveLikelyGoal: falsePositiveEvents.filter((event) => event.verifier?.decision === "likely_goal").length,
  };
  return { matches, misses, falsePositives, falsePositiveEvents, precision, recall, shadow };
}

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${rest.toFixed(1).padStart(4, "0")}`;
}

function markdownReport(report) {
  const lines = [
    "# BasketCut 真实视频回归报告",
    "",
    `- 生成时间：${report.generatedAt}`,
    `- 视频数量：${report.summary.videoCount}`,
    `- 标注进球：${report.summary.expected}`,
    `- 正确命中：${report.summary.matched}`,
    `- 漏报：${report.summary.missed}`,
    `- 误报：${report.summary.falsePositives}`,
    `- 召回率：${(report.summary.recall * 100).toFixed(1)}%`,
    `- 精确率：${(report.summary.precision * 100).toFixed(1)}%`,
    `- 小模型影子结果：保留 ${report.summary.shadow.matchedLikelyGoal}/${report.summary.matched} 个已命中候选，同时仍会保留 ${report.summary.shadow.falsePositiveLikelyGoal}/${report.summary.falsePositives} 个误报`,
    "",
    "> 本报告由整段篮筐区域连续运动扫描生成。测试视频保留在本地，不写入报告或 Git。",
    "",
  ];
  for (const item of report.videos) {
    lines.push(`## ${item.id}.mp4`, "", `- 标注 ${item.expectedCount} 个，命中 ${item.matchedCount} 个，漏报 ${item.misses.length} 个，误报 ${item.falsePositives.length} 个`, `- 召回率 ${(item.recall * 100).toFixed(1)}%，精确率 ${(item.precision * 100).toFixed(1)}%`);
    lines.push(`- 漏报时间：${item.misses.length ? item.misses.map(formatTime).join("、") : "无"}`);
    lines.push(`- 误报时间：${item.falsePositives.length ? item.falsePositives.map(formatTime).join("、") : "无"}`, "");
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const manifestPath = path.join(ROOT, "tests/fixtures/real-video-regression.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const arguments = process.argv.slice(2);
  const splitArgument = arguments.find((argument) => argument.startsWith("--split="));
  const requestedSplit = splitArgument?.slice("--split=".length);
  const requestedIds = new Set(arguments.filter((argument) => !argument.startsWith("--")));
  const samples = requestedIds.size
    ? manifest.videos.filter((sample) => requestedIds.has(sample.id))
    : requestedSplit
      ? manifest.videos.filter((sample) => sample.split === requestedSplit)
      : manifest.videos.filter((sample) => sample.split !== "validation");
  if (!samples.length) throw new Error(`没有找到回归视频编号：${[...requestedIds].join("、")}`);
  const results = [];
  for (const sample of samples) {
    const expected = readGroundTruth(sample.annotations);
    console.log(`开始扫描 ${sample.id}.mp4：${expected.length} 个标注进球`);
    const { events } = await scanVideo(sample, manifest.sampleFps);
    const evaluation = evaluate(expected, events, manifest.matchToleranceSeconds);
    results.push({
      id: sample.id,
      split: sample.split || "tuning",
      expectedCount: expected.length,
      detectedCount: events.length,
      matchedCount: evaluation.matches.length,
      ...evaluation,
    });
  }
  const totals = results.reduce((sum, item) => ({
    expected: sum.expected + item.expectedCount,
    matched: sum.matched + item.matchedCount,
    missed: sum.missed + item.misses.length,
    falsePositives: sum.falsePositives + item.falsePositives.length,
    shadowMatchedLikelyGoal: sum.shadowMatchedLikelyGoal + item.shadow.matchedLikelyGoal,
    shadowFalsePositiveLikelyGoal: sum.shadowFalsePositiveLikelyGoal + item.shadow.falsePositiveLikelyGoal,
  }), { expected: 0, matched: 0, missed: 0, falsePositives: 0, shadowMatchedLikelyGoal: 0, shadowFalsePositiveLikelyGoal: 0 });
  const report = {
    generatedAt: new Date().toISOString(),
    settings: { sampleFps: manifest.sampleFps, matchToleranceSeconds: manifest.matchToleranceSeconds, split: requestedSplit || "tuning" },
    summary: {
      videoCount: results.length,
      ...totals,
      recall: totals.matched / Math.max(1, totals.expected),
      precision: totals.matched / Math.max(1, totals.matched + totals.falsePositives),
      shadow: {
        mode: results.find((item) => item.shadow.mode !== "unavailable")?.shadow.mode || "unavailable",
        threshold: results.find((item) => item.shadow.threshold !== null)?.shadow.threshold ?? null,
        matchedLikelyGoal: totals.shadowMatchedLikelyGoal,
        falsePositiveLikelyGoal: totals.shadowFalsePositiveLikelyGoal,
      },
    },
    videos: results,
  };
  const outputDirectory = path.join(ROOT, "artifacts", "real-regression");
  fs.mkdirSync(outputDirectory, { recursive: true });
  const outputPrefix = requestedSplit === "validation" ? "validation-latest" : "latest";
  fs.writeFileSync(path.join(outputDirectory, `${outputPrefix}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outputDirectory, `${outputPrefix}.md`), markdownReport(report));
  console.log(markdownReport(report));
}

if (require.main === module) main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = { parseTimestamp, readGroundTruth, centeredCrop, scanVideo, evaluate, markdownReport };
