const path = require("node:path");
const { spawn } = require("node:child_process");
const ort = require("onnxruntime-node");
const metadata = require("./models/goal-temporal-motion.json");
const { performanceSettings, inferenceSessionOptions } = require("./performance.cjs");

const MODEL_PATH = path.join(__dirname, "models", "goal-temporal-motion.onnx");
const FRAME_WIDTH = 224;
const FRAME_HEIGHT = 224;
const FRAME_COUNT = 24;
const GRID_SIZE = 16;
const CELL_SIZE = 14;
let sessionPromise = null;

function temporalCrop(width, height, hoopRegion) {
  const cropWidth = Math.max(2, Math.round(width * 0.22));
  const cropHeight = Math.max(2, Math.round(height * 0.34));
  const centerX = (hoopRegion.x + hoopRegion.width / 2) * width;
  const centerY = (hoopRegion.y + hoopRegion.height / 2) * height;
  return {
    x: Math.max(0, Math.min(width - cropWidth, Math.round(centerX - cropWidth / 2))),
    y: Math.max(0, Math.min(height - cropHeight, Math.round(centerY - cropHeight / 2))),
    width: cropWidth,
    height: cropHeight,
  };
}

function extractTemporalFeatures(buffer) {
  const expected = FRAME_COUNT * FRAME_WIDTH * FRAME_HEIGHT;
  if (!Buffer.isBuffer(buffer) || buffer.length !== expected) throw new Error(`视觉时序画面数据不完整：${buffer?.length || 0}/${expected}`);
  const pooled = new Float32Array(FRAME_COUNT * GRID_SIZE * GRID_SIZE);
  for (let frame = 0; frame < FRAME_COUNT; frame += 1) {
    const frameOffset = frame * FRAME_WIDTH * FRAME_HEIGHT;
    for (let gridY = 0; gridY < GRID_SIZE; gridY += 1) {
      for (let gridX = 0; gridX < GRID_SIZE; gridX += 1) {
        let sum = 0;
        for (let innerY = 0; innerY < CELL_SIZE; innerY += 1) {
          const rowOffset = frameOffset + (gridY * CELL_SIZE + innerY) * FRAME_WIDTH + gridX * CELL_SIZE;
          for (let innerX = 0; innerX < CELL_SIZE; innerX += 1) sum += buffer[rowOffset + innerX];
        }
        pooled[frame * 256 + gridY * GRID_SIZE + gridX] = sum / (CELL_SIZE * CELL_SIZE * 255);
      }
    }
  }
  const differences = new Float32Array((FRAME_COUNT - 1) * 256);
  for (let frame = 0; frame < FRAME_COUNT - 1; frame += 1) {
    for (let pixel = 0; pixel < 256; pixel += 1) differences[frame * 256 + pixel] = pooled[(frame + 1) * 256 + pixel] - pooled[frame * 256 + pixel];
  }
  const features = [];
  const bins = [[0, 6], [6, 12], [12, 18], [18, 23]];
  for (const [start, end] of bins) {
    const motion = new Float32Array(256);
    const signed = new Float32Array(256);
    for (let frame = start; frame < end; frame += 1) {
      for (let pixel = 0; pixel < 256; pixel += 1) {
        const value = differences[frame * 256 + pixel];
        signed[pixel] += value / (end - start);
        motion[pixel] += Math.abs(value) / (end - start);
      }
    }
    for (const values of [motion, signed]) {
      for (let blockY = 0; blockY < 4; blockY += 1) {
        for (let blockX = 0; blockX < 4; blockX += 1) {
          let sum = 0;
          for (let y = 0; y < 4; y += 1) for (let x = 0; x < 4; x += 1) sum += values[(blockY * 4 + y) * 16 + blockX * 4 + x];
          features.push(sum / 16);
        }
      }
    }
    let total = 0; let weightedX = 0; let weightedY = 0;
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const value = motion[y * 16 + x];
        total += value;
        weightedX += value * ((x + 0.5) / 8 - 1);
        weightedY += value * ((y + 0.5) / 8 - 1);
      }
    }
    features.push(weightedX / Math.max(total, 1e-8));
    features.push(weightedY / Math.max(total, 1e-8));
    features.push(total / 256);
  }
  for (let frame = 0; frame < FRAME_COUNT - 1; frame += 1) {
    let total = 0;
    for (let pixel = 0; pixel < 256; pixel += 1) total += Math.abs(differences[frame * 256 + pixel]);
    features.push(total / 256);
  }
  if (features.length !== metadata.featureCount) throw new Error(`视觉时序特征数量不一致：${features.length}/${metadata.featureCount}`);
  return Float32Array.from(features);
}

