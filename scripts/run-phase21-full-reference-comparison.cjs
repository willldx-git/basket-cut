#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { scanCrop } = require("../electron/vision/full-video-scan.cjs");
const { motionDetections, linkBallTracks, detectGoalEvents, MVP_CANDIDATE_TRACKING_OPTIONS }
  = require("../electron/vision/yolox.cjs");
const { buildBallReference, paretoReferenceCandidates }
  = require("../electron/vision/ball-reference.cjs");
const { matchEvents } = require("../evaluation/compare.cjs");
const { FRAME_SIZE, ffmpegRaw, validateManifest, compareReferenceCandidates }
  = require("./run-phase21-reference-comparison.cjs");

const SAMPLE_FPS = 8;

function parseArguments(argv) {
  const manifestIndex = argv.indexOf("--manifest");
  const outputIndex = argv.indexOf("--output");
  const manifestPath = manifestIndex >= 0 ? argv[manifestIndex + 1] : null;
  const outputPath = outputIndex >= 0 ? argv[outputIndex + 1] : null;
  if (!manifestPath || !path.isAbsolute(manifestPath)) throw new Error("manifest 必须使用绝对路径");
  if (!outputPath || !path.isAbsolute(outputPath)) throw new Error("output 必须使用绝对路径");
  if (fs.existsSync(outputPath)) throw new Error("输出已存在，拒绝覆盖");
  return { manifestPath, outputPath };
}

function cleanEvents(events) {
  return events.map((event) => ({ eventTime: event.eventTime, trackId: event.trackId,
    confidence: event.confidence, occludedAtRim: Boolean(event.occludedAtRim) }));
}

function metricsFor(truthTimes, events) {
  const candidates = events.map((event, index) => ({ time: event.eventTime,
    candidateStableId: `event-${index + 1}` }));
  const { matched, usedCandidate } = matchEvents(truthTimes, candidates, 2);
  const matchedTruth = new Set(matched.map((item) => item.truthTime));
  return {
    truthCount: truthTimes.length, candidateCount: candidates.length,
    tp: matched.length, fp: candidates.length - usedCandidate.size, fn: truthTimes.length - matched.length,
    precision: candidates.length ? Number((matched.length / candidates.length).toFixed(6)) : null,
    recall: truthTimes.length ? Number((matched.length / truthTimes.length).toFixed(6)) : null,
    matched, missedTruthTimes: truthTimes.filter((time) => !matchedTruth.has(time)),
    falsePositiveTimes: candidates.filter((_, index) => !usedCandidate.has(index)).map((item) => item.time),
  };
}

function compareMetrics(truthTimes, baselineEvents, referenceEvents) {
  const baseline = metricsFor(truthTimes, baselineEvents);
  const withReference = metricsFor(truthTimes, referenceEvents);
  const baselineMatched = new Set(baseline.matched.map((item) => item.truthTime));
  const referenceMatched = new Set(withReference.matched.map((item) => item.truthTime));
  return { baseline, withReference,
    lostTruthTimes: [...baselineMatched].filter((time) => !referenceMatched.has(time)),
    gainedTruthTimes: [...referenceMatched].filter((time) => !baselineMatched.has(time)) };
}

