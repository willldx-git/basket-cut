const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");

const ROOT = path.resolve(__dirname, "..");
const DATASET_CONFIG = Object.freeze({
  schemaVersion: 1,
  fps: 8,
  frameCount: 24,
  frameWidth: 224,
  frameHeight: 224,
  secondsBeforeEvent: 1.5,
  secondsAfterEvent: 1.5,
  cropWidthRatio: 0.22,
  cropHeightRatio: 0.34,
});

const VIDEO_SPLITS = Object.freeze({
  "1": "train",
  "2": "train",
  "3": "validation",
  "4": "test",
  "5": "test",
  "6": "test",
});

function parseTimestamp(value) {
  const text = String(value).trim();
  if (!text) return null;
  const colon = text.match(/^(\d+):(\d{2})$/);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  const compact = text.match(/^(\d{2})(\d{2})$/);
  if (compact) return Number(compact[1]) * 60 + Number(compact[2]);
  throw new Error(`无法解析进球时间：${value}`);
}

function readGroundTruth(filePath) {
  return fs.readFileSync(filePath, "utf8").split(/\r?\n/).map(parseTimestamp).filter((value) => value !== null);
}

function reviewEventTime(itemId) {
  const match = String(itemId).match(/^(\d+)-\d+-(\d+)$/);
  if (!match) throw new Error(`误报复核 ID 格式无效：${itemId}`);
  return { videoId: match[1], eventTime: Number(match[2]) / 1000 };
}

function temporalCrop(video, config = DATASET_CONFIG) {
  const width = Math.max(2, Math.round(video.width * config.cropWidthRatio));
  const height = Math.max(2, Math.round(video.height * config.cropHeightRatio));
  const centerX = (video.hoopRegion.x + video.hoopRegion.width / 2) * video.width;
  const centerY = (video.hoopRegion.y + video.hoopRegion.height / 2) * video.height;
  return {
    x: Math.max(0, Math.min(video.width - width, Math.round(centerX - width / 2))),
    y: Math.max(0, Math.min(video.height - height, Math.round(centerY - height / 2))),
    width,
    height,
  };
}

function probeVideoMetadata(videoPath) {
  const result = spawnSync(ffmpegPath, ["-hide_banner", "-i", videoPath], { encoding: "utf8" });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const durationMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const resolutionMatch = output.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  if (!durationMatch || !resolutionMatch) throw new Error(`无法读取独立复核源视频信息：${videoPath}`);
  return {
    duration: Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]),
    width: Number(resolutionMatch[1]),
    height: Number(resolutionMatch[2]),
  };
}

function buildIndependentReviewSamples(manifest, reviews, metadata) {
  if (!manifest || manifest.valid === false || manifest.kind !== "independent_temporal" || !Array.isArray(manifest.items)) throw new Error("独立复核清单无效");
  if (!Array.isArray(reviews)) throw new Error("独立复核标签格式无效");
  if (!metadata || !Number.isFinite(metadata.width) || !Number.isFinite(metadata.height) || !Number.isFinite(metadata.duration)) throw new Error("独立复核源视频信息无效");
  const reportKey = manifest.reportKey || manifest.generatedAt;
  const sourceGroup = manifest.sourceGroup || manifest.sourceFingerprint;
  if (!reportKey || !sourceGroup || typeof manifest.sourceVideo !== "string" || !manifest.sourceVideo || !manifest.hoopRegion) throw new Error("独立复核清单缺少来源信息");
  const scopedReviews = reviews.filter((review) => !review.reportKey || review.reportKey === reportKey);
  const reviewMap = new Map(scopedReviews.map((review) => [review.itemId, review]));
  const itemIds = new Set(manifest.items.map((item) => item.id));
  const missing = manifest.items.filter((item) => !reviewMap.has(item.id));
  const orphan = scopedReviews.filter((review) => !itemIds.has(review.itemId));
  if (missing.length || orphan.length) throw new Error(`独立复核标签不完整：缺少 ${missing.length} 条，孤立 ${orphan.length} 条`);
  const video = { ...metadata, hoopRegion: manifest.hoopRegion };
  return manifest.items.map((item, index) => {
    const review = reviewMap.get(item.id);
    if (!review || !["confirmed_goal", "false_positive"].includes(review.status)) throw new Error(`独立复核结论无效：${item.id}`);
    return {
      id: `review-${String(index + 1).padStart(3, "0")}-${item.id}`,
      videoId: sourceGroup,
      split: "train",
      label: review.status === "confirmed_goal" ? 1 : 0,
      className: review.status === "confirmed_goal" ? "goal" : "non_goal",
      eventTime: item.eventTime,
      videoDuration: metadata.duration,
      labelSource: "independent_human_review",
      reviewReason: review.reason,
      ballCorrection: review.ballCorrection,
      sourceVideo: manifest.sourceVideo,
      crop: temporalCrop(video),
    };
  });
}

