const path = require("node:path");
const { spawn } = require("node:child_process");
const ort = require("onnxruntime-node");
const { scoreGoalEvent, verifierMetadata } = require("./event-verifier.cjs");
const { scoreGoalCandidates, temporalVerifierMetadata } = require("./temporal-verifier.cjs");
const { performanceSettings, inferenceSessionOptions } = require("./performance.cjs");
const { buildCrossingGoalInterval, buildOcclusionGoalInterval } = require("./goal-interval.cjs");

const INPUT_SIZE = 416;
const MODEL_PATH = path.resolve(__dirname, "../../assets/models/yolox_nano.onnx");
const MVP_CANDIDATE_TRACKING_OPTIONS = Object.freeze({
  minimumGapSeconds: 0.5,
  gapScale: 5.05,
  lastDistanceBase: 0.07,
  lastDistanceScale: 0.07,
  lastDistanceCap: 0.32,
  predictionDistanceBase: 0.08,
  predictionDistanceScale: 0.08,
  predictionDistanceCap: 0.32,
});
const CLASS_CONFIG = [
  { id: 0, key: "person", label: "球员", threshold: 0.35 },
  { id: 32, key: "sports_ball", label: "篮球候选", threshold: 0.12 },
];

let sessionPromise = null;

function loadSession(performanceMode = "均衡") {
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_PATH, inferenceSessionOptions(performanceSettings(performanceMode)));
  }
  return sessionPromise;
}

