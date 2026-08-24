const { app, BrowserWindow, dialog, ipcMain, protocol } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const ffmpegPath = require("ffmpeg-static");
const { runYoloxDetection, runManualBallTracking } = require("./vision/yolox.cjs");

let mainWindow = null;
let activeProcess = null;
let detectionCancelled = false;
const supportedVideoExtensions = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"]);
const idleStep = { id: "idle", label: "暂无进行中的任务", detail: "导入视频后，真实后台步骤会显示在这里" };
const defaultAnalysis = { status: "idle", progress: 0, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, message: "暂无进行中的任务", step: idleStep, steps: [] };
let analysisState = { ...defaultAnalysis };

protocol.registerSchemesAsPrivileged([{ scheme: "basketcut-media", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }]);

function mediaUrl(filePath) {
  return `basketcut-media://local/video?path=${encodeURIComponent(filePath)}`;
}

function importPreferencesPath() {
  return path.join(app.getPath("userData"), "import-preferences.json");
}

function readLastImportDirectory() {
  try {
    const preferences = JSON.parse(fs.readFileSync(importPreferencesPath(), "utf8"));
    return typeof preferences.lastImportDirectory === "string" && fs.existsSync(preferences.lastImportDirectory)
      ? preferences.lastImportDirectory
      : undefined;
  } catch {
    return undefined;
  }
}

function rememberImportDirectory(filePath) {
  try {
    fs.writeFileSync(importPreferencesPath(), JSON.stringify({ lastImportDirectory: path.dirname(filePath) }, null, 2), "utf8");
  } catch (error) {
    console.warn("无法保存最近导入目录", error);
  }
}

