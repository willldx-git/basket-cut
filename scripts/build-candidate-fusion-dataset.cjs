const fs = require("node:fs");
const path = require("node:path");
const { cleanEventFeatures, reconstructEventFeatures } = require("../electron/vision/candidate-features.cjs");
const { scoreGoalEvent } = require("../electron/vision/event-verifier.cjs");

const ROOT = path.resolve(__dirname, "..");
const TRAIN_VIDEO_IDS = new Set(["1", "2"]);
const VALIDATION_VIDEO_ID = "3";

function timeKey(value) {
  return Number(value).toFixed(3);
}

function sampleIndex(temporalManifest) {
  const index = new Map();
  for (const sample of temporalManifest.samples) index.set(`${sample.videoId}:${sample.label}:${timeKey(sample.eventTime)}`, sample);
  return index;
}

function realRegressionRows(report, temporalManifest) {
  const samples = sampleIndex(temporalManifest);
  const rows = [];
  const exclusions = [];
  for (const video of report.videos.filter((item) => TRAIN_VIDEO_IDS.has(String(item.id)) || String(item.id) === VALIDATION_VIDEO_ID)) {
    const videoId = String(video.id);
    const split = TRAIN_VIDEO_IDS.has(videoId) ? "train" : "validation";
    for (const match of video.matches || []) {
      const sample = samples.get(`${videoId}:1:${timeKey(match.expected)}`);
      if (!sample) throw new Error(`找不到候选进球时序样本：${videoId}/${match.expected}`);
      rows.push({
        id: `candidate-${videoId}-goal-${timeKey(match.detected)}`,
        videoId,
        split,
        label: 1,
        eventTime: match.detected,
        truthTime: match.expected,
        sequencePath: sample.sequencePath,
        eventFeatures: cleanEventFeatures(match.event),
        eventFeatureSource: "exact_detection_event",
        reviewReason: null,
      });
    }
    const negativeSamples = temporalManifest.samples.filter((sample) => sample.videoId === videoId && sample.label === 0);
    const unusedEvents = new Set((video.falsePositiveEvents || []).map((_, index) => index));
    for (const sample of negativeSamples) {
      const nearest = [...unusedEvents]
        .map((index) => ({ index, event: video.falsePositiveEvents[index], delta: Math.abs(video.falsePositiveEvents[index].eventTime - sample.eventTime) }))
        .sort((left, right) => left.delta - right.delta)[0];
      if (!nearest || nearest.delta > 2) {
        exclusions.push({ videoId, label: 0, eventTime: sample.eventTime, reason: "no_event_features_within_2s" });
        continue;
      }
      unusedEvents.delete(nearest.index);
      const event = nearest.event;
      rows.push({
        id: `candidate-${videoId}-false-${timeKey(sample.eventTime)}`,
        videoId,
        split,
        label: 0,
        eventTime: event.eventTime,
        truthTime: sample.eventTime,
        mappingDelta: Number(nearest.delta.toFixed(3)),
        sequencePath: sample.sequencePath,
        eventFeatures: cleanEventFeatures(event),
        eventFeatureSource: "exact_detection_event",
        reviewReason: sample.reviewReason || null,
      });
    }
  }
  return { rows, exclusions };
}

function independentRows(manifest, reviews, temporalManifest) {
  if (!manifest.valid || manifest.kind !== "independent_temporal") throw new Error("独立候选清单无效");
  const reportKey = manifest.reportKey || manifest.generatedAt;
  const reviewMap = new Map(reviews.filter((review) => !review.reportKey || review.reportKey === reportKey).map((review) => [review.itemId, review]));
  const samples = new Map(temporalManifest.samples.filter((sample) => sample.labelSource === "independent_human_review").map((sample) => [timeKey(sample.eventTime), sample]));
  return manifest.items.map((item) => {
    const review = reviewMap.get(item.id);
    const sample = samples.get(timeKey(item.eventTime));
    if (!review || !sample) throw new Error(`独立候选缺少复核或时序样本：${item.id}`);
    const exact = item.eventFeatures ? cleanEventFeatures(item.eventFeatures) : null;
    const reconstructed = exact || reconstructEventFeatures(item.trackEvidence, item.hoopRegion || manifest.hoopRegion, { occludedAtRim: item.occludedAtRim === true });
    if (!reconstructed) throw new Error(`独立候选轨迹无法重建事件特征：${item.id}`);
    const reconstructedScore = scoreGoalEvent(reconstructed).score;
    return {
      id: `candidate-${item.id}`,
      videoId: manifest.sourceGroup || manifest.sourceFingerprint,
      split: "train",
      label: review.status === "confirmed_goal" ? 1 : 0,
      eventTime: item.eventTime,
      sequencePath: sample.sequencePath,
      eventFeatures: reconstructed,
      eventFeatureSource: exact ? "exact_detection_event" : "reconstructed_track_evidence",
      reviewReason: review.reason || null,
      reconstructionScoreDelta: Number.isFinite(item.eventScore) ? Number(Math.abs(reconstructedScore - item.eventScore).toFixed(6)) : null,
    };
  });
}

