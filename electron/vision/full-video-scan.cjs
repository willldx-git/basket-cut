const { spawn } = require("node:child_process");
const {
  motionDetections, linkBallTracks, detectGoalEvents, MVP_CANDIDATE_TRACKING_OPTIONS,
} = require("./yolox.cjs");
const { scoreGoalCandidates, temporalVerifierMetadata } = require("./temporal-verifier.cjs");
const { performanceSettings } = require("./performance.cjs");
const { verifierMetadata } = require("./event-verifier.cjs");
const { describeAlgorithm } = require("../provenance.cjs");

const FRAME_SIZE = 416 * 416 * 3;

function scanCrop(width, height, hoopRegion) {
  const cropWidth = Math.round(width * 0.22);
  const cropHeight = Math.round(height * 0.34);
  const centerX = (hoopRegion.x + hoopRegion.width / 2) * width;
  const centerY = (hoopRegion.y + hoopRegion.height / 2) * height;
  return {
    x: Math.max(0, Math.min(width - cropWidth, Math.round(centerX - cropWidth / 2))),
    y: Math.max(0, Math.min(height - cropHeight, Math.round(centerY - cropHeight / 2))),
    width: cropWidth,
    height: cropHeight,
    source: "full-video-hoop-roi",
  };
}

function cleanMotionDetection(detection) {
  const { x1, y1, x2, y2, ...clean } = detection;
  return clean;
}

async function runFullVideoDetection({
  ffmpegPath,
  videoPath,
  width,
  height,
  duration,
  hoopRegion,
  performanceMode = "均衡",
  visualVerifier = true,
  runId = null,
  onProgress,
  onProcess,
  isCancelled,
}) {
  if (!hoopRegion) throw new Error("请先确认篮筐区域");
  const settings = performanceSettings(performanceMode);
  const fps = settings.sampleFps;
  const crop = scanCrop(width, height, hoopRegion);
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const filter = `fps=${fps},crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:0:0:color=0x727272`;
  onProgress?.({ phase: "full-scan", completed: 0, total: totalFrames, time: 0, fps, performanceMode: settings.mode });

  const frames = await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error",
      "-threads", String(settings.ffmpegThreads),
      "-filter_threads", String(settings.ffmpegThreads),
      "-i", videoPath,
      "-an", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1",
    ], { windowsHide: true });
    onProcess?.(child);
    let pending = Buffer.alloc(0);
    let previous = null;
    let frameIndex = 0;
    let stderr = "";
    const scannedFrames = [];

    child.stdout.on("data", (chunk) => {
      if (isCancelled?.()) {
        child.kill("SIGTERM");
        return;
      }
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= FRAME_SIZE) {
        const current = pending.subarray(0, FRAME_SIZE);
        pending = pending.subarray(FRAME_SIZE);
        const time = Number((frameIndex / fps).toFixed(3));
        const detections = motionDetections(previous, current, crop, hoopRegion, width, height).map(cleanMotionDetection);
        scannedFrames.push({ time, detections });
        previous = Buffer.from(current);
        frameIndex += 1;
        if (frameIndex === 1 || frameIndex % Math.max(1, fps * 15) === 0) {
          onProgress?.({ phase: "full-scan", completed: frameIndex, total: totalFrames, time, fps, performanceMode: settings.mode });
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      onProcess?.(null);
      reject(error);
    });
    child.on("close", (code, signal) => {
      onProcess?.(null);
      if (isCancelled?.() || signal) return reject(new Error("检测任务已取消"));
      if (code !== 0) return reject(new Error(stderr.trim() || `FFmpeg 退出码 ${code}`));
      onProgress?.({ phase: "full-scan", completed: frameIndex, total: totalFrames, time: Math.min(duration, frameIndex / fps), fps, performanceMode: settings.mode });
      resolve(scannedFrames);
    });
  });

  onProgress?.({ phase: "tracking", completed: frames.length, total: frames.length, time: duration });
  const trackSummary = linkBallTracks(frames, MVP_CANDIDATE_TRACKING_OPTIONS);
  const rawGoalCandidates = detectGoalEvents(frames, hoopRegion, duration);
  onProgress?.({ phase: "event-verifier", completed: rawGoalCandidates.length, total: rawGoalCandidates.length });
  const goalCandidates = visualVerifier
    ? await scoreGoalCandidates({ ffmpegPath, videoPath, width, height, duration, hoopRegion, performanceMode, onProgress, onProcess, isCancelled }, rawGoalCandidates)
    : rawGoalCandidates;
  const evidenceFrames = frames.filter((frame) => frame.detections.length > 0);
  const ballDetections = frames.reduce((sum, frame) => sum + frame.detections.filter((item) => item.classKey === "sports_ball").length, 0);

  // M4 归属：在检测真正执行完成后立即冻结本次的算法/模型归属。
  // 事件评分在 detectGoalEvents 内部恒定执行；视觉时序评分受 visualVerifier 开关控制。
  // 这里记录的是「本次实际用了什么」，提交反馈时不再回读当前模型。
  const algorithm = describeAlgorithm({
    performanceMode: settings.mode,
    sampleFps: fps,
    scanCrop: crop,
    trackingOptions: MVP_CANDIDATE_TRACKING_OPTIONS,
    eventScorerExecuted: true,
    temporalScorerExecuted: Boolean(visualVerifier),
  });

  return {
    runId,
    model: {
      name: "Full-video motion tracker",
      inputSize: 416,
      runtime: "FFmpeg + local trajectory rules",
      scope: "整段篮筐 ROI 连续运动扫描",
      sampleFps: fps,
      performanceMode: settings.mode,
      eventVerifier: verifierMetadata(),
      temporalVerifier: temporalVerifierMetadata(),
      algorithm,
    },
    frames: evidenceFrames,
    goalCandidates,
    summary: {
      sampledFrames: frames.length,
      evidenceFrames: evidenceFrames.length,
      ballDetections,
      personDetections: 0,
      scanDurationSeconds: Number(duration.toFixed(3)),
      ...trackSummary,
    },
  };
}

module.exports = { runFullVideoDetection, scanCrop };