function buildSamples(regressionManifest, reviewLabels, rootDirectory = ROOT) {
  const videos = new Map(regressionManifest.videos.map((video) => [String(video.id), video]));
  const samples = [];
  for (const [videoId, split] of Object.entries(VIDEO_SPLITS)) {
    const video = videos.get(videoId);
    if (!video) throw new Error(`缺少 ${videoId}.mp4 的回归配置`);
    if (video.split === "validation" && split !== "test") throw new Error(`${videoId}.mp4 的独立验证身份不能用于训练或验证`);
    const times = readGroundTruth(path.join(rootDirectory, video.annotations));
    times.forEach((eventTime, index) => samples.push({
      id: `v${videoId}-goal-${String(index + 1).padStart(3, "0")}`,
      videoId,
      split,
      label: 1,
      className: "goal",
      eventTime,
      videoDuration: video.duration,
      labelSource: "ground_truth",
      sourceVideo: video.video,
      crop: temporalCrop(video),
    }));
  }
  for (const item of reviewLabels.items) {
    if (item.status !== "false_positive") continue;
    const parsed = reviewEventTime(item.itemId);
    const video = videos.get(parsed.videoId);
    if (!video) throw new Error(`误报复核引用了未知视频：${parsed.videoId}`);
    const split = VIDEO_SPLITS[parsed.videoId];
    if (!split || split === "test") throw new Error(`误报样本不能写入未配置的分组：${parsed.videoId}`);
    samples.push({
      id: `v${parsed.videoId}-false-${String(item.itemId.split("-")[1]).padStart(3, "0")}`,
      videoId: parsed.videoId,
      split,
      label: 0,
      className: "non_goal",
      eventTime: parsed.eventTime,
      videoDuration: video.duration,
      labelSource: "human_review",
      reviewReason: item.reason,
      sourceVideo: video.video,
      crop: temporalCrop(video),
    });
  }
  return samples.sort((left, right) => left.videoId.localeCompare(right.videoId, undefined, { numeric: true }) || left.eventTime - right.eventTime || right.label - left.label);
}

function validateDataset(samples, config = DATASET_CONFIG) {
  const errors = [];
  const ids = new Set();
  const videoSplits = new Map();
  for (const sample of samples) {
    if (ids.has(sample.id)) errors.push(`样本 ID 重复：${sample.id}`);
    ids.add(sample.id);
    const knownSplit = videoSplits.get(sample.videoId);
    if (knownSplit && knownSplit !== sample.split) errors.push(`视频 ${sample.videoId} 同时出现在 ${knownSplit} 和 ${sample.split}`);
    videoSplits.set(sample.videoId, sample.split);
    if (![0, 1].includes(sample.label)) errors.push(`样本 ${sample.id} 标签无效`);
    if (!Number.isFinite(sample.eventTime) || sample.eventTime < 0) errors.push(`样本 ${sample.id} 时间无效`);
    if (!Number.isFinite(sample.videoDuration) || sample.eventTime > sample.videoDuration) errors.push(`样本 ${sample.id} 超出视频时长`);
    if (sample.crop.width <= 0 || sample.crop.height <= 0 || sample.crop.x < 0 || sample.crop.y < 0) errors.push(`样本 ${sample.id} 裁剪区域无效`);
  }
  const summary = summarize(samples);
  if (summary.primaryPositive !== 66) errors.push(`1～3 号进球真值应为 66，实际为 ${summary.primaryPositive}`);
  if (summary.primaryNegative !== 50) errors.push(`1～3 号人工确认误报应为 50，实际为 ${summary.primaryNegative}`);
  if ((summary.reviewedIndependentPositive > 0 || summary.reviewedIndependentNegative > 0) && (summary.reviewedIndependentPositive === 0 || summary.reviewedIndependentNegative === 0)) errors.push("新增独立复核训练来源必须同时包含进球和误报");
  if (summary.splits.train.positive === 0 || summary.splits.train.negative === 0) errors.push("训练集必须同时包含进球和非进球");
  if (summary.splits.validation.positive === 0 || summary.splits.validation.negative === 0) errors.push("验证集必须同时包含进球和非进球");
  if (errors.length) throw new Error(`时序数据集验证失败：\n- ${errors.join("\n- ")}`);
  return { videoSplits: Object.fromEntries(videoSplits), summary };
}