function summarize(rows) {
  const splits = {};
  for (const row of rows) {
    const target = splits[row.split] ||= { total: 0, positive: 0, negative: 0, videos: new Set(), exact: 0, reconstructed: 0 };
    target.total += 1;
    row.label ? target.positive += 1 : target.negative += 1;
    target.videos.add(row.videoId);
    row.eventFeatureSource === "exact_detection_event" ? target.exact += 1 : target.reconstructed += 1;
  }
  for (const target of Object.values(splits)) target.videos = [...target.videos].sort();
  const deltas = rows.map((row) => row.reconstructionScoreDelta).filter(Number.isFinite);
  return {
    total: rows.length,
    splits,
    reconstruction: {
      compared: deltas.length,
      meanScoreDelta: deltas.length ? Number((deltas.reduce((sum, value) => sum + value, 0) / deltas.length).toFixed(6)) : null,
      maximumScoreDelta: deltas.length ? Math.max(...deltas) : null,
      within005: deltas.filter((value) => value <= 0.05).length,
    },
  };
}

function validate(rows) {
  const ids = new Set();
  const videoSplits = new Map();
  for (const row of rows) {
    if (ids.has(row.id)) throw new Error(`候选融合样本ID重复：${row.id}`);
    ids.add(row.id);
    if (row.eventFeatures && Object.values(row.eventFeatures).some((value) => !Number.isFinite(value))) throw new Error(`候选事件特征无效：${row.id}`);
    const existing = videoSplits.get(row.videoId);
    if (existing && existing !== row.split) throw new Error(`候选来源跨集合：${row.videoId}`);
    videoSplits.set(row.videoId, row.split);
  }
  const trainGroups = [...videoSplits].filter(([, split]) => split === "train").map(([videoId]) => videoId).sort();
  if (JSON.stringify(trainGroups) !== JSON.stringify(["1", "2", "2026-08-25-143930-full-session"])) throw new Error(`训练候选来源不符合冻结约束：${trainGroups.join(",")}`);
  if (videoSplits.get("3") !== "validation") throw new Error("3号候选必须保持验证身份");
  return { trainGroups, validationGroups: ["3"], leakageCheck: "passed" };
}

function main() {
  const temporalManifest = require(path.join(ROOT, "artifacts", "temporal-dataset", "manifest.json"));
  const report = require(path.join(ROOT, "artifacts", "real-regression", "latest.json"));
  const independentManifest = require(path.join(ROOT, "artifacts", "independent-review", "manifest.json"));
  const independentReviews = require(path.join(ROOT, "artifacts", "independent-review", "reviews.json"));
  const real = realRegressionRows(report, temporalManifest);
  const rows = [...real.rows, ...independentRows(independentManifest, independentReviews, temporalManifest)]
    .sort((left, right) => left.split.localeCompare(right.split) || left.videoId.localeCompare(right.videoId, undefined, { numeric: true }) || left.eventTime - right.eventTime);
  const isolation = validate(rows);
  const outputDirectory = path.join(ROOT, "artifacts", "candidate-fusion-dataset");
  fs.mkdirSync(outputDirectory, { recursive: true });
  const output = { schemaVersion: 1, generatedAt: new Date().toISOString(), featurePolicy: "visual-motion-grid-v1-plus-event-geometry-v1", isolation, summary: { ...summarize(rows), excludedUnmapped: real.exclusions.length }, exclusions: real.exclusions, rows };
  fs.writeFileSync(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(output.summary, null, 2));
}

if (require.main === module) main();

module.exports = { timeKey, sampleIndex, realRegressionRows, independentRows, summarize, validate };
