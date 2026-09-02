const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { scanVideo } = require("./run-real-video-regression.cjs");
const { scoreGoalCandidates } = require("../electron/vision/temporal-verifier.cjs");
const { cleanEventFeatures } = require("../electron/vision/candidate-features.cjs");

const ROOT = path.resolve(__dirname, "..");

function reviewOutputDirectory(argv, previewMode) {
  const argument = argv.find((item) => item.startsWith("--output-dir="));
  if (!argument) return path.join(ROOT, "artifacts", previewMode ? "independent-review-preview" : "independent-review");
  const requested = argument.slice("--output-dir=".length).trim();
  if (!requested) throw new Error("--output-dir 不能为空");
  return path.resolve(requested);
}

function collectTrackEvidence(event, frames, radiusSeconds = 1.5) {
  return frames.flatMap((frame) => frame.detections
    .filter((detection) => detection.classKey === "sports_ball" && detection.trackId === event.trackId && Math.abs(frame.time - event.eventTime) <= radiusSeconds)
    .map((detection) => ({
      time: frame.time,
      x: detection.x,
      y: detection.y,
      width: detection.width,
      height: detection.height,
      confidence: detection.confidence,
    })));
}

function evenlySpacedEvents(events, limit) {
  if (events.length <= limit) return [...events];
  if (limit <= 1) return events.length ? [events[Math.floor(events.length / 2)]] : [];
  return Array.from({ length: limit }, (_, index) => events[Math.round((index * (events.length - 1)) / (limit - 1))]);
}

function evaluatePreviewFeedback(events, feedback, toleranceSeconds = 1.25) {
  const rows = feedback.items.map((item) => {
    const nearest = [...events].sort((a, b) => Math.abs(a.eventTime - item.eventTime) - Math.abs(b.eventTime - item.eventTime))[0];
    const matched = Boolean(nearest && Math.abs(nearest.eventTime - item.eventTime) <= toleranceSeconds);
    return {
      ...item,
      matched,
      detectedTime: matched ? nearest.eventTime : null,
      passed: item.result === "confirmed_goal" ? matched : !matched,
    };
  });
  return {
    toleranceSeconds,
    passed: rows.filter((item) => item.passed).length,
    total: rows.length,
    goalRecall: rows.filter((item) => item.result === "confirmed_goal" && item.matched).length / Math.max(1, rows.filter((item) => item.result === "confirmed_goal").length),
    missedShotRejection: rows.filter((item) => item.result === "missed_shot" && !item.matched).length / Math.max(1, rows.filter((item) => item.result === "missed_shot").length),
    items: rows,
  };
}

function selectFeedbackPreviewEvents(events, feedback, limit, toleranceSeconds = 1.25) {
  const confirmedMatches = (feedback?.items ?? [])
    .filter((item) => item.result === "confirmed_goal")
    .map((item) => [...events].sort((a, b) => Math.abs(a.eventTime - item.eventTime) - Math.abs(b.eventTime - item.eventTime))[0])
    .filter((event) => event && feedback.items.some((item) => item.result === "confirmed_goal" && Math.abs(event.eventTime - item.eventTime) <= toleranceSeconds));
  const required = [...new Map(confirmedMatches.map((event) => [event.eventTime, event])).values()];
  const requiredTimes = new Set(required.map((event) => event.eventTime));
  const remaining = events.filter((event) => !requiredTimes.has(event.eventTime));
  const extras = evenlySpacedEvents(remaining, Math.max(0, limit - required.length));
  return [...required, ...extras].sort((a, b) => a.eventTime - b.eventTime).slice(0, limit);
}

function buildIndependentReviewItems(source, events, frames = []) {
  return events.map((event, index) => ({
    id: `${source.id}-${String(index + 1).padStart(3, "0")}-${Math.round(event.eventTime * 1000)}`,
    videoId: source.id,
    displayName: source.title,
    eventTime: event.eventTime,
    sourceVideo: source.video,
    clipPath: `clips/${source.id}-${String(index + 1).padStart(3, "0")}.mp4`,
    eventScore: event.verifier?.score ?? null,
    eventFeatures: cleanEventFeatures(event),
    visualScore: event.visualVerifier?.score ?? null,
    visualDecision: event.visualVerifier?.decision ?? "unavailable",
    occludedAtRim: event.occludedAtRim === true,
    evidence: event.evidence ?? "",
    hoopRegion: source.hoopRegion,
    trackEvidence: collectTrackEvidence(event, frames),
  }));
}