function summarize(samples) {
  const splits = {};
  for (const split of ["train", "validation", "test"]) splits[split] = { videos: new Set(), positive: 0, negative: 0, total: 0 };
  for (const sample of samples) {
    const target = splits[sample.split];
    target.videos.add(sample.videoId);
    target.total += 1;
    if (sample.label) target.positive += 1;
    else target.negative += 1;
  }
  for (const target of Object.values(splits)) target.videos = [...target.videos].sort();
  return {
    total: samples.length,
    positive: samples.filter((sample) => sample.label === 1).length,
    primaryPositive: samples.filter((sample) => sample.label === 1 && ["1", "2", "3"].includes(sample.videoId)).length,
    independentPositive: samples.filter((sample) => sample.label === 1 && sample.split === "test").length,
    negative: samples.filter((sample) => sample.label === 0).length,
    primaryNegative: samples.filter((sample) => sample.label === 0 && ["1", "2", "3"].includes(sample.videoId)).length,
    reviewedIndependentPositive: samples.filter((sample) => sample.label === 1 && sample.labelSource === "independent_human_review").length,
    reviewedIndependentNegative: samples.filter((sample) => sample.label === 0 && sample.labelSource === "independent_human_review").length,
    splits,
  };
}

function extractSequence(sample, video, outputDirectory, config = DATASET_CONFIG) {
  return new Promise((resolve, reject) => {
    const sampleDirectory = path.join(outputDirectory, "sequences", sample.split, sample.className, sample.id);
    fs.mkdirSync(sampleDirectory, { recursive: true });
    const requestedStart = sample.eventTime - config.secondsBeforeEvent;
    const start = Number(Math.max(0, requestedStart).toFixed(3));
    const padBeforeSeconds = Number(Math.max(0, -requestedStart).toFixed(3));
    const padAfterSeconds = Number(Math.max(0, sample.eventTime + config.secondsAfterEvent - sample.videoDuration).toFixed(3));
    const filter = [
      `fps=${config.fps}`,
      `crop=${sample.crop.width}:${sample.crop.height}:${sample.crop.x}:${sample.crop.y}`,
      `scale=${config.frameWidth}:${config.frameHeight}:flags=bicubic`,
      `tpad=start_mode=clone:start_duration=${padBeforeSeconds}:stop_mode=clone:stop_duration=${padAfterSeconds + 0.25}`,
    ].join(",");
    const child = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-ss", String(start), "-i", video,
      "-an", "-vf", filter, "-frames:v", String(config.frameCount), "-q:v", "4", "-y", path.join(sampleDirectory, "frame-%03d.jpg"),
    ], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `${sample.id} 抽帧失败：${code}`));
      const frames = fs.readdirSync(sampleDirectory).filter((name) => /^frame-\d{3}\.jpg$/.test(name)).sort();
      if (frames.length !== config.frameCount) return reject(new Error(`${sample.id} 应生成 ${config.frameCount} 帧，实际为 ${frames.length}`));
      resolve({ ...sample, sourceStartTime: start, padBeforeSeconds, padAfterSeconds, eventFrameIndex: Math.round(config.secondsBeforeEvent * config.fps), frameCount: frames.length, sequencePath: path.relative(outputDirectory, sampleDirectory) });
    });
  });
}

function markdownSummary(manifest) {
  const lines = [
    "# BasketCut 篮筐局部时序数据集报告",
    "",
    `- 生成时间：${manifest.generatedAt}`,
    `- 样本总数：${manifest.summary.total}`,
    `- 进球正样本：${manifest.summary.positive}（1～3 号真值 ${manifest.summary.primaryPositive}，62 分钟人工复核 ${manifest.summary.reviewedIndependentPositive}，4～6 号独立留出 ${manifest.summary.independentPositive}）`,
    `- 人工确认误报负样本：${manifest.summary.negative}（1～3 号 ${manifest.summary.primaryNegative}，62 分钟人工复核 ${manifest.summary.reviewedIndependentNegative}）`,
    `- 单样本：${manifest.config.frameCount} 帧，${manifest.config.fps} fps，${manifest.config.frameWidth}×${manifest.config.frameHeight}`,
    "",
    "| 分组 | 来源视频 | 进球 | 非进球 | 总计 |",
    "| --- | --- | ---: | ---: | ---: |",
    ...Object.entries(manifest.summary.splits).map(([split, item]) => `| ${split} | ${item.videos.join("、")} | ${item.positive} | ${item.negative} | ${item.total} |`),
    "",
    "> 分组以来源视频为最小单位，同一个视频不会跨训练、验证和测试集合。4～6 号测试集目前只有正样本，只能用于独立召回检查，不能单独计算可靠精确率。",
    "> 数据集画面保存在本机 artifacts 目录并被 Git 忽略，原视频和帧序列不会上传仓库。",
    "",
  ];
  return lines.join("\n");
}

