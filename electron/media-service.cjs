const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { contentFingerprintFromSamples, parseRotation, parseAspectRatios, rectifyRotation } = require("./candidate-identity.cjs");

const DEFAULT_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"]);

function secondsFromTimestamp(hours, minutes, seconds) {
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function parseProbeOutput(output) {
  const durationMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const videoLine = output.split("\n").find((line) => /Stream #.*Video:/.test(line)) || "";
  const audioLine = output.split("\n").find((line) => /Stream #.*Audio:/.test(line)) || "";
  const codecMatch = videoLine.match(/Video:\s*([^,\s]+)/);
  const sizeMatch = videoLine.match(/(?:,|\s)(\d{2,5})x(\d{2,5})(?:[\s,])/);
  const fpsMatch = videoLine.match(/(\d+(?:\.\d+)?)\s*fps/);
  const audioMatch = audioLine.match(/Audio:\s*([^,\s]+)/);
  if (!durationMatch || !codecMatch || !sizeMatch) throw new Error("无法读取视频轨道信息，请确认文件没有损坏");
  const rotation = rectifyRotation(parseRotation(output));
  const { sampleAspectRatio, displayAspectRatio } = parseAspectRatios(output);
  return {
    duration: secondsFromTimestamp(durationMatch[1], durationMatch[2], durationMatch[3]),
    width: Number(sizeMatch[1]),
    height: Number(sizeMatch[2]),
    fps: fpsMatch ? Number(fpsMatch[1]) : 0,
    videoCodec: codecMatch[1].toLowerCase(),
    audioCodec: audioMatch?.[1]?.toLowerCase() || null,
    rotation,
    sampleAspectRatio,
    displayAspectRatio,
  };
}

function sampleVideoChunks(filePath, size, chunkSize = 65536, fileSystem = fs) {
  const empty = { head: Buffer.alloc(0), mid: Buffer.alloc(0), tail: Buffer.alloc(0) };
  try {
    const fd = fileSystem.openSync(filePath, "r");
    try {
      const safe = Math.max(0, Math.min(chunkSize, size));
      const midOffset = Math.max(0, Math.floor(size / 2) - Math.floor(safe / 2));
      const midLen = Math.min(safe, Math.max(0, size - midOffset));
      const tailOffset = Math.max(0, size - safe);
      const head = Buffer.alloc(safe); if (safe) fileSystem.readSync(fd, head, 0, safe, 0);
      const mid = Buffer.alloc(midLen); if (midLen) fileSystem.readSync(fd, mid, 0, midLen, midOffset);
      const tail = Buffer.alloc(safe); if (safe) fileSystem.readSync(fd, tail, 0, safe, tailOffset);
      return { head, mid, tail };
    } finally {
      fileSystem.closeSync(fd);
    }
  } catch {
    return empty;
  }
}

function createMediaService({
  ffmpegPath,
  spawnProcess = spawn,
  fileSystem = fs,
  createMediaUrl,
  supportedExtensions = DEFAULT_VIDEO_EXTENSIONS,
} = {}) {
  if (typeof ffmpegPath !== "string" || !ffmpegPath) throw new Error("媒体服务需要 FFmpeg 路径");
  if (typeof createMediaUrl !== "function") throw new Error("媒体服务需要媒体 URL 适配器");

  function probeVideo(filePath) {
    return new Promise((resolve, reject) => {
      const child = spawnProcess(ffmpegPath, ["-hide_banner", "-i", filePath], { windowsHide: true });
      let output = "";
      child.stderr.on("data", (chunk) => { output += chunk.toString(); });
      child.on("error", reject);
      child.on("close", () => {
        try { resolve(parseProbeOutput(output)); } catch (error) { reject(error); }
      });
    });
  }

  function runFfmpeg(args, {
    duration = 0,
    onProgress,
    onProcess,
    isCancelled = () => false,
    errorLineCount = 3,
  } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawnProcess(ffmpegPath, args, { windowsHide: true });
      onProcess?.(child);
      let stdoutBuffer = "";
      let errorOutput = "";
      child.stdout?.on("data", (chunk) => {
        stdoutBuffer += chunk.toString();
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || "";
        for (const line of lines) {
          const match = line.match(/^out_time_(?:ms|us)=(\d+)/);
          if (match && duration > 0) onProgress?.(Math.min(99, (Number(match[1]) / 1_000_000 / duration) * 100));
          if (line === "progress=end") onProgress?.(100);
        }
      });
      child.stderr?.on("data", (chunk) => { errorOutput += chunk.toString(); });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        onProcess?.(null, child);
        if (code === 0) resolve();
        else if (signal || isCancelled()) reject(new Error("任务已取消"));
        else reject(new Error(errorOutput.trim().split("\n").slice(-errorLineCount).join(" ") || `FFmpeg 退出码 ${code}`));
      });
    });
  }

  async function createVideoFile(filePath) {
    if (typeof filePath !== "string" || !filePath || !supportedExtensions.has(path.extname(filePath).toLowerCase())) return null;
    if (!fileSystem.existsSync(filePath)) return null;
    const stat = fileSystem.statSync(filePath);
    if (!stat.isFile()) return null;
    const media = await probeVideo(filePath);
    const fingerprint = crypto.createHash("sha256")
      .update([stat.size, stat.mtimeMs, media.duration, media.width, media.height, media.fps, media.videoCodec, media.audioCodec].join(":"))
      .digest("hex").slice(0, 24);
    const sampled = sampleVideoChunks(filePath, stat.size, 65536, fileSystem);
    const fingerprintV2 = contentFingerprintFromSamples({ size: stat.size, ...sampled });
    const url = createMediaUrl(filePath);
    return {
      name: path.basename(filePath),
      path: filePath,
      url,
      previewUrl: url,
      previewPath: filePath,
      previewReady: media.videoCodec === "h264",
      thumbnailUrl: null,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      fingerprint,
      fingerprintV2,
      directory: path.dirname(filePath),
      ...media,
    };
  }

  return { probeVideo, createVideoFile, runFfmpeg };
}

module.exports = { DEFAULT_VIDEO_EXTENSIONS, secondsFromTimestamp, parseProbeOutput, sampleVideoChunks, createMediaService };