function pixelEvidenceBox(point, width, height, padding = 6) {
  const rawWidth = Math.max(18, point.width * width + padding * 2);
  const rawHeight = Math.max(18, point.height * height + padding * 2);
  const centerX = (point.x + point.width / 2) * width;
  const centerY = (point.y + point.height / 2) * height;
  return {
    x: Math.max(0, Math.round(centerX - rawWidth / 2)),
    y: Math.max(0, Math.round(centerY - rawHeight / 2)),
    width: Math.min(width, Math.round(rawWidth)),
    height: Math.min(height, Math.round(rawHeight)),
  };
}

function buildEvidenceFilters(item, source) {
  const start = Math.max(0, item.eventTime - 1.5);
  const hoop = {
    x: Math.round(source.hoopRegion.x * source.width),
    y: Math.round(source.hoopRegion.y * source.height),
    width: Math.round(source.hoopRegion.width * source.width),
    height: Math.round(source.hoopRegion.height * source.height),
  };
  const filters = [`drawbox=x=${hoop.x}:y=${hoop.y}:w=${hoop.width}:h=${hoop.height}:color=red@0.95:t=5`];
  for (const point of item.trackEvidence ?? []) {
    const box = pixelEvidenceBox(point, source.width, source.height);
    const relativeTime = Math.max(0, point.time - start);
    const activeStart = Math.max(0, relativeTime - 0.08).toFixed(3);
    const activeEnd = Math.min(3, relativeTime + 0.08).toFixed(3);
    const centerX = Math.round((point.x + point.width / 2) * source.width);
    const centerY = Math.round((point.y + point.height / 2) * source.height);
    filters.push(`drawbox=x=${centerX - 3}:y=${centerY - 3}:w=6:h=6:color=cyan@0.8:t=fill`);
    filters.push(`drawbox=x=${box.x}:y=${box.y}:w=${box.width}:h=${box.height}:color=yellow@0.95:t=4:enable=between(t\\,${activeStart}\\,${activeEnd})`);
  }
  const crossing = [...(item.trackEvidence ?? [])].sort((a, b) => Math.abs(a.time - item.eventTime) - Math.abs(b.time - item.eventTime))[0];
  if (crossing) {
    const box = pixelEvidenceBox(crossing, source.width, source.height, 10);
    const crossingTime = Math.max(0, Math.min(3, item.eventTime - start));
    filters.push(`drawbox=x=${box.x}:y=${box.y}:w=${box.width}:h=${box.height}:color=lime@0.95:t=5:enable=between(t\\,${Math.max(0, crossingTime - 0.16).toFixed(3)}\\,${Math.min(3, crossingTime + 0.16).toFixed(3)})`);
  }
  filters.push("scale=640:-2");
  return filters.join(",");
}

function createEvidenceClip(item, outputPath, source) {
  return new Promise((resolve, reject) => {
    const start = Math.max(0, item.eventTime - 1.5);
    const process = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-ss", String(start), "-i", path.join(ROOT, item.sourceVideo),
      "-t", "3", "-an", "-vf", buildEvidenceFilters(item, source), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "25", "-movflags", "+faststart", "-y", outputPath,
    ], { windowsHide: true });
    let stderr = "";
    process.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    process.on("error", reject);
    process.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `证据片段生成失败：${code}`)));
  });
}