async function scanFullVideo(manifest, onProgress = null) {
  const { video, hoopRegion, ballMark } = manifest;
  const crop = scanCrop(video.width, video.height, hoopRegion);
  const referenceBytes = ffmpegRaw(video.path, ballMark.time, null, crop, null);
  const reference = buildBallReference({ frame: referenceBytes.subarray(0, FRAME_SIZE), crop,
    sourceWidth: video.width, sourceHeight: video.height, ballMark });
  const filter = `fps=${SAMPLE_FPS},crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:0:0:color=0x727272`;
  const baselineFrames = [];
  const referenceFrames = [];
  const counts = { decodedFrames: 0, baselineCandidates: 0, retainedCandidates: 0,
    referenceRejected: 0 };
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", video.path,
      "-an", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"], { windowsHide: true });
    let pending = Buffer.alloc(0);
    let previous = null;
    let stderr = "";
    let processingError = null;
    child.stdout.on("data", (chunk) => {
      if (processingError) return;
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= FRAME_SIZE) {
          const current = pending.subarray(0, FRAME_SIZE);
          pending = pending.subarray(FRAME_SIZE);
          const time = Number((counts.decodedFrames / SAMPLE_FPS).toFixed(3));
          const rawCandidates = motionDetections(previous, current, crop, hoopRegion, video.width, video.height);
          const { compared, rejected } = compareReferenceCandidates({ candidates: rawCandidates,
            frame: current, crop, video, reference });
          const baselineDetections = [...compared.map((item) => item.candidate),
            ...rejected.map((item) => item.candidate)];
          const selection = paretoReferenceCandidates(compared);
          baselineFrames.push({ time, detections: baselineDetections });
          referenceFrames.push({ time, detections: selection.selected.map((item) => item.candidate) });
          counts.decodedFrames += 1;
          counts.baselineCandidates += baselineDetections.length;
          counts.retainedCandidates += selection.selected.length;
          counts.referenceRejected += rejected.length;
          previous = Buffer.from(current);
          if (counts.decodedFrames === 1 || counts.decodedFrames % (SAMPLE_FPS * 30) === 0) {
            onProgress?.({ frames: counts.decodedFrames, time, duration: video.duration });
          }
        }
      } catch (error) {
        processingError = error;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (processingError) return reject(processingError);
      if (code !== 0 || signal) return reject(new Error(stderr.trim() || `FFmpeg 退出码 ${code}`));
      if (pending.length) return reject(new Error("FFmpeg 帧数据不完整"));
      resolve();
    });
  });
  const baselineTracking = linkBallTracks(baselineFrames, MVP_CANDIDATE_TRACKING_OPTIONS);
  const referenceTracking = linkBallTracks(referenceFrames, MVP_CANDIDATE_TRACKING_OPTIONS);
  const baselineEvents = cleanEvents(detectGoalEvents(baselineFrames, hoopRegion, video.duration));
  const referenceEvents = cleanEvents(detectGoalEvents(referenceFrames, hoopRegion, video.duration));
  const truthTimes = manifest.windows.filter((window) => window.label === "goal")
    .map((window) => Number((window.start + window.duration / 2).toFixed(3))).sort((a, b) => a - b);
  return { schemaVersion: 1, datasetId: manifest.datasetId,
    videoIdentity: { sha256: video.sha256, width: video.width, height: video.height, duration: video.duration },
    experiment: { sampleFps: SAMPLE_FPS, crop, selection: "pareto-reference-v1",
      eventRule: "existing-rectangle-event-rule", matchingToleranceSeconds: 2 },
    reference: { profileVersion: reference.profileVersion, markTime: reference.markTime,
      sourceBoxSize: reference.sourceBoxSize, descriptor: reference.descriptor },
    counts, tracking: { baseline: baselineTracking, withReference: referenceTracking },
    events: { baseline: baselineEvents, withReference: referenceEvents },
    metrics: compareMetrics(truthTimes, baselineEvents, referenceEvents) };
}

async function main(argv = process.argv.slice(2)) {
  const { manifestPath, outputPath } = parseArguments(argv);
  const manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  const result = await scanFullVideo(manifest, (progress) => {
    process.stderr.write(`progress ${progress.time.toFixed(1)}/${progress.duration.toFixed(1)}s\n`);
  });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  process.stdout.write(`${JSON.stringify({ written: true, datasetId: result.datasetId,
    baselineEvents: result.events.baseline.length, referenceEvents: result.events.withReference.length })}\n`);
}

if (require.main === module) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
}

module.exports = { parseArguments, metricsFor, compareMetrics, scanFullVideo };