async function main() {
  const regressionManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "real-video-regression.json"), "utf8"));
  const reviewLabels = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "regression-review-labels.json"), "utf8"));
  const independentDirectory = path.join(ROOT, "artifacts", "independent-review");
  const independentManifest = JSON.parse(fs.readFileSync(path.join(independentDirectory, "manifest.json"), "utf8"));
  const independentReviews = JSON.parse(fs.readFileSync(path.join(independentDirectory, "reviews.json"), "utf8"));
  const independentVideoPath = path.join(ROOT, independentManifest.sourceVideo);
  if (!fs.existsSync(independentVideoPath)) throw new Error(`缺少独立复核源视频：${independentManifest.sourceVideo}`);
  const independentSamples = buildIndependentReviewSamples(independentManifest, independentReviews, probeVideoMetadata(independentVideoPath));
  const samples = [...buildSamples(regressionManifest, reviewLabels), ...independentSamples];
  const validation = validateDataset(samples);
  const outputDirectory = path.join(ROOT, "artifacts", "temporal-dataset");
  const buildDirectory = path.join(ROOT, "artifacts", `.temporal-dataset-build-${process.pid}`);
  fs.rmSync(buildDirectory, { recursive: true, force: true });
  fs.mkdirSync(buildDirectory, { recursive: true });
  const videos = new Map(regressionManifest.videos.map((video) => [String(video.id), path.join(ROOT, video.video)]));
  videos.set(independentManifest.sourceGroup || independentManifest.sourceFingerprint, independentVideoPath);
  const extracted = [];
  try {
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index];
      const video = videos.get(sample.videoId);
      if (!video || !fs.existsSync(video)) throw new Error(`缺少本地源视频：${sample.sourceVideo}`);
      extracted.push(await extractSequence(sample, video, buildDirectory));
      process.stdout.write(`\r生成时序样本 ${index + 1}/${samples.length}`);
    }
    process.stdout.write("\n");
    const manifest = {
      schemaVersion: DATASET_CONFIG.schemaVersion,
      generatedAt: new Date().toISOString(),
      config: DATASET_CONFIG,
      splitPolicy: { strategy: "source-video-grouped", videos: validation.videoSplits, leakageCheck: "passed" },
      summary: validation.summary,
      limitations: ["62 分钟人工复核只覆盖算法已产生的候选，不包含全片漏检进球", "测试集只有进球正样本，不能单独验证精确率", "来源视频和场馆多样性仍然不足"],
      samples: extracted,
    };
    fs.writeFileSync(path.join(buildDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fs.writeFileSync(path.join(buildDirectory, "README.md"), markdownSummary(manifest), "utf8");
    const backupDirectory = `${outputDirectory}.backup-${process.pid}`;
    fs.rmSync(backupDirectory, { recursive: true, force: true });
    if (fs.existsSync(outputDirectory)) fs.renameSync(outputDirectory, backupDirectory);
    fs.renameSync(buildDirectory, outputDirectory);
    fs.rmSync(backupDirectory, { recursive: true, force: true });
    console.log(`时序数据集已写入 ${path.relative(ROOT, outputDirectory)}`);
    console.log(`训练 ${manifest.summary.splits.train.total}，验证 ${manifest.summary.splits.validation.total}，测试 ${manifest.summary.splits.test.total}`);
  } catch (error) {
    fs.rmSync(buildDirectory, { recursive: true, force: true });
    throw error;
  }
}

if (require.main === module) main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });

module.exports = { DATASET_CONFIG, VIDEO_SPLITS, parseTimestamp, reviewEventTime, temporalCrop, probeVideoMetadata, buildIndependentReviewSamples, buildSamples, validateDataset, summarize, markdownSummary };