async function main() {
  const source = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "independent-temporal-review.json"), "utf8"));
  const previewMode = process.argv.includes("--preview");
  const videoPath = path.join(ROOT, source.video);
  if (!fs.existsSync(videoPath)) throw new Error(`缺少本地独立复核视频：${source.video}`);
  const scanOptions = previewMode ? { startTime: 0, duration: source.previewDuration } : {};
  console.log(previewMode
    ? `开始生成中央篮筐标记预览：扫描前 ${Math.round(source.previewDuration / 60)} 分钟`
    : `开始扫描 ${source.title}：${Math.round(source.duration / 60)} 分钟，只作为独立评估来源`);
  const scan = await scanVideo(source, source.sampleFps, scanOptions);
  const feedbackPath = path.join(ROOT, "tests", "fixtures", "independent-preview-feedback.json");
  const feedback = previewMode && fs.existsSync(feedbackPath) ? JSON.parse(fs.readFileSync(feedbackPath, "utf8")) : null;
  const feedbackEvaluation = feedback ? evaluatePreviewFeedback(scan.events, feedback) : null;
  const selectedEvents = previewMode
    ? (feedback ? selectFeedbackPreviewEvents(scan.events, feedback, source.previewCandidateLimit) : evenlySpacedEvents(scan.events, source.previewCandidateLimit))
    : scan.events;
  console.log(`规则层生成 ${scan.events.length} 个候选，本次制作 ${selectedEvents.length} 个标记片段，正在计算视觉影子分`);
  const events = await scoreGoalCandidates({
    ffmpegPath, videoPath, width: source.width, height: source.height, duration: source.duration, hoopRegion: source.hoopRegion,
    onProgress: ({ completed, total }) => process.stdout.write(`\r视觉影子评分 ${completed}/${total}`),
  }, selectedEvents);
  process.stdout.write("\n");
  const outputDirectory = reviewOutputDirectory(process.argv.slice(2), previewMode);
  const clipsDirectory = path.join(outputDirectory, "clips");
  fs.mkdirSync(clipsDirectory, { recursive: true });
  const items = buildIndependentReviewItems(source, events, scan.frames);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const outputPath = path.join(outputDirectory, item.clipPath);
    await createEvidenceClip(item, outputPath, source);
    process.stdout.write(`\r生成独立复核证据 ${index + 1}/${items.length}`);
  }
  process.stdout.write("\n");
  const sourceFingerprint = crypto.createHash("sha256").update(`${source.video}:${fs.statSync(videoPath).size}:${source.duration}:${JSON.stringify(source.hoopRegion)}`).digest("hex");
  const reportKey = `${source.id}:${sourceFingerprint.slice(0, 16)}`;
  const manifest = {
    schemaVersion: 1,
    kind: previewMode ? "independent_overlay_preview" : "independent_temporal",
    title: previewMode ? `${source.title} · 标记预览` : source.title,
    valid: true,
    generatedAt: new Date().toISOString(),
    reportKey,
    sourceGroup: source.sourceGroup,
    sourceVideo: source.video,
    sourceFingerprint,
    split: source.split,
    hoopRegion: source.hoopRegion,
    regionSource: source.regionSource,
    candidateCount: items.length,
    scannedRange: previewMode ? { start: 0, end: source.previewDuration } : { start: 0, end: source.duration },
    scanCandidateTimes: previewMode ? scan.events.map((event) => event.eventTime) : undefined,
    feedbackEvaluation,
    evidenceOverlay: { red: "目标篮筐", yellow: "当前篮球运动候选", cyan: "候选轨迹点", lime: "算法判定穿框时刻" },
    note: previewMode
      ? "本清单只用于确认目标篮筐和算法篮球轨迹是否正确，不作为复核标签或模型指标。"
      : "本队列只用于独立评估。复核完成前不得加入训练集，也不能计算完整视频召回率。",
    items,
  };
  fs.writeFileSync(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(previewMode
    ? `中央篮筐标记预览已生成：${items.length} 条，请先确认红框与篮球轨迹`
    : `独立复核队列已生成：${items.length} 条，打开客户端后从“独立复核”进入`);
  if (feedbackEvaluation) console.log(`人工纠偏点对照：通过 ${feedbackEvaluation.passed}/${feedbackEvaluation.total}，真进球召回 ${(feedbackEvaluation.goalRecall * 100).toFixed(1)}%，未进球排除 ${(feedbackEvaluation.missedShotRejection * 100).toFixed(1)}%`);
}

if (require.main === module) main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });

module.exports = { reviewOutputDirectory, collectTrackEvidence, evenlySpacedEvents, evaluatePreviewFeedback, selectFeedbackPreviewEvents, buildIndependentReviewItems, buildEvidenceFilters };