function mediaResponse(request) {
  const filePath = new URL(request.url).searchParams.get("path");
  if (!filePath || !path.isAbsolute(filePath) || !fs.existsSync(filePath)) return new Response("Not found", { status: 404 });
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return new Response("Not found", { status: 404 });
  const range = request.headers.get("range");
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      start = match[1] ? Number(match[1]) : 0;
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      status = 206;
    }
  }
  if (start > end || start >= stat.size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${stat.size}` } });
  const headers = { "Accept-Ranges": "bytes", "Content-Type": "video/mp4", "Content-Length": String(end - start + 1) };
  if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
  const stream = fs.createReadStream(filePath, { start, end });
  return new Response(Readable.toWeb(stream), { status, headers });
}

function publicAnalysisState() { return analysisState; }

function updateTask(patch) {
  analysisState = { ...analysisState, ...patch };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("analysis:progress", publicAnalysisState());
}

function secondsFromTimestamp(hours, minutes, seconds) {
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function probeVideo(filePath) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, ["-hide_banner", "-i", filePath], { windowsHide: true });
    let output = "";
    process.stderr.on("data", (chunk) => { output += chunk.toString(); });
    process.on("error", reject);
    process.on("close", () => {
      const durationMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const videoLine = output.split("\n").find((line) => /Stream #.*Video:/.test(line)) || "";
      const audioLine = output.split("\n").find((line) => /Stream #.*Audio:/.test(line)) || "";
      const codecMatch = videoLine.match(/Video:\s*([^,\s]+)/);
      const sizeMatch = videoLine.match(/(?:,|\s)(\d{2,5})x(\d{2,5})(?:[\s,])/);
      const fpsMatch = videoLine.match(/(\d+(?:\.\d+)?)\s*fps/);
      const audioMatch = audioLine.match(/Audio:\s*([^,\s]+)/);
      if (!durationMatch || !codecMatch || !sizeMatch) return reject(new Error("无法读取视频轨道信息，请确认文件没有损坏"));
      resolve({
        duration: secondsFromTimestamp(durationMatch[1], durationMatch[2], durationMatch[3]),
        width: Number(sizeMatch[1]),
        height: Number(sizeMatch[2]),
        fps: fpsMatch ? Number(fpsMatch[1]) : 0,
        videoCodec: codecMatch[1].toLowerCase(),
        audioCodec: audioMatch?.[1]?.toLowerCase() || null,
      });
    });
  });
}

async function createVideoFile(filePath) {
  if (typeof filePath !== "string" || !filePath || !supportedVideoExtensions.has(path.extname(filePath).toLowerCase())) return null;
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return null;
  const media = await probeVideo(filePath);
  return {
    name: path.basename(filePath), path: filePath, url: mediaUrl(filePath),
    previewUrl: mediaUrl(filePath), previewPath: filePath, previewReady: media.videoCodec === "h264",
    thumbnailUrl: null,
    size: stat.size, directory: path.dirname(filePath), ...media,
  };
}

function taskSteps(kind) {
  if (kind === "preview") return [
    { id: "inspect", label: "正在读取并检查视频", detail: "读取时长、画面尺寸和编码格式" },
    { id: "preview", label: "正在准备流畅预览", detail: "转换为客户端兼容的 H.264 预览文件" },
    { id: "thumbnail", label: "正在生成素材缩略图", detail: "从视频画面中截取素材封面" },
    { id: "ready", label: "预览准备完成", detail: "原视频不会被修改" },
  ];
  if (kind === "detection") return [
    { id: "model", label: "正在加载本地视觉模型", detail: "载入 YOLOX-Nano 与 ONNX Runtime" },
    { id: "frames", label: "正在抽取代表画面", detail: "从视频不同时间位置读取真实画面" },
    { id: "objects", label: "正在检测篮球和球员", detail: "当前为 COCO 预训练模型基础效果验证" },
    { id: "tracking", label: "正在关联跨帧篮球候选", detail: "连续位置命中会形成稳定候选轨迹" },
    { id: "dense", label: "正在密集分析候选时段", detail: "只对候选前后时间窗增加抽帧并估算移动" },
    { id: "summary", label: "检测结果已整理", detail: "分别统计单帧候选、稳定轨迹和球员框" },
  ];
  if (kind === "ball-tracking") return [
    { id: "mark", label: "已读取篮球标记", detail: "使用用户确认的关键帧和篮球位置" },
    { id: "nearby", label: "正在读取前后画面", detail: "分析标记前后约 2.5 秒的真实画面" },
    { id: "follow", label: "正在跟踪这颗篮球", detail: "结合局部模型、运动变化和跨帧位置" },
    { id: "verify", label: "正在核对穿筐轨迹", detail: "检查篮球是否真实穿过已确认篮筐" },
    { id: "ready", label: "篮球轨迹已整理", detail: "保留可见轨迹并更新待确认片段" },
  ];
  return [
    { id: "clips", label: "正在生成选中的片段", detail: "按时间范围裁剪并统一视频格式" },
    { id: "merge", label: "正在合成视频", detail: "按选择顺序合并片段并加入淡入淡出" },
    { id: "done", label: "导出完成", detail: "成片已经写入导出目录" },
  ];
}

async function trackMarkedBall({ video, hoopRegion, ballMark }) {
  if (!video?.path || !fs.existsSync(video.path)) throw new Error("原视频不存在或已被移动");
  if (!hoopRegion || !ballMark) throw new Error("请先确认篮筐区域并标记篮球");
  const steps = taskSteps("ball-tracking");
  const startedAt = Date.now();
  detectionCancelled = false;
  updateTask({ status: "running", progress: 4, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, message: `已在 ${ballMark.time.toFixed(1)} 秒读取篮球标记`, step: steps[0], steps });
  try {
    const result = await runManualBallTracking({
      ffmpegPath, videoPath: video.path, width: video.width, height: video.height, duration: video.duration,
      hoopRegion, ballMark,
      isCancelled: () => detectionCancelled,
      onProcess: (process) => { activeProcess = process; },
      onProgress: (progress) => {
        const ratio = progress.total ? progress.completed / progress.total : 0;
        const stepIndex = ratio < 0.1 ? 1 : ratio < 0.9 ? 2 : 3;
        updateTask({
          status: "running", progress: Math.round(10 + ratio * 84), stepIndex,
          elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
          message: `正在跟踪标记篮球：画面 ${Math.min(progress.completed + 1, progress.total)}/${progress.total}，局部区域 ${progress.region}/${progress.regionTotal}`,
          step: steps[stepIndex],
        });
      },
    });
    activeProcess = null;
    const goalCount = result.goalCandidates.length;
    const message = goalCount > 0
      ? `篮球标记已关联 ${result.summary.trackedFrames} 帧轨迹，并确认 ${goalCount} 个待确认穿筐事件`
      : `篮球标记已关联 ${result.summary.trackedFrames} 帧轨迹，本次未形成完整穿筐证据`;
    updateTask({ status: "completed", progress: 100, stepIndex: 4, foundClips: goalCount, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message, step: steps[4] });
    return result;
  } catch (error) {
    activeProcess = null;
    const cancelled = detectionCancelled || error.message === "检测任务已取消";
    updateTask({ status: cancelled ? "cancelled" : "failed", message: error.message, step: { id: cancelled ? "cancelled" : "failed", label: cancelled ? "篮球跟踪已取消" : "篮球跟踪失败", detail: cancelled ? "可以重新选择关键帧继续" : "请重新标记清晰可见的篮球" } });
    throw error;
  }
}

async function runLocalDetection({ video, hoopRegion }) {
  if (!video?.path || !fs.existsSync(video.path)) throw new Error("原视频不存在或已被移动");
  const steps = taskSteps("detection");
  const startedAt = Date.now();
  detectionCancelled = false;
  updateTask({ status: "running", progress: 2, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, message: "正在载入 YOLOX-Nano 本地模型", step: steps[0], steps });
  try {
    const result = await runYoloxDetection({
      ffmpegPath,
      videoPath: video.path,
      width: video.width,
      height: video.height,
      duration: video.duration,
      hoopRegion,
      frameCount: 12,
      isCancelled: () => detectionCancelled,
      onProcess: (process) => { activeProcess = process; },
      onProgress: (progress) => {
        if (progress.phase === "model") {
          updateTask({ progress: 5, stepIndex: 0, message: "本地模型加载完成，准备抽取视频画面", step: steps[0] });
          return;
        }
        if (progress.phase === "tracking") {
          updateTask({ progress: 93, stepIndex: 3, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: "正在关联相邻抽样帧中的篮球候选", step: steps[3] });
          return;
        }
        if (progress.phase === "dense") {
          const denseProgress = progress.total ? progress.completed / progress.total : 0;
          const regionMessage = progress.regionTotal ? `，局部区域 ${progress.region}/${progress.regionTotal}` : "";
          updateTask({ progress: Math.round(94 + denseProgress * 4), stepIndex: 4, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: `正在密集分析候选时间窗 ${progress.window}/${progress.windowTotal}，画面 ${Math.min(progress.completed + 1, progress.total)}/${progress.total}${regionMessage}`, step: steps[4] });
          return;
        }
        const completed = progress.completed || 0;
        const total = progress.total || 1;
        const tileMessage = progress.phase === "tile" ? `，分块 ${progress.tile}/${progress.tileTotal}` : "";
        updateTask({
          progress: Math.round(10 + (completed / total) * 82),
          stepIndex: completed === 0 ? 1 : 2,
          elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
          message: `正在检测第 ${Math.min(completed + 1, total)}/${total} 个抽样画面${tileMessage}`,
          step: completed === 0 ? steps[1] : steps[2],
        });
      },
    });
    activeProcess = null;
    const { ballDetections, personDetections, sampledFrames, trackCount, stableTrackCount } = result.summary;
    const denseSummary = result.dense.summary;
    const goalCount = result.goalCandidates.length;
    const message = ballDetections > 0
      ? `完成 ${sampledFrames} 帧初筛和 ${denseSummary.sampledFrames} 帧密集分析：${trackCount} 条初筛轨迹、${denseSummary.movingTrackCount} 条明显移动、${goalCount} 个待确认穿筐事件`
      : `完成 ${sampledFrames} 帧验证，未发现篮球候选；累计 ${personDetections} 次球员框`;
    updateTask({ status: "completed", progress: 100, stepIndex: 5, foundClips: goalCount, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message, step: steps[5] });
    return result;
  } catch (error) {
    activeProcess = null;
    const cancelled = detectionCancelled || error.message === "检测任务已取消";
    updateTask({ status: cancelled ? "cancelled" : "failed", message: error.message, step: { id: cancelled ? "cancelled" : "failed", label: cancelled ? "检测任务已取消" : "本地检测失败", detail: cancelled ? "未完成的抽样画面不会保留" : "请检查模型文件和视频格式" } });
    throw error;
  }
}

function runFfmpeg(args, duration, onProgress) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, args, { windowsHide: true });
    activeProcess = process;
    let stdoutBuffer = "";
    let errorOutput = "";
    process.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/^out_time_(?:ms|us)=(\d+)/);
        if (match && duration > 0) onProgress?.(Math.min(99, (Number(match[1]) / 1_000_000 / duration) * 100));
        if (line === "progress=end") onProgress?.(100);
      }
    });
    process.stderr.on("data", (chunk) => { errorOutput += chunk.toString(); });
    process.on("error", reject);
    process.on("close", (code, signal) => {
      if (activeProcess === process) activeProcess = null;
      if (code === 0) resolve();
      else if (signal || analysisState.status === "cancelled") reject(new Error("任务已取消"));
      else reject(new Error(errorOutput.trim().split("\n").slice(-3).join(" ") || `FFmpeg 退出码 ${code}`));
    });
  });
}

function videoCacheKey(video) {
  const stat = fs.statSync(video.path);
  return crypto.createHash("sha1").update(`${video.path}:${stat.size}:${stat.mtimeMs}`).digest("hex").slice(0, 16);
}

function previewCachePath(video) {
  const cacheDirectory = path.join(app.getPath("userData"), "cache", "previews");
  fs.mkdirSync(cacheDirectory, { recursive: true });
  return path.join(cacheDirectory, `${videoCacheKey(video)}.mp4`);
}

function thumbnailCachePath(video) {
  const cacheDirectory = path.join(app.getPath("userData"), "cache", "thumbnails");
  fs.mkdirSync(cacheDirectory, { recursive: true });
  return path.join(cacheDirectory, `${videoCacheKey(video)}.jpg`);
}

async function generateThumbnail(video, sourcePath) {
  const outputPath = thumbnailCachePath(video);
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    const captureAt = Math.min(2, Math.max(0, video.duration / 3));
    await runFfmpeg([
      "-y", "-hide_banner", "-ss", String(captureAt), "-i", sourcePath,
      "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "3",
      "-progress", "pipe:1", "-nostats", outputPath,
    ], 1);
  }
  return `data:image/jpeg;base64,${fs.readFileSync(outputPath).toString("base64")}`;
}

async function preparePreview(video) {
  const steps = taskSteps("preview");
  const startedAt = Date.now();
  updateTask({ status: "running", progress: 4, stepIndex: 0, message: `正在检查 ${video.name}`, step: steps[0], steps });
  try {
    let prepared = { ...video, previewReady: true };
    if (video.videoCodec !== "h264") {
      const outputPath = previewCachePath(video);
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
        updateTask({ progress: 8, stepIndex: 1, message: `检测到 ${video.videoCodec.toUpperCase()} 编码，正在生成兼容预览`, step: steps[1] });
        await runFfmpeg([
          "-y", "-hide_banner", "-i", video.path, "-map", "0:v:0", "-map", "0:a:0?",
          "-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outputPath,
        ], video.duration, (value) => updateTask({ progress: Math.round(8 + value * 0.86), elapsedSeconds: Math.round((Date.now() - startedAt) / 1000) }));
      }
      prepared = { ...prepared, previewPath: outputPath, previewUrl: mediaUrl(outputPath) };
    }
    updateTask({ progress: 96, stepIndex: 2, message: "正在从真实视频画面生成素材缩略图", step: steps[2] });
    const thumbnailUrl = await generateThumbnail(video, prepared.previewPath);
    updateTask({ status: "completed", progress: 100, stepIndex: 3, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: "预览和素材缩略图已经准备完成", step: steps[3] });
    return { ...prepared, thumbnailUrl };
  } catch (error) {
    updateTask({ status: "failed", message: error.message, step: { id: "failed", label: "预览准备失败", detail: "请检查视频文件或稍后重试" } });
    throw error;
  }
}

function qualitySettings(quality) {
  return {
    original: { scale: null, crf: "18" }, "1080p": { scale: "scale=-2:'min(1080,ih)'", crf: "20" },
    "720p": { scale: "scale=-2:'min(720,ih)'", crf: "23" }, "540p": { scale: "scale=-2:'min(540,ih)'", crf: "26" },
  }[quality] || { scale: "scale=-2:'min(720,ih)'", crf: "23" };
}

function concatLine(filePath) { return `file '${filePath.replaceAll("'", "'\\''")}'`; }

async function exportClips({ sourcePath, clips, outputDirectory, quality = "720p", hasAudio = true }) {
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) throw new Error("原视频不存在或已被移动");
  if (!fs.existsSync(outputDirectory) || !fs.statSync(outputDirectory).isDirectory()) throw new Error("导出目录不可用");
  if (!Array.isArray(clips) || clips.length === 0) throw new Error("没有选择可导出的片段");
  const steps = taskSteps("export");
  const startedAt = Date.now();
  const settings = qualitySettings(quality);
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-export-"));
  const partPaths = [];
  updateTask({ status: "running", progress: 1, stepIndex: 0, message: `准备生成 ${clips.length} 个片段`, step: steps[0], steps });
  try {
    for (let index = 0; index < clips.length; index += 1) {
      const clip = clips[index];
      const duration = Math.max(0.2, Number(clip.duration));
      const fadeDuration = Math.min(0.25, duration / 4);
      const fadeOutStart = Math.max(0, duration - fadeDuration);
      const videoFilters = [settings.scale, `fade=t=in:st=0:d=${fadeDuration}`, `fade=t=out:st=${fadeOutStart}:d=${fadeDuration}`].filter(Boolean).join(",");
      const outputPath = path.join(tempDirectory, `part-${String(index + 1).padStart(3, "0")}.mp4`);
      const args = ["-y", "-hide_banner", "-ss", String(clip.start), "-t", String(duration), "-i", sourcePath, "-map", "0:v:0", "-map", "0:a:0?", "-vf", videoFilters, "-c:v", "libx264", "-preset", "veryfast", "-crf", settings.crf, "-pix_fmt", "yuv420p"];
      if (hasAudio) args.push("-af", `afade=t=in:st=0:d=${fadeDuration},afade=t=out:st=${fadeOutStart}:d=${fadeDuration}`, "-c:a", "aac", "-b:a", "160k");
      else args.push("-an");
      args.push("-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outputPath);
      await runFfmpeg(args, duration, (value) => updateTask({ progress: Math.round(2 + ((index + value / 100) / clips.length) * 82), elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: `正在生成第 ${index + 1}/${clips.length} 个片段` }));
      partPaths.push(outputPath);
    }
    updateTask({ progress: 88, stepIndex: 1, message: "正在合并片段并写入成片", step: steps[1] });
    const listPath = path.join(tempDirectory, "concat.txt");
    fs.writeFileSync(listPath, partPaths.map(concatLine).join("\n"), "utf8");
    const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
    const outputPath = path.join(outputDirectory, `BasketCut-${timestamp}.mp4`);
    await runFfmpeg(["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outputPath], clips.reduce((sum, clip) => sum + Number(clip.duration), 0), (value) => updateTask({ progress: Math.round(88 + value * 0.11) }));
    updateTask({ status: "completed", progress: 100, stepIndex: 2, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: `成片已导出到 ${outputPath}`, step: steps[2] });
    return { outputPath, url: mediaUrl(outputPath) };
  } catch (error) {
    updateTask({ status: analysisState.status === "cancelled" ? "cancelled" : "failed", message: error.message, step: { id: "failed", label: "导出未完成", detail: "可以检查目录空间后重试" } });
    throw error;
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({ width: 1480, height: 980, minWidth: 1180, minHeight: 760, title: "BasketCut", backgroundColor: "#0c111a", titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 20 }, webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  if (app.isPackaged) mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  else mainWindow.loadURL("http://127.0.0.1:5173");
  mainWindow.on("closed", () => { mainWindow = null; });
}

ipcMain.handle("video:select", async () => {
  const result = await dialog.showOpenDialog({ title: "选择篮球比赛视频", defaultPath: readLastImportDirectory(), properties: ["openFile"], filters: [{ name: "视频文件", extensions: ["mp4", "mov", "m4v", "avi", "mkv", "webm"] }, { name: "所有文件", extensions: ["*"] }] });
  if (result.canceled || !result.filePaths[0]) return null;
  const video = await createVideoFile(result.filePaths[0]);
  if (video) rememberImportDirectory(result.filePaths[0]);
  return video;
});
ipcMain.handle("video:from-path", async (_event, filePath) => {
  const video = await createVideoFile(filePath);
  if (video) rememberImportDirectory(filePath);
  return video;
});
ipcMain.handle("video:prepare-preview", (_event, video) => preparePreview(video));
ipcMain.handle("detection:run", (_event, payload) => runLocalDetection(payload));
ipcMain.handle("ball:track", (_event, payload) => trackMarkedBall(payload));
ipcMain.handle("export:clips", (_event, payload) => exportClips(payload));
ipcMain.handle("export:select-directory", async () => {
  const result = await dialog.showOpenDialog({ title: "选择导出目录", properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : result.filePaths[0] ?? null;
});
ipcMain.handle("analysis:get-state", () => publicAnalysisState());
ipcMain.handle("analysis:start", () => publicAnalysisState());
ipcMain.handle("analysis:pause", () => publicAnalysisState());
ipcMain.handle("analysis:resume", () => publicAnalysisState());
ipcMain.handle("analysis:cancel", () => { detectionCancelled = true; updateTask({ status: "cancelled", message: "任务已取消" }); activeProcess?.kill("SIGTERM"); return publicAnalysisState(); });
ipcMain.handle("system:resources", async () => {
  const metrics = app.getAppMetrics();
  const cpu = metrics.reduce((sum, metric) => sum + (metric.cpu?.percentCPUUsage || 0), 0);
  const memoryKB = metrics.reduce((sum, metric) => sum + (metric.memory?.workingSetSize || 0), 0);
  const gpu = app.getGPUFeatureStatus();
  return { cpuPercent: Math.round(cpu), appMemoryGB: Number((memoryKB / 1024 / 1024).toFixed(1)), systemMemoryPercent: Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100), freeMemoryGB: Number((os.freemem() / 1024 / 1024 / 1024).toFixed(1)), gpuAcceleration: gpu.gpu_compositing === "enabled" || gpu.webgl === "enabled", gpuLabel: gpu.gpu_compositing === "enabled" ? "GPU 加速已启用" : "由系统管理" };
});

app.whenReady().then(() => {
  protocol.handle("basketcut-media", mediaResponse);
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
