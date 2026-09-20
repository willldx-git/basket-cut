#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { scanCrop } = require("../electron/vision/full-video-scan.cjs");
const { motionDetections, linkBallTracks, detectGoalEvents, MVP_CANDIDATE_TRACKING_OPTIONS }
  = require("../electron/vision/yolox.cjs");
const { buildBallReference, compareCandidateToReference, paretoReferenceCandidates, INPUT_SIZE }
  = require("../electron/vision/ball-reference.cjs");
const { createHoopGeometry, evaluateHoopTrack }
  = require("../electron/vision/hoop-line-events.cjs");

const FRAME_SIZE = INPUT_SIZE * INPUT_SIZE * 3;
const SAMPLE_FPS = 8;
const EVENT_GEOMETRY = Object.freeze({ aboveWidths: 4, belowWidths: 4, sideWidths: .5 });
const EVENT_OPTIONS = Object.freeze({ toleranceWidths: .12, maxGapSeconds: .3,
  maxEventSeconds: 1.5, minBelowObservations: 2, dedupeSeconds: 1 });
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const safeId = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value);

function parseArguments(argv) {
  const manifestIndex = argv.indexOf("--manifest");
  if (manifestIndex < 0 || !argv[manifestIndex + 1]) throw new Error("用法：--manifest /绝对路径/input.json [--validate-only]");
  const manifestPath = argv[manifestIndex + 1];
  if (!path.isAbsolute(manifestPath)) throw new Error("manifest 必须使用绝对路径");
  const outputIndex = argv.indexOf("--output");
  const outputPath = outputIndex >= 0 ? argv[outputIndex + 1] : null;
  if (outputIndex >= 0 && (!outputPath || !path.isAbsolute(outputPath))) throw new Error("output 必须使用绝对路径");
  const fpsIndex = argv.indexOf("--sample-fps");
  const sampleFps = fpsIndex >= 0 ? Number(argv[fpsIndex + 1]) : SAMPLE_FPS;
  if (!finite(sampleFps) || sampleFps < 1 || sampleFps > 60) throw new Error("sample-fps 必须在 1 到 60 之间");
  const labelIndex = argv.indexOf("--label");
  const onlyLabel = labelIndex >= 0 ? argv[labelIndex + 1] : null;
  if (onlyLabel && !["goal", "non_goal"].includes(onlyLabel)) throw new Error("label 仅支持 goal 或 non_goal");
  return { manifestPath, outputPath, sampleFps, onlyLabel,
    validateOnly: argv.includes("--validate-only") };
}

function region(value, name) {
  if (!value || ![value.x, value.y, value.width, value.height].every(finite)
    || value.x < 0 || value.y < 0 || value.width <= 0 || value.height <= 0
    || value.x + value.width > 1 || value.y + value.height > 1) throw new Error(`${name} 无效`);
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}

function point(value, name) {
  if (!value || !finite(value.x) || !finite(value.y) || value.x < 0 || value.x > 1
    || value.y < 0 || value.y > 1) throw new Error(`${name} 无效`);
  return { x: value.x, y: value.y };
}

function validateManifest(input) {
  if (!input || input.schemaVersion !== 1 || !safeId(input.datasetId)
    || !input.video || typeof input.video.path !== "string" || !path.isAbsolute(input.video.path)
    || !fs.existsSync(input.video.path) || !finite(input.video.width) || input.video.width <= 0
    || !finite(input.video.height) || input.video.height <= 0 || !finite(input.video.duration)
    || input.video.duration <= 0 || !/^[0-9a-f]{64}$/i.test(input.video.sha256 || "")) throw new Error("manifest 视频身份无效");
  const hoopRegion = region(input.hoopRegion, "hoopRegion");
  const hoopLine = { left: point(input.hoopLine?.left, "hoopLine.left"),
    right: point(input.hoopLine?.right, "hoopLine.right") };
  if (hoopLine.right.x <= hoopLine.left.x) throw new Error("hoopLine 无效");
  const ballMark = { ...region(input.ballMark, "ballMark"), time: input.ballMark?.time };
  if (!finite(ballMark.time) || ballMark.time < 0 || ballMark.time > input.video.duration) throw new Error("ballMark 时间无效");
  if (!Array.isArray(input.windows) || !input.windows.length) throw new Error("windows 不能为空");
  const seen = new Set();
  const windows = input.windows.map((item) => {
    if (!safeId(item?.id) || seen.has(item.id) || !finite(item.start) || !finite(item.duration)
      || item.start < 0 || item.duration <= 0 || item.start + item.duration > input.video.duration) throw new Error("window 无效");
    seen.add(item.id);
    const label = item.label === "goal" ? "goal" : item.label === "non_goal" ? "non_goal" : "unlabeled";
    return { id: item.id, start: item.start, duration: item.duration, label };
  });
  return { schemaVersion: 1, datasetId: input.datasetId, video: { ...input.video }, hoopRegion, hoopLine, ballMark, windows };
}