function extractFrame(ffmpegPath, videoPath, time, onProcess, crop = null) {
  return new Promise((resolve, reject) => {
    const cropFilter = crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},` : "";
    const process = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-ss", String(time), "-i", videoPath,
      "-frames:v", "1", "-vf", `${cropFilter}scale=${INPUT_SIZE}:${INPUT_SIZE}:force_original_aspect_ratio=decrease,pad=${INPUT_SIZE}:${INPUT_SIZE}:0:0:color=0x727272`,
      "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1",
    ], { windowsHide: true });
    onProcess?.(process);
    const chunks = [];
    let errorOutput = "";
    process.stdout.on("data", (chunk) => chunks.push(chunk));
    process.stderr.on("data", (chunk) => { errorOutput += chunk.toString(); });
    process.on("error", reject);
    process.on("close", (code, signal) => {
      onProcess?.(null);
      if (code !== 0) return reject(new Error(signal ? "检测任务已取消" : errorOutput || `抽帧失败：${code}`));
      const buffer = Buffer.concat(chunks);
      const expected = INPUT_SIZE * INPUT_SIZE * 3;
      if (buffer.length !== expected) return reject(new Error(`抽帧数据不完整：${buffer.length}/${expected}`));
      resolve(buffer);
    });
  });
}

function bgrToTensor(buffer) {
  const area = INPUT_SIZE * INPUT_SIZE;
  const data = new Float32Array(area * 3);
  for (let index = 0; index < area; index += 1) {
    data[index] = buffer[index * 3];
    data[area + index] = buffer[index * 3 + 1];
    data[area * 2 + index] = buffer[index * 3 + 2];
  }
  return new ort.Tensor("float32", data, [1, 3, INPUT_SIZE, INPUT_SIZE]);
}

function decodePredictions(output) {
  const values = output.data;
  const rowSize = 85;
  const decoded = [];
  let row = 0;
  for (const stride of [8, 16, 32]) {
    const size = INPUT_SIZE / stride;
    for (let gy = 0; gy < size; gy += 1) {
      for (let gx = 0; gx < size; gx += 1) {
        const offset = row * rowSize;
        decoded.push({
          cx: (values[offset] + gx) * stride,
          cy: (values[offset + 1] + gy) * stride,
          width: Math.exp(values[offset + 2]) * stride,
          height: Math.exp(values[offset + 3]) * stride,
          objectness: values[offset + 4],
          offset,
        });
        row += 1;
      }
    }
  }
  return decoded;
}

function intersectionOverUnion(a, b) {
  const left = Math.max(a.x1, b.x1);
  const top = Math.max(a.y1, b.y1);
  const right = Math.min(a.x2, b.x2);
  const bottom = Math.min(a.y2, b.y2);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  return intersection / Math.max(1e-6, areaA + areaB - intersection);
}

function nonMaximumSuppression(items, threshold = 0.45) {
  const remaining = [...items].sort((a, b) => b.confidence - a.confidence);
  const kept = [];
  while (remaining.length) {
    const current = remaining.shift();
    kept.push(current);
    for (let index = remaining.length - 1; index >= 0; index -= 1) {
      if (intersectionOverUnion(current, remaining[index]) > threshold) remaining.splice(index, 1);
    }
  }
  return kept;
}

function overlapOverSmaller(a, b) {
  const left = Math.max(a.x1, b.x1);
  const top = Math.max(a.y1, b.y1);
  const right = Math.min(a.x2, b.x2);
  const bottom = Math.min(a.y2, b.y2);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  return intersection / Math.max(1e-6, Math.min(areaA, areaB));
}

function personSuppression(items) {
  const remaining = [...items].sort((a, b) => b.confidence - a.confidence);
  const kept = [];
  while (remaining.length) {
    const current = remaining.shift();
    kept.push(current);
    for (let index = remaining.length - 1; index >= 0; index -= 1) {
      if (intersectionOverUnion(current, remaining[index]) > 0.42 || overlapOverSmaller(current, remaining[index]) > 0.58) remaining.splice(index, 1);
    }
  }
  return kept;
}

function detectionsForFrame(output, sourceWidth, sourceHeight, classConfigs = CLASS_CONFIG) {
  const ratio = Math.min(INPUT_SIZE / sourceWidth, INPUT_SIZE / sourceHeight);
  const decoded = decodePredictions(output);
  const byClass = new Map(classConfigs.map((config) => [config.id, []]));
  for (const prediction of decoded) {
    for (const config of classConfigs) {
      const confidence = prediction.objectness * output.data[prediction.offset + 5 + config.id];
      if (confidence < config.threshold) continue;
      const x1 = Math.max(0, (prediction.cx - prediction.width / 2) / ratio);
      const y1 = Math.max(0, (prediction.cy - prediction.height / 2) / ratio);
      const x2 = Math.min(sourceWidth, (prediction.cx + prediction.width / 2) / ratio);
      const y2 = Math.min(sourceHeight, (prediction.cy + prediction.height / 2) / ratio);
      if (x2 <= x1 || y2 <= y1) continue;
      byClass.get(config.id).push({
        classId: config.id,
        classKey: config.key,
        label: config.label,
        confidence: Number(confidence.toFixed(4)),
        x: Number((x1 / sourceWidth).toFixed(6)),
        y: Number((y1 / sourceHeight).toFixed(6)),
        width: Number(((x2 - x1) / sourceWidth).toFixed(6)),
        height: Number(((y2 - y1) / sourceHeight).toFixed(6)),
        x1, y1, x2, y2,
      });
    }
  }
  return classConfigs.flatMap((config) => nonMaximumSuppression(byClass.get(config.id)));
}

function createBallCrops(width, height, hoopRegion) {
  const tileWidth = Math.round(width * 0.38);
  const tileHeight = Math.round(height * 0.55);
  const crops = [];
  for (let row = 0; row < 2; row += 1) {
    for (let column = 0; column < 4; column += 1) {
      crops.push({
        x: Math.round(((width - tileWidth) * column) / 3),
        y: Math.round((height - tileHeight) * row),
        width: tileWidth,
        height: tileHeight,
        source: "tile",
      });
    }
  }
  if (hoopRegion) {
    const centerX = (hoopRegion.x + hoopRegion.width / 2) * width;
    const centerY = (hoopRegion.y + hoopRegion.height / 2) * height;
    const roiWidth = Math.min(width, Math.max(Math.round(width * 0.34), Math.round(hoopRegion.width * width * 4)));
    const roiHeight = Math.min(height, Math.max(Math.round(height * 0.45), Math.round(hoopRegion.height * height * 4)));
    crops.push({
      x: Math.max(0, Math.min(width - roiWidth, Math.round(centerX - roiWidth / 2))),
      y: Math.max(0, Math.min(height - roiHeight, Math.round(centerY - roiHeight / 2))),
      width: roiWidth,
      height: roiHeight,
      source: "hoop-roi",
    });
  }
  return crops;
}

function mapCropDetection(detection, crop, width, height) {
  const x1 = crop.x + detection.x1;
  const y1 = crop.y + detection.y1;
  const x2 = crop.x + detection.x2;
  const y2 = crop.y + detection.y2;
  return {
    ...detection,
    x: Number((x1 / width).toFixed(6)),
    y: Number((y1 / height).toFixed(6)),
    width: Number(((x2 - x1) / width).toFixed(6)),
    height: Number(((y2 - y1) / height).toFixed(6)),
    x1, y1, x2, y2,
    source: crop.source,
  };
}

function cleanDetection(detection) {
  const { x1, y1, x2, y2, ...clean } = detection;
  return clean;
}

function motionDetections(previousBuffer, currentBuffer, crop, hoopRegion, width, height) {
  if (!previousBuffer || !hoopRegion) return [];
  const ratio = Math.min(INPUT_SIZE / crop.width, INPUT_SIZE / crop.height);
  const blockSize = 4;
  const leftOriginal = Math.max(crop.x, (hoopRegion.x - hoopRegion.width * 0.8) * width);
  const rightOriginal = Math.min(crop.x + crop.width, (hoopRegion.x + hoopRegion.width * 1.8) * width);
  const topOriginal = Math.max(crop.y, (hoopRegion.y - hoopRegion.height * 0.35) * height);
  const bottomOriginal = Math.min(crop.y + crop.height, (hoopRegion.y + hoopRegion.height * 1.55) * height);
  const left = Math.max(0, Math.floor(((leftOriginal - crop.x) * ratio) / blockSize));
  const right = Math.min(Math.floor(INPUT_SIZE / blockSize) - 1, Math.ceil(((rightOriginal - crop.x) * ratio) / blockSize));
  const top = Math.max(0, Math.floor(((topOriginal - crop.y) * ratio) / blockSize));
  const bottom = Math.min(Math.floor(INPUT_SIZE / blockSize) - 1, Math.ceil(((bottomOriginal - crop.y) * ratio) / blockSize));
  const active = new Set();
  for (let by = top; by <= bottom; by += 1) {
    for (let bx = left; bx <= right; bx += 1) {
      let changed = 0;
      for (let py = 0; py < blockSize; py += 1) {
        for (let px = 0; px < blockSize; px += 1) {
          const offset = (((by * blockSize + py) * INPUT_SIZE) + bx * blockSize + px) * 3;
          const difference = Math.max(
            Math.abs(currentBuffer[offset] - previousBuffer[offset]),
            Math.abs(currentBuffer[offset + 1] - previousBuffer[offset + 1]),
            Math.abs(currentBuffer[offset + 2] - previousBuffer[offset + 2]),
          );
          if (difference >= 24) changed += 1;
        }
      }
      if (changed >= 4) active.add(`${bx},${by}`);
    }
  }

  const components = [];
  while (active.size) {
    const first = active.values().next().value;
    active.delete(first);
    const [startX, startY] = first.split(",").map(Number);
    const queue = [[startX, startY]];
    const blocks = [];
    while (queue.length) {
      const [bx, by] = queue.pop();
      blocks.push([bx, by]);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const key = `${bx + dx},${by + dy}`;
          if (active.delete(key)) queue.push([bx + dx, by + dy]);
        }
      }
    }
    components.push(blocks);
  }

  const hoopCenter = { x: hoopRegion.x + hoopRegion.width / 2, y: hoopRegion.y + hoopRegion.height * 0.68 };
  return components.flatMap((blocks) => {
    if (blocks.length < 2 || blocks.length > 55) return [];
    const minBX = Math.min(...blocks.map(([bx]) => bx));
    const maxBX = Math.max(...blocks.map(([bx]) => bx));
    const minBY = Math.min(...blocks.map(([, by]) => by));
    const maxBY = Math.max(...blocks.map(([, by]) => by));
    const componentWidth = (maxBX - minBX + 1) * blockSize;
    const componentHeight = (maxBY - minBY + 1) * blockSize;
    const aspect = componentWidth / Math.max(1, componentHeight);
    if (componentWidth > 64 || componentHeight > 64 || aspect < 0.28 || aspect > 3.5) return [];
    const x1 = crop.x + (minBX * blockSize) / ratio;
    const y1 = crop.y + (minBY * blockSize) / ratio;
    const x2 = crop.x + ((maxBX + 1) * blockSize) / ratio;
    const y2 = crop.y + ((maxBY + 1) * blockSize) / ratio;
    const detection = {
      classId: 32, classKey: "sports_ball", label: "篮球运动候选",
      confidence: Number(Math.min(0.48, 0.12 + blocks.length / 180).toFixed(4)),
      x: Number((x1 / width).toFixed(6)), y: Number((y1 / height).toFixed(6)),
      width: Number(((x2 - x1) / width).toFixed(6)), height: Number(((y2 - y1) / height).toFixed(6)),
      x1, y1, x2, y2, source: "motion",
    };
    const center = detectionCenter(detection);
    const distance = Math.hypot(center.x - hoopCenter.x, center.y - hoopCenter.y);
    return distance <= Math.max(0.16, hoopRegion.height * 1.15) ? [detection] : [];
  }).sort((a, b) => {
    const centerA = detectionCenter(a);
    const centerB = detectionCenter(b);
    return Math.hypot(centerA.x - hoopCenter.x, centerA.y - hoopCenter.y) - Math.hypot(centerB.x - hoopCenter.x, centerB.y - hoopCenter.y);
  }).slice(0, 3);
}

function detectionCenter(detection) {
  return { x: detection.x + detection.width / 2, y: detection.y + detection.height / 2 };
}

function centerDistance(a, b) {
  const centerA = detectionCenter(a);
  const centerB = detectionCenter(b);
  return Math.hypot(centerA.x - centerB.x, centerA.y - centerB.y);
}

function predictedTrackCenter(track, time) {
  const last = track.observations.at(-1);
  const previous = track.observations.at(-2);
  const lastCenter = detectionCenter(last.detection);
  if (!previous) return lastCenter;
  const previousCenter = detectionCenter(previous.detection);
  const interval = Math.max(0.001, last.time - previous.time);
  const horizon = Math.max(0, time - last.time);
  return {
    x: lastCenter.x + ((lastCenter.x - previousCenter.x) / interval) * horizon,
    y: lastCenter.y + ((lastCenter.y - previousCenter.y) / interval) * horizon,
  };
}

function pointDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function linkBallTracks(frames, options = {}) {
  const tracks = [];
  let nextTrackId = 1;
  const intervals = frames.slice(1).map((frame, index) => frame.time - frames[index].time).filter((value) => value > 0);
  const sampleInterval = intervals.length ? intervals.sort((a, b) => a - b)[Math.floor(intervals.length / 2)] : 1;
  const maxGapSeconds = Math.max(options.minimumGapSeconds ?? 0.25, sampleInterval * (options.gapScale ?? 2.05));
  const lastDistanceBase = options.lastDistanceBase ?? 0.025;
  const lastDistanceScale = options.lastDistanceScale ?? 0.035;
  const lastDistanceCap = options.lastDistanceCap ?? 0.09;
  const predictionDistanceBase = options.predictionDistanceBase ?? 0.016;
  const predictionDistanceScale = options.predictionDistanceScale ?? 0.016;
  const predictionDistanceCap = options.predictionDistanceCap ?? 0.065;

  for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
    const frame = frames[frameIndex];
    const detections = frame.detections.filter((item) => item.classKey === "sports_ball");
    const assignments = [];
    for (let detectionIndex = 0; detectionIndex < detections.length; detectionIndex += 1) {
      const detection = detections[detectionIndex];
      const detectionPoint = detectionCenter(detection);
      for (const track of tracks) {
        const timeGap = frame.time - track.lastTime;
        if (timeGap <= 0 || timeGap > maxGapSeconds) continue;
        const intervalScale = timeGap / Math.max(sampleInterval, 0.001);
        const lastDistance = centerDistance(detection, track.lastDetection);
        const predictionDistance = pointDistance(detectionPoint, predictedTrackCenter(track, frame.time));
        const allowedLastDistance = Math.min(lastDistanceCap, lastDistanceBase + intervalScale * lastDistanceScale);
        const allowedPredictionDistance = track.observations.length >= 2
          ? Math.min(predictionDistanceCap, predictionDistanceBase + intervalScale * predictionDistanceScale)
          : allowedLastDistance;
        if (lastDistance > allowedLastDistance || predictionDistance > allowedPredictionDistance) continue;
        const lastArea = Math.max(0.000001, track.lastDetection.width * track.lastDetection.height);
        const detectionArea = Math.max(0.000001, detection.width * detection.height);
        const sizePenalty = Math.abs(Math.log(detectionArea / lastArea)) * 0.004;
        assignments.push({ track, detection, detectionIndex, score: predictionDistance + lastDistance * 0.25 + sizePenalty });
      }
    }

    assignments.sort((a, b) => a.score - b.score);
    const usedTrackIds = new Set();
    const usedDetectionIndexes = new Set();
    for (const assignment of assignments) {
      if (usedTrackIds.has(assignment.track.id) || usedDetectionIndexes.has(assignment.detectionIndex)) continue;
      assignment.track.detections.push(assignment.detection);
      assignment.track.observations.push({ time: frame.time, detection: assignment.detection });
      assignment.track.lastTime = frame.time;
      assignment.track.lastDetection = assignment.detection;
      assignment.detection.trackId = assignment.track.id;
      usedTrackIds.add(assignment.track.id);
      usedDetectionIndexes.add(assignment.detectionIndex);
    }

    for (let detectionIndex = 0; detectionIndex < detections.length; detectionIndex += 1) {
      if (usedDetectionIndexes.has(detectionIndex)) continue;
      const detection = detections[detectionIndex];
      const track = {
        id: nextTrackId,
        detections: [detection],
        observations: [{ time: frame.time, detection }],
        lastTime: frame.time,
        lastDetection: detection,
      };
        nextTrackId += 1;
      tracks.push(track);
      detection.trackId = track.id;
    }
  }

  for (const track of tracks) {
    const stable = track.detections.length >= 2;
    const averageConfidence = track.detections.reduce((sum, item) => sum + item.confidence, 0) / track.detections.length;
    const centers = track.detections.map(detectionCenter);
    const motionDistance = centers.length > 1
      ? Math.hypot(Math.max(...centers.map((item) => item.x)) - Math.min(...centers.map((item) => item.x)), Math.max(...centers.map((item) => item.y)) - Math.min(...centers.map((item) => item.y)))
      : 0;
    const moving = track.detections.length >= 3 && motionDistance >= 0.035;
    for (const detection of track.detections) {
      detection.trackLength = track.detections.length;
      detection.trackStable = stable;
      detection.trackConfidence = Number(averageConfidence.toFixed(4));
      detection.trackMotion = Number(motionDistance.toFixed(4));
      detection.trackMoving = moving;
    }
  }

  return {
    trackCount: tracks.length,
    stableTrackCount: tracks.filter((track) => track.detections.length >= 2).length,
    stableDetectionCount: tracks.filter((track) => track.detections.length >= 2).reduce((sum, track) => sum + track.detections.length, 0),
    movingTrackCount: tracks.filter((track) => {
      if (track.detections.length < 3) return false;
      const centers = track.detections.map(detectionCenter);
      return Math.hypot(Math.max(...centers.map((item) => item.x)) - Math.min(...centers.map((item) => item.x)), Math.max(...centers.map((item) => item.y)) - Math.min(...centers.map((item) => item.y))) >= 0.035;
    }).length,
  };
}

function createCandidateWindows(frames, duration) {
  const byTrack = new Map();
  for (const frame of frames) {
    for (const detection of frame.detections.filter((item) => item.classKey === "sports_ball" && item.trackStable)) {
      if (!byTrack.has(detection.trackId)) byTrack.set(detection.trackId, []);
      byTrack.get(detection.trackId).push({ time: frame.time, detection });
    }
  }
  const windows = [...byTrack.entries()].map(([trackId, items]) => ({
    trackId,
    start: Math.max(0, Math.min(...items.map((item) => item.time)) - 0.75),
    end: Math.min(duration, Math.max(...items.map((item) => item.time)) + 0.75),
    seeds: items,
  })).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const window of windows) {
    const previous = merged.at(-1);
    if (previous && window.start <= previous.end + 0.25) {
      previous.end = Math.max(previous.end, window.end);
      previous.seeds.push(...window.seeds);
      previous.trackIds.push(window.trackId);
    } else {
      merged.push({ ...window, trackIds: [window.trackId] });
    }
  }
  return merged;
}

function centeredCrop(width, height, center, widthRatio, heightRatio, source) {
  const cropWidth = Math.min(width, Math.round(width * widthRatio));
  const cropHeight = Math.min(height, Math.round(height * heightRatio));
  const centerX = center.x * width;
  const centerY = center.y * height;
  return {
    x: Math.max(0, Math.min(width - cropWidth, Math.round(centerX - cropWidth / 2))),
    y: Math.max(0, Math.min(height - cropHeight, Math.round(centerY - cropHeight / 2))),
    width: cropWidth,
    height: cropHeight,
    source,
  };
}

// 容器标注的 duration 可能落在最后一张实际可解码帧之后（尤其是可变帧率或小数时基视频）。
// 手动篮球校验不应向该时刻请求空帧；保留一个采样间隔即可同时覆盖末段动作与避免 ffmpeg 输出 0 字节。
function manualTrackingWindow(duration, markTime, fps = 8, halfWindow = 2.5) {
  const safeDuration = Math.max(0, Number(duration) || 0);
  const safeMarkTime = Math.max(0, Math.min(safeDuration, Number(markTime) || 0));
  const margin = 1 / Math.max(1, Number(fps) || 8);
  const latestFrameTime = Math.max(0, safeDuration - margin);
  const start = Math.min(latestFrameTime, Math.max(0, safeMarkTime - halfWindow));
  const end = Math.max(start, Math.min(latestFrameTime, safeMarkTime + halfWindow));
  return { start, end };
}

function createDenseCrops(width, height, hoopRegion, seedDetection) {
  const seedCenter = detectionCenter(seedDetection);
  const crops = [centeredCrop(width, height, seedCenter, 0.38, 0.5, "dense-roi")];
  if (hoopRegion) {
    const hoopCenter = { x: hoopRegion.x + hoopRegion.width / 2, y: hoopRegion.y + hoopRegion.height / 2 };
    if (Math.hypot(seedCenter.x - hoopCenter.x, seedCenter.y - hoopCenter.y) > 0.1) {
      crops.push(centeredCrop(width, height, hoopCenter, 0.34, 0.45, "dense-hoop-roi"));
    }
  }
  return crops;
}

async function runDenseBallAnalysis({ session, inputName, ffmpegPath, videoPath, width, height, duration, hoopRegion, coarseFrames, onProgress, onProcess, isCancelled }) {
  const windows = createCandidateWindows(coarseFrames, duration);
  if (!windows.length) return { windows: [], frames: [], summary: { sampledFrames: 0, ballDetections: 0, trackCount: 0, stableTrackCount: 0, stableDetectionCount: 0, movingTrackCount: 0 } };
  const samples = [];
  for (let windowIndex = 0; windowIndex < windows.length; windowIndex += 1) {
    const window = windows[windowIndex];
    const desired = Math.min(24, Math.max(3, Math.floor((window.end - window.start) * 4) + 1));
    for (let index = 0; index < desired; index += 1) {
      const time = desired === 1 ? window.start : window.start + ((window.end - window.start) * index) / (desired - 1);
      samples.push({ windowIndex, time: Number(time.toFixed(3)), window });
    }
  }
  const denseFrames = [];
  const ballConfig = [{ id: 32, key: "sports_ball", label: "篮球候选", threshold: 0.015 }];
  const previousHoopFrames = new Map();
  for (let index = 0; index < samples.length; index += 1) {
    if (isCancelled?.()) throw new Error("检测任务已取消");
    const sample = samples[index];
    const seed = sample.window.seeds.reduce((nearest, item) => Math.abs(item.time - sample.time) < Math.abs(nearest.time - sample.time) ? item : nearest, sample.window.seeds[0]);
    const crops = createDenseCrops(width, height, hoopRegion, seed.detection);
    const candidates = [];
    for (let cropIndex = 0; cropIndex < crops.length; cropIndex += 1) {
      const crop = crops[cropIndex];
      onProgress?.({ phase: "dense", completed: index, total: samples.length, time: sample.time, window: sample.windowIndex + 1, windowTotal: windows.length, region: cropIndex + 1, regionTotal: crops.length });
      const buffer = await extractFrame(ffmpegPath, videoPath, sample.time, onProcess, crop);
      const result = await session.run({ [inputName]: bgrToTensor(buffer) });
      const output = result[session.outputNames[0]];
      candidates.push(...detectionsForFrame(output, crop.width, crop.height, ballConfig)
        .map((detection) => mapCropDetection(detection, crop, width, height))
        .filter((detection) => detection.width <= 0.12 && detection.height <= 0.2));
      if (crop.source === "dense-hoop-roi") {
        const previous = previousHoopFrames.get(sample.windowIndex);
        candidates.push(...motionDetections(previous, buffer, crop, hoopRegion, width, height));
        previousHoopFrames.set(sample.windowIndex, buffer);
      }
    }
    const detections = nonMaximumSuppression(candidates, 0.35).map(cleanDetection);
    denseFrames.push({ time: sample.time, detections });
    onProgress?.({ phase: "dense", completed: index + 1, total: samples.length, time: sample.time, window: sample.windowIndex + 1, windowTotal: windows.length });
  }
  const trackSummary = linkBallTracks(denseFrames, MVP_CANDIDATE_TRACKING_OPTIONS);
  const ballDetections = denseFrames.reduce((sum, frame) => sum + frame.detections.length, 0);
  return {
    windows: windows.map(({ start, end, trackIds }) => ({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), trackIds })),
    frames: denseFrames,
    summary: { sampledFrames: denseFrames.length, ballDetections, ...trackSummary },
  };
}

async function runManualBallTracking({ ffmpegPath, videoPath, width, height, duration, hoopRegion, ballMark, onProgress, onProcess, isCancelled, validationOnly = false }) {
  const session = await loadSession();
  const inputName = session.inputNames[0];
  const fps = 8;
  const { start, end } = manualTrackingWindow(duration, ballMark.time, fps, validationOnly ? 1.25 : 2.5);
  const frameCount = Math.max(3, Math.floor((end - start) * fps) + 1);
  const markCenter = { x: ballMark.x + ballMark.width / 2, y: ballMark.y + ballMark.height / 2 };
  const seedCrop = centeredCrop(width, height, markCenter, 0.38, 0.5, "manual-ball-roi");
  const hoopCenter = { x: hoopRegion.x + hoopRegion.width / 2, y: hoopRegion.y + hoopRegion.height / 2 };
  const hoopCrop = centeredCrop(width, height, hoopCenter, 0.34, 0.45, "manual-hoop-roi");
  const crops = Math.hypot(markCenter.x - hoopCenter.x, markCenter.y - hoopCenter.y) > 0.08 ? [seedCrop, hoopCrop] : [hoopCrop];
  const ballConfig = [{ id: 32, key: "sports_ball", label: "篮球候选", threshold: 0.012 }];
  const frames = [];
  let previousHoopBuffer = null;

  for (let index = 0; index < frameCount; index += 1) {
    if (isCancelled?.()) throw new Error("检测任务已取消");
    const time = Number((start + ((end - start) * index) / Math.max(1, frameCount - 1)).toFixed(3));
    const candidates = [];
    for (let cropIndex = 0; cropIndex < crops.length; cropIndex += 1) {
      const crop = crops[cropIndex];
      onProgress?.({ phase: "manual-track", completed: index, total: frameCount, time, region: cropIndex + 1, regionTotal: crops.length });
      const buffer = await extractFrame(ffmpegPath, videoPath, time, onProcess, crop);
      const result = await session.run({ [inputName]: bgrToTensor(buffer) });
      const output = result[session.outputNames[0]];
      candidates.push(...detectionsForFrame(output, crop.width, crop.height, ballConfig)
        .map((detection) => mapCropDetection(detection, crop, width, height))
        .filter((detection) => detection.width <= 0.12 && detection.height <= 0.2));
      if (crop.source === "manual-hoop-roi") {
        candidates.push(...motionDetections(previousHoopBuffer, buffer, crop, hoopRegion, width, height));
        previousHoopBuffer = buffer;
      }
    }
    if (Math.abs(time - ballMark.time) <= 1 / fps) {
      candidates.push({
        classId: 32, classKey: "sports_ball", label: "手动标记篮球", confidence: 1,
        x: ballMark.x, y: ballMark.y, width: ballMark.width, height: ballMark.height,
        x1: ballMark.x * width, y1: ballMark.y * height,
        x2: (ballMark.x + ballMark.width) * width, y2: (ballMark.y + ballMark.height) * height,
        source: "manual",
      });
    }
    frames.push({ time, detections: nonMaximumSuppression(candidates, 0.35).map(cleanDetection) });
  }

  const summary = linkBallTracks(frames);
  const nearestSeed = frames.flatMap((frame) => frame.detections.map((detection) => ({ frame, detection })))
    .filter(({ frame }) => Math.abs(frame.time - ballMark.time) <= 0.3)
    .sort((a, b) => (centerDistance(a.detection, ballMark) + Math.abs(a.frame.time - ballMark.time)) - (centerDistance(b.detection, ballMark) + Math.abs(b.frame.time - ballMark.time)))[0];
  const seedTrackId = nearestSeed?.detection.trackId;
  if (isCancelled?.()) throw new Error("检测任务已取消");
  // Setup calibration must not run event scoring or the temporal verifier.
  // Keep the existing correction workflow unchanged unless explicitly requested.
  const rawGoalCandidates = validationOnly ? [] : detectGoalEvents(frames, hoopRegion, duration, { manualMode: true })
    .filter((candidate) => Math.abs(candidate.eventTime - ballMark.time) <= 2.5)
    .sort((a, b) => Math.abs(a.eventTime - ballMark.time) - Math.abs(b.eventTime - ballMark.time))
    .slice(0, 1);
  const goalCandidates = validationOnly ? [] : await scoreGoalCandidates({ ffmpegPath, videoPath, width, height, duration, hoopRegion, onProgress, onProcess, isCancelled }, rawGoalCandidates);
  const selectedTrackId = goalCandidates[0]?.trackId ?? seedTrackId;
  const selectedFrames = selectedTrackId === undefined ? [] : frames.map((frame) => ({
    time: frame.time,
    detections: frame.detections.filter((detection) => detection.trackId === selectedTrackId),
  }));
  onProgress?.({ phase: "manual-track", completed: frameCount, total: frameCount, time: end, region: crops.length, regionTotal: crops.length });
  return {
    mark: ballMark,
    start: Number(start.toFixed(3)),
    end: Number(end.toFixed(3)),
    frames: selectedFrames,
    selectedTrackId,
    goalCandidates,
    summary: { sampledFrames: frameCount, trackedFrames: selectedFrames.filter((frame) => frame.detections.length > 0).length, ...summary },
  };
}

function isReliableGoalEvent(event, manualMode = false) {
  if (manualMode) return true;
  if (event.confidence < 0.14) return false;
  if (event.maximumFrameGap <= 0.5) return true;
  return event.crossingXRatio <= 0.28
    && event.confidence >= 0.18
    && (event.belowDepthRatio <= 0.6 || event.verticalToHorizontalRatio >= 8);
}

function detectGoalEvents(denseFrames, hoopRegion, duration, options = {}) {
  if (!hoopRegion) return [];
  const manualMode = options.manualMode === true;
  const byTrack = new Map();
  for (const frame of denseFrames) {
    for (const detection of frame.detections.filter((item) => item.classKey === "sports_ball" && item.trackStable)) {
      if (!byTrack.has(detection.trackId)) byTrack.set(detection.trackId, []);
      byTrack.get(detection.trackId).push({ time: frame.time, detection, center: detectionCenter(detection) });
    }
  }
  const events = [];
  const horizontalMargin = manualMode ? Math.max(0.025, hoopRegion.width * 0.65) : Math.max(0.012, hoopRegion.width * 0.22);
  const left = Math.max(0, hoopRegion.x - horizontalMargin);
  const right = Math.min(1, hoopRegion.x + hoopRegion.width + horizontalMargin);
  const rimLine = hoopRegion.y + hoopRegion.height * 0.82;

  function crossingEvent(trackId, ordered, aboveIndex, belowIndex) {
    const above = ordered[aboveIndex];
    const below = ordered[belowIndex];
    const downwardDistance = below.center.y - above.center.y;
    if (downwardDistance < Math.max(0.05, hoopRegion.height * 0.28)) return null;
    if (manualMode) {
      if (above.center.y > hoopRegion.y + hoopRegion.height * 1.05 || below.center.y < hoopRegion.y + hoopRegion.height * 0.45) return null;
    } else if (above.center.y >= rimLine - 0.01 || below.center.y <= rimLine + 0.01) return null;
    const crossing = ordered.slice(aboveIndex, belowIndex + 1).reduce((nearest, item) => Math.abs(item.center.y - rimLine) < Math.abs(nearest.center.y - rimLine) ? item : nearest, ordered[aboveIndex]);
    const hoopCenterX = hoopRegion.x + hoopRegion.width / 2;
    if (!manualMode && Math.abs(crossing.center.y - rimLine) > Math.max(0.025, hoopRegion.height * 0.3)) return null;
    if (!manualMode && Math.abs(crossing.center.x - hoopCenterX) > Math.max(0.02, hoopRegion.width * 0.48)) return null;
    const confidence = (above.detection.confidence + crossing.detection.confidence + below.detection.confidence) / 3;
    const crossingSegment = ordered.slice(aboveIndex, belowIndex + 1);
    const horizontalTravel = Math.max(...crossingSegment.map((item) => item.center.x)) - Math.min(...crossingSegment.map((item) => item.center.x));
    const maximumGap = crossingSegment.slice(1).reduce((maximum, item, index) => Math.max(maximum, item.time - crossingSegment[index].time), 0);
    const start = Math.max(0, crossing.time - 4);
    const end = Math.min(duration, crossing.time + 2.5);
    const intervalResult = buildCrossingGoalInterval(crossingSegment.map((item) => ({ time: item.time, centerY: item.center.y })), rimLine, duration, crossing.time);
    return {
      id: events.length + 1,
      trackId,
      eventTime: crossing.time,
      start: Number(start.toFixed(3)),
      duration: Number(Math.max(0.2, end - start).toFixed(3)),
      confidence: Number(confidence.toFixed(4)),
      crossingDuration: Number((below.time - above.time).toFixed(3)),
      downwardDistance: Number(downwardDistance.toFixed(4)),
      crossingXRatio: Number((Math.abs(crossing.center.x - hoopCenterX) / Math.max(hoopRegion.width, 0.001)).toFixed(4)),
      crossingYRatio: Number((Math.abs(crossing.center.y - rimLine) / Math.max(hoopRegion.height, 0.001)).toFixed(4)),
      aboveHeightRatio: Number(((rimLine - above.center.y) / Math.max(hoopRegion.height, 0.001)).toFixed(4)),
      belowDepthRatio: Number(((below.center.y - rimLine) / Math.max(hoopRegion.height, 0.001)).toFixed(4)),
      horizontalTravel: Number(horizontalTravel.toFixed(4)),
      verticalToHorizontalRatio: Number((downwardDistance / Math.max(horizontalTravel, 0.001)).toFixed(4)),
      crossingFrameCount: crossingSegment.length,
      maximumFrameGap: Number(maximumGap.toFixed(3)),
      evidence: "篮球候选依次经过篮筐上方、篮筐区域和篮筐下方",
      ...(intervalResult.interval ? { goalInterval: intervalResult.interval } : { goalIntervalFailure: intervalResult.failure }),
    };
  }

  for (const [trackId, items] of byTrack) {
    const ordered = items.sort((a, b) => a.time - b.time).filter((item) => item.center.x >= left && item.center.x <= right);
    const maximumDuration = manualMode ? 2.5 : 1.25;
    for (let belowIndex = 1; belowIndex < ordered.length; belowIndex += 1) {
      const below = ordered[belowIndex];
      const eligibleAbove = ordered
        .slice(0, belowIndex)
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => below.time - item.time <= maximumDuration && below.time > item.time)
        .sort((a, b) => a.item.center.y - b.item.center.y)[0];
      if (!eligibleAbove) continue;
      const event = crossingEvent(trackId, ordered, eligibleAbove.index, belowIndex);
      if (event && isReliableGoalEvent(event, manualMode)) events.push({ ...event, verifier: scoreGoalEvent(event) });
    }
  }

  if (!manualMode) {
    for (const [trackId, items] of byTrack) {
      if (events.some((event) => event.trackId === trackId)) continue;
      const ordered = items.sort((a, b) => a.time - b.time);
      if (ordered.length < 5) continue;
      const tail = ordered.slice(-5);
      const first = tail[0];
      const last = tail.at(-1);
      const steps = tail.slice(1).map((item, index) => item.center.y - tail[index].center.y);
      const downwardDistance = last.center.y - first.center.y;
      const maximumGap = tail.slice(1).reduce((maximum, item, index) => Math.max(maximum, item.time - tail[index].time), 0);
      const horizontalTravel = Math.max(...tail.map((item) => item.center.x)) - Math.min(...tail.map((item) => item.center.x));
      const insideHorizontal = tail.every((item) => item.center.x >= hoopRegion.x - 0.01 && item.center.x <= hoopRegion.x + hoopRegion.width + 0.01);
      const steadilyDownward = steps.every((distance) => distance >= -0.003);
      const entersRim = first.center.y <= rimLine - 0.012
        && last.center.y >= rimLine - 0.01
        && last.center.y <= rimLine + 0.008;
      if (!insideHorizontal || !steadilyDownward || !entersRim || downwardDistance < 0.012 || maximumGap > 0.2 || horizontalTravel > 0.04) continue;
      const confidence = tail.reduce((sum, item) => sum + item.detection.confidence, 0) / tail.length;
      if (confidence < 0.14) continue;
      const start = Math.max(0, last.time - 4);
      const end = Math.min(duration, last.time + 2.5);
      const intervalResult = buildOcclusionGoalInterval(tail.map((item) => item.time), duration);
      const event = {
        id: events.length + 1,
        trackId,
        eventTime: last.time,
        start: Number(start.toFixed(3)),
        duration: Number(Math.max(0.2, end - start).toFixed(3)),
        confidence: Number(confidence.toFixed(4)),
        crossingDuration: Number((last.time - first.time).toFixed(3)),
        downwardDistance: Number(downwardDistance.toFixed(4)),
        crossingXRatio: Number((Math.abs(last.center.x - (hoopRegion.x + hoopRegion.width / 2)) / Math.max(hoopRegion.width, 0.001)).toFixed(4)),
        crossingYRatio: Number((Math.abs(last.center.y - rimLine) / Math.max(hoopRegion.height, 0.001)).toFixed(4)),
        aboveHeightRatio: Number(((rimLine - first.center.y) / Math.max(hoopRegion.height, 0.001)).toFixed(4)),
        belowDepthRatio: 0,
        horizontalTravel: Number(horizontalTravel.toFixed(4)),
        verticalToHorizontalRatio: Number((downwardDistance / Math.max(horizontalTravel, 0.001)).toFixed(4)),
        crossingFrameCount: tail.length,
        maximumFrameGap: Number(maximumGap.toFixed(3)),
        occludedAtRim: true,
        evidence: "篮球候选连续下落进入篮圈后在篮网遮挡区域消失",
        ...(intervalResult.interval ? { goalInterval: intervalResult.interval } : { goalIntervalFailure: intervalResult.failure }),
      };
      events.push({ ...event, verifier: scoreGoalEvent(event) });
    }
  }
  const merged = [];
  for (const event of events.sort((a, b) => a.eventTime - b.eventTime)) {
    const previous = merged.at(-1);
    if (previous && event.eventTime - previous.eventTime <= 2) {
      if (event.confidence > previous.confidence) merged[merged.length - 1] = event;
    } else {
      merged.push(event);
    }
  }
  return merged.map((event, index) => ({ ...event, id: index + 1 }));
}

async function runYoloxDetection({ ffmpegPath, videoPath, width, height, duration, hoopRegion = null, frameCount = 8, performanceMode = "均衡", onProgress, onProcess, isCancelled }) {
  onProgress?.({ phase: "model", completed: 0, total: frameCount });
  const session = await loadSession(performanceMode);
  const inputName = session.inputNames[0];
  const timestamps = Array.from({ length: frameCount }, (_, index) => Number((((index + 0.5) / frameCount) * duration).toFixed(3)));
  const frames = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    if (isCancelled?.()) throw new Error("检测任务已取消");
    const time = timestamps[index];
    onProgress?.({ phase: "frame", completed: index, total: frameCount, time });
    const buffer = await extractFrame(ffmpegPath, videoPath, time, onProcess);
    const result = await session.run({ [inputName]: bgrToTensor(buffer) });
    const output = result[session.outputNames[0]];
    const fullDetections = detectionsForFrame(output, width, height).map((detection) => ({ ...detection, source: "full" }));
    const personCandidates = fullDetections.filter((item) => item.classKey === "person");
    const ballCandidates = fullDetections.filter((item) => item.classKey === "sports_ball");
    const ballConfig = [{ id: 32, key: "sports_ball", label: "篮球候选", threshold: 0.02 }];
    const tileConfigs = [ballConfig[0], { id: 0, key: "person", label: "球员", threshold: 0.2 }];
    const crops = createBallCrops(width, height, hoopRegion);
    for (let cropIndex = 0; cropIndex < crops.length; cropIndex += 1) {
      if (isCancelled?.()) throw new Error("检测任务已取消");
      const crop = crops[cropIndex];
      onProgress?.({ phase: "tile", completed: index, total: frameCount, time, tile: cropIndex + 1, tileTotal: crops.length });
      const cropBuffer = await extractFrame(ffmpegPath, videoPath, time, onProcess, crop);
      const cropResult = await session.run({ [inputName]: bgrToTensor(cropBuffer) });
      const cropOutput = cropResult[session.outputNames[0]];
      const cropDetections = detectionsForFrame(cropOutput, crop.width, crop.height, tileConfigs)
        .map((detection) => mapCropDetection(detection, crop, width, height));
      const cropBalls = cropDetections.filter((detection) => detection.classKey === "sports_ball" && detection.width <= 0.12 && detection.height <= 0.2);
      const cropPeople = cropDetections.filter((detection) => detection.classKey === "person" && detection.height >= 0.12 && detection.y + detection.height >= 0.45);
      ballCandidates.push(...cropBalls);
      personCandidates.push(...cropPeople);
    }
    const ballDetections = nonMaximumSuppression(ballCandidates, 0.35);
    const personDetections = personSuppression(personCandidates);
    const detections = [...personDetections, ...ballDetections].map(cleanDetection);
    frames.push({ time, detections });
    onProgress?.({ phase: "frame", completed: index + 1, total: frameCount, time, detections: detections.length });
  }
  onProgress?.({ phase: "tracking", completed: frameCount, total: frameCount });
  const trackSummary = linkBallTracks(frames, MVP_CANDIDATE_TRACKING_OPTIONS);
  const dense = await runDenseBallAnalysis({ session, inputName, ffmpegPath, videoPath, width, height, duration, hoopRegion, coarseFrames: frames, onProgress, onProcess, isCancelled });
  const rawGoalCandidates = detectGoalEvents(dense.frames, hoopRegion, duration);
  const goalCandidates = await scoreGoalCandidates({ ffmpegPath, videoPath, width, height, duration, hoopRegion, onProgress, onProcess, isCancelled }, rawGoalCandidates);
  const ballDetections = frames.reduce((sum, frame) => sum + frame.detections.filter((item) => item.classKey === "sports_ball").length, 0);
  const personDetections = frames.reduce((sum, frame) => sum + frame.detections.filter((item) => item.classKey === "person").length, 0);
  return {
    model: { name: "YOLOX-Nano", inputSize: INPUT_SIZE, runtime: "ONNX Runtime", scope: "全画面 + 高分辨率分块 + 篮筐 ROI + 候选时间窗密集分析", eventVerifier: verifierMetadata(), temporalVerifier: temporalVerifierMetadata() },
    frames,
    dense,
    goalCandidates,
    summary: { sampledFrames: frameCount, ballDetections, personDetections, ...trackSummary },
  };
}

module.exports = { runYoloxDetection, runManualBallTracking, manualTrackingWindow, linkBallTracks, detectGoalEvents, isReliableGoalEvent, personSuppression, motionDetections, MVP_CANDIDATE_TRACKING_OPTIONS };