function loadSession(performanceMode = "均衡") {
  if (!sessionPromise) sessionPromise = ort.InferenceSession.create(MODEL_PATH, inferenceSessionOptions(performanceSettings(performanceMode)));
  return sessionPromise;
}

async function scoreTemporalFeatures(features, performanceMode = "均衡") {
  if (!(features instanceof Float32Array) || features.length !== metadata.featureCount) throw new Error(`视觉时序特征应为 ${metadata.featureCount} 项`);
  const session = await loadSession(performanceMode);
  const result = await session.run({ [metadata.input.name]: new ort.Tensor("float32", features, [1, metadata.featureCount]) });
  const score = Number(result[metadata.output.name].data[0]);
  return {
    score: Number(score.toFixed(4)),
    decision: score >= metadata.threshold ? "likely_goal" : "needs_review",
    threshold: metadata.threshold,
    mode: metadata.activation,
    modelType: metadata.modelType,
    modelVersion: metadata.modelVersion,
  };
}

function extractGraySequence({ ffmpegPath, videoPath, width, height, duration, hoopRegion, eventTime, onProcess }) {
  return new Promise((resolve, reject) => {
    const crop = temporalCrop(width, height, hoopRegion);
    const requestedStart = eventTime - 1.5;
    const start = Math.max(0, requestedStart);
    const padBefore = Math.max(0, -requestedStart);
    const padAfter = Math.max(0, eventTime + 1.5 - duration);
    const filter = [
      "fps=8",
      `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
      `scale=${FRAME_WIDTH}:${FRAME_HEIGHT}:flags=bicubic`,
      `tpad=start_mode=clone:start_duration=${padBefore}:stop_mode=clone:stop_duration=${padAfter + 0.25}`,
    ].join(",");
    const process = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-ss", String(start), "-i", videoPath,
      "-an", "-vf", filter, "-frames:v", String(FRAME_COUNT), "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
    ], { windowsHide: true });
    onProcess?.(process);
    const chunks = [];
    let stderr = "";
    process.stdout.on("data", (chunk) => chunks.push(chunk));
    process.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    process.on("error", reject);
    process.on("close", (code, signal) => {
      onProcess?.(null);
      if (code !== 0) return reject(new Error(signal ? "视觉时序复核已取消" : stderr.trim() || `视觉时序抽帧失败：${code}`));
      resolve(Buffer.concat(chunks));
    });
  });
}

async function scoreVideoEvent(options) {
  const buffer = await extractGraySequence(options);
  return scoreTemporalFeatures(extractTemporalFeatures(buffer), options?.performanceMode);
}

async function scoreGoalCandidates(options, candidates) {
  const scored = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (options.isCancelled?.()) throw new Error("检测任务已取消");
    options.onProgress?.({ phase: "visual-verifier", completed: index, total: candidates.length, eventTime: candidates[index].eventTime });
    try {
      const visualVerifier = await scoreVideoEvent({ ...options, eventTime: candidates[index].eventTime });
      scored.push({ ...candidates[index], visualVerifier });
    } catch (error) {
      if (options.isCancelled?.() || error.message.includes("取消")) throw error;
      scored.push({ ...candidates[index], visualVerifier: { score: null, decision: "unavailable", threshold: metadata.threshold, mode: "shadow", modelType: metadata.modelType, modelVersion: metadata.modelVersion, error: error.message } });
    }
  }
  options.onProgress?.({ phase: "visual-verifier", completed: candidates.length, total: candidates.length });
  return scored;
}

function temporalVerifierMetadata() {
  return {
    modelType: metadata.modelType,
    modelVersion: metadata.modelVersion,
    mode: metadata.activation,
    threshold: metadata.threshold,
    featureVersion: metadata.featureVersion,
    validationRecall: metadata.metrics.validation.recall,
    validationPrecision: metadata.metrics.validation.precision,
  };
}

module.exports = { FRAME_WIDTH, FRAME_HEIGHT, FRAME_COUNT, temporalCrop, extractTemporalFeatures, scoreTemporalFeatures, scoreVideoEvent, scoreGoalCandidates, temporalVerifierMetadata };
