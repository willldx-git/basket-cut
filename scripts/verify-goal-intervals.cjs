// 预估进球区间真实数据验证（开发工具，不进入产品链路）。
// 输出：区间生成率/单点兜底率/不确定比例、长度中位数与高分位数、
// 命中候选的粗粒度参考包含情况（不用于定位覆盖率）、误报单独统计，
// 并为后续人工逐帧标注抽取出帧条图。测试视频只在本机读取，不写入 Git。

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { motionDetections, linkBallTracks, detectGoalEvents, MVP_CANDIDATE_TRACKING_OPTIONS } = require("../electron/vision/yolox.cjs");
const { resolveGoalMarker, GOAL_INTERVAL_DISPLAY } = require("../src/goal-interval-display.ts");

const ROOT = path.resolve(__dirname, "..");
const FRAME_SIZE = 416 * 416 * 3;
const OUTPUT_DIR = process.env.BASKETCUT_INTERVAL_VERIFY_DIR || "/private/tmp/basketcut-goal-interval-verification";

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
    source: "interval-verify-hoop-roi",
  };
}

function scanVideo(sample, fps) {
  return new Promise((resolve, reject) => {
    const videoPath = path.join(ROOT, sample.video);
    if (!fs.existsSync(videoPath)) return reject(new Error(`缺少本地回归视频：${sample.video}`));
    const crop = centeredCrop(sample.width, sample.height, sample.hoopRegion);
    const filter = `fps=${fps},crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:0:0:color=0x727272`;
    const child = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-i", videoPath,
      "-an", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1",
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
        const time = Number((frameIndex / fps).toFixed(3));
        const detections = motionDetections(previous, current, crop, sample.hoopRegion, sample.width, sample.height)
          .map(({ x1, y1, x2, y2, ...detection }) => detection);
        frames.push({ time, detections });
        previous = Buffer.from(current);
        frameIndex += 1;
        if (frameIndex % (fps * 60) === 0) process.stdout.write(`\r${sample.id}.mp4 已扫描至 ${Math.round(time)} 秒`);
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

function matchEvents(expected, events, tolerance) {
  const unmatched = new Set(events.map((_, index) => index));
  const matches = [];
  const misses = [];
  for (const expectedTime of expected) {
    let bestIndex = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const index of unmatched) {
      const delta = Math.abs(events[index].eventTime - expectedTime);
      if (delta <= tolerance && delta < bestDelta) { bestIndex = index; bestDelta = delta; }
    }
    if (bestIndex >= 0) {
      unmatched.delete(bestIndex);
      matches.push({ expected: expectedTime, event: events[bestIndex], delta: Number(bestDelta.toFixed(3)) });
    } else {
      misses.push(expectedTime);
    }
  }
  return { matches, misses, falsePositiveEvents: [...unmatched].map((index) => events[index]) };
}

function percentile(sorted, ratio) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

function displayModeFor(event, videoDuration) {
  const start = Math.max(0, event.eventTime - 3);
  const end = Math.min(videoDuration, event.eventTime + 1);
  return resolveGoalMarker({
    start, duration: end - start, eventTime: event.eventTime,
    goalInterval: event.goalInterval, goalIntervalFailure: event.goalIntervalFailure,
  });
}

async function extractFrameStrip(sample, event, tag) {
  const interval = event.goalInterval;
  if (!interval) return null;
  const windowStart = Math.max(0, interval.start - 0.4);
  const windowEnd = Math.min(sample.duration, interval.end + 0.4);
  const output = path.join(OUTPUT_DIR, "frames", `${tag}.jpg`);
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-ss", windowStart.toFixed(3), "-to", windowEnd.toFixed(3),
    "-i", path.join(ROOT, sample.video),
    "-vf", "fps=10,scale=384:216,tile=4x4",
    "-frames:v", "1", "-q:v", "4", output,
  ];
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `抽帧退出码 ${code}`)));
  });
  return { output, windowStart: Number(windowStart.toFixed(3)), frameFps: 10 };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/real-video-regression.json"), "utf8"));
  const fps = manifest.sampleFps || 8;
  const tolerance = manifest.matchToleranceSeconds || 2;
  const requestedIds = new Set(process.argv.slice(2).filter((argument) => !argument.startsWith("--")));
  const frameCheckIds = new Set((process.argv.slice(2).find((argument) => argument.startsWith("--frame-check=")) || "").replace("--frame-check=", "").split(",").filter(Boolean));
  const samples = requestedIds.size ? manifest.videos.filter((sample) => requestedIds.has(sample.id)) : manifest.videos;
  fs.mkdirSync(path.join(OUTPUT_DIR, "frames"), { recursive: true });

  const report = {
    generatedAt: new Date().toISOString(),
    annotationStandard: "正式帧级标注标准应为：篮球球心首次穿过篮圈水平面并进入网内的画面帧；无法辨认时记录可确认时间范围或不确定。当前输入仅为整秒粗粒度进球参考，未形成正式帧级标注，不能用于证明亚秒定位覆盖率。",
    displayLimits: { ...GOAL_INTERVAL_DISPLAY },
    videos: [],
    totals: null,
  };

  for (const sample of samples) {
    const expected = readGroundTruth(sample.annotations);
    const { events } = await scanVideo(sample, fps);
    const { matches, misses, falsePositiveEvents } = matchEvents(expected, events, tolerance);
    const withInterval = events.filter((event) => event.goalInterval);
    const lengths = withInterval.map((event) => Number((event.goalInterval.end - event.goalInterval.start).toFixed(3))).sort((a, b) => a - b);
    const displayModes = events.map((event) => ({ event, marker: displayModeFor(event, sample.duration) }));
    const matchedInterval = matches.filter((match) => match.event.goalInterval);
    const coarseContained = matchedInterval.filter((match) => match.expected >= match.event.goalInterval.start && match.expected <= match.event.goalInterval.end);

    const frameChecks = [];
    const frameCheckMax = 4;
    if (frameCheckIds.has(sample.id)) {
      for (const match of matches.slice(0, frameCheckMax)) {
        const tag = `${sample.id}-${match.event.eventTime.toFixed(3)}`;
        const strip = await extractFrameStrip(sample, match.event, tag).catch((error) => ({ error: error.message }));
        frameChecks.push({ expected: match.expected, eventTime: match.event.eventTime, interval: match.event.goalInterval ?? null, uncertain: match.event.goalInterval?.uncertain ?? null, strip });
      }
    }

    report.videos.push({
      id: sample.id,
      split: sample.split,
      expectedCount: expected.length,
      matched: matches.length,
      misses,
      falsePositiveCount: falsePositiveEvents.length,
      events: events.length,
      intervalGenerated: withInterval.length,
      intervalFailed: events.filter((event) => !event.goalInterval).map((event) => ({ eventTime: event.eventTime, reason: event.goalIntervalFailure ?? "未知" })),
      uncertainCount: withInterval.filter((event) => event.goalInterval.uncertain).length,
      lengthMedian: percentile(lengths, 0.5),
      lengthP90: percentile(lengths, 0.9),
      lengthMax: lengths.at(-1) ?? null,
      displayIntervalCount: displayModes.filter((item) => item.marker?.mode === "interval").length,
      displayPointCount: displayModes.filter((item) => item.marker?.mode === "point").length,
      matchedWithInterval: matchedInterval.length,
      coarseReferenceContained: coarseContained.length,
      falsePositivesWithInterval: falsePositiveEvents.filter((event) => event.goalInterval).length,
      frameChecks,
    });
  }

  const all = report.videos;
  const sum = (key) => all.reduce((total, video) => total + video[key], 0);
  report.totals = {
    events: sum("events"),
    intervalGenerated: sum("intervalGenerated"),
    uncertainCount: sum("uncertainCount"),
    displayIntervalCount: sum("displayIntervalCount"),
    displayPointCount: sum("displayPointCount"),
    matched: sum("matched"),
    matchedWithInterval: sum("matchedWithInterval"),
    coarseReferenceContained: sum("coarseReferenceContained"),
    falsePositiveCount: sum("falsePositiveCount"),
    falsePositivesWithInterval: sum("falsePositivesWithInterval"),
  };

  const reportPath = path.join(OUTPUT_DIR, "interval-verification.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`验证报告已写入 ${reportPath}`);
  console.log(JSON.stringify(report.totals, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