function ffmpegRaw(videoPath, start, duration, crop, fps) {
  const filter = `${fps ? `fps=${fps},` : ""}crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=${INPUT_SIZE}:${INPUT_SIZE}:force_original_aspect_ratio=decrease,pad=${INPUT_SIZE}:${INPUT_SIZE}:0:0:color=0x727272`;
  const args = ["-hide_banner", "-loglevel", "error", "-ss", String(start), "-i", videoPath];
  if (duration) args.push("-t", String(duration)); else args.push("-frames:v", "1");
  args.push("-an", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1");
  const result = spawnSync(ffmpegPath, args, { encoding: null, maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`FFmpeg 失败：${String(result.stderr || "").trim() || result.status}`);
  if (!result.stdout.length || result.stdout.length % FRAME_SIZE !== 0) throw new Error("FFmpeg 帧数据不完整");
  return result.stdout;
}

function cleanCandidate(candidate) {
  return { x: candidate.x, y: candidate.y, width: candidate.width, height: candidate.height,
    classKey: candidate.classKey, source: candidate.source, confidence: candidate.confidence };
}

function compareReferenceCandidates({ candidates, frame, crop, video, reference }) {
  const compared = [];
  const rejected = [];
  for (const rawCandidate of candidates) {
    const candidate = cleanCandidate(rawCandidate);
    try {
      compared.push({ candidate, evidence: compareCandidateToReference({ frame, crop,
        sourceWidth: video.width, sourceHeight: video.height, candidate, reference }) });
    } catch (error) {
      if (!String(error?.message || "").startsWith("REFERENCE_")) throw error;
      rejected.push({ candidate, reason: error.message });
    }
  }
  return { compared, rejected };
}

function evaluateCandidateFrames(inputFrames, video, hoopLine, hoopRegion = null) {
  const frames = inputFrames.map((frame) => ({ time: frame.time,
    detections: frame.detections.map((candidate) => ({ ...candidate })) }));
  const tracking = linkBallTracks(frames, MVP_CANDIDATE_TRACKING_OPTIONS);
  const geometry = createHoopGeometry({ left: hoopLine.left, right: hoopLine.right,
    sourceWidth: video.width, sourceHeight: video.height, ...EVENT_GEOMETRY });
  const byTrack = new Map();
  for (const frame of frames) {
    for (const detection of frame.detections) {
      const trackId = `track-${detection.trackId}`;
      if (!byTrack.has(trackId)) byTrack.set(trackId, []);
      byTrack.get(trackId).push({ time: frame.time, observed: true, trackId,
        x: detection.x + detection.width / 2, y: detection.y + detection.height / 2 });
    }
  }
  const reports = [...byTrack.values()].map((observations) => evaluateHoopTrack({
    geometry, observations, options: EVENT_OPTIONS,
  }));
  const events = reports.flatMap((report) => report.events).sort((a, b) => a.time - b.time);
  const rejectionCounts = {};
  for (const rejection of reports.flatMap((report) => report.rejections)) {
    rejectionCounts[rejection.reason] = (rejectionCounts[rejection.reason] || 0) + 1;
  }
  const legacyEvents = hoopRegion ? detectGoalEvents(frames, hoopRegion, video.duration)
    .map((event) => ({ eventTime: event.eventTime, trackId: event.trackId,
      confidence: event.confidence, occludedAtRim: Boolean(event.occludedAtRim) })) : [];
  return { tracking, observedTrackCount: byTrack.size, geometricEvents: events, legacyEvents,
    rejectionCounts };
}

function runComparison(manifest, { sampleFps = SAMPLE_FPS, onlyLabel = null } = {}) {
  const { video, hoopRegion, ballMark } = manifest;
  const crop = scanCrop(video.width, video.height, hoopRegion);
  const referenceBytes = ffmpegRaw(video.path, ballMark.time, null, crop, null);
  const reference = buildBallReference({ frame: referenceBytes.subarray(0, FRAME_SIZE), crop,
    sourceWidth: video.width, sourceHeight: video.height, ballMark });
  const fps = sampleFps;
  const windows = manifest.windows.filter((window) => !onlyLabel || window.label === onlyLabel).map((window) => {
    const bytes = ffmpegRaw(video.path, window.start, window.duration, crop, fps);
    let previous = null;
    const frames = [];
    const baselineTrackingFrames = [];
    const referenceTrackingFrames = [];
    for (let offset = 0, index = 0; offset < bytes.length; offset += FRAME_SIZE, index += 1) {
      const current = bytes.subarray(offset, offset + FRAME_SIZE);
      const rawCandidates = motionDetections(previous, current, crop, hoopRegion, video.width, video.height);
      const { compared: candidates, rejected } = compareReferenceCandidates({ candidates: rawCandidates,
        frame: current, crop, video, reference });
      const baselineRecords = [...candidates, ...rejected.map((item) => ({ ...item, evidence: null }))];
      const selection = paretoReferenceCandidates(candidates);
      const time = Number((window.start + index / fps).toFixed(3));
      baselineTrackingFrames.push({ time, detections: baselineRecords.map((item) => item.candidate) });
      referenceTrackingFrames.push({ time, detections: selection.selected.map((item) => item.candidate) });
      if (baselineRecords.length) frames.push({ time,
        baselineCandidates: baselineRecords,
        retainedIndexes: selection.selected.map((item) => baselineRecords.indexOf(item)),
        referenceRejectedIndexes: rejected.map((_, rejectedIndex) => candidates.length + rejectedIndex),
        dominated: selection.dominated.map(({ itemIndex, dominatorIndex }) => ({ itemIndex, dominatorIndex })) });
      previous = Buffer.from(current);
    }
    const baseline = evaluateCandidateFrames(baselineTrackingFrames, video, manifest.hoopLine, hoopRegion);
    const withReference = evaluateCandidateFrames(referenceTrackingFrames, video, manifest.hoopLine, hoopRegion);
    return { id: window.id, label: window.label, decodedFrames: bytes.length / FRAME_SIZE,
      evidenceFrames: frames.length, baselineCandidates: frames.reduce((sum, frame) => sum + frame.baselineCandidates.length, 0),
      retainedCandidates: frames.reduce((sum, frame) => sum + frame.retainedIndexes.length, 0),
      eventComparison: { baseline, withReference }, frames };
  });
  return { schemaVersion: 1, datasetId: manifest.datasetId, reference: {
    profileVersion: reference.profileVersion, markTime: reference.markTime, sourceBoxSize: reference.sourceBoxSize,
    descriptor: reference.descriptor,
  }, experiment: { fps, crop: { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
    selection: "pareto-reference-v1", trackingOptions: MVP_CANDIDATE_TRACKING_OPTIONS,
    hoopLine: manifest.hoopLine, eventGeometry: EVENT_GEOMETRY, eventOptions: EVENT_OPTIONS,
    note: "geometric/motion candidates only; no goal or ball probability" }, windows };
}

function main(argv = process.argv.slice(2)) {
  const args = parseArguments(argv);
  const manifest = validateManifest(JSON.parse(fs.readFileSync(args.manifestPath, "utf8")));
  if (args.validateOnly) {
    process.stdout.write(`${JSON.stringify({ valid: true, datasetId: manifest.datasetId, windowCount: manifest.windows.length })}\n`);
    return;
  }
  const serialized = `${JSON.stringify(runComparison(manifest,
    { sampleFps: args.sampleFps, onlyLabel: args.onlyLabel }), null, 2)}\n`;
  if (args.outputPath) {
    fs.mkdirSync(path.dirname(args.outputPath), { recursive: true });
    fs.writeFileSync(args.outputPath, serialized, { encoding: "utf8", flag: "wx" });
    process.stdout.write(`${JSON.stringify({ written: true, datasetId: manifest.datasetId })}\n`);
  } else process.stdout.write(serialized);
}

if (require.main === module) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
}

module.exports = { FRAME_SIZE, ffmpegRaw, parseArguments, validateManifest, compareReferenceCandidates,
  evaluateCandidateFrames, runComparison };
