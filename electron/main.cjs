const { app, BrowserWindow, dialog, ipcMain, protocol, powerMonitor, powerSaveBlocker, Notification } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { Readable } = require("node:stream");
const ffmpegPath = require("ffmpeg-static");
const { runYoloxDetection, runManualBallTracking } = require("./vision/yolox.cjs");
const { runFullVideoDetection } = require("./vision/full-video-scan.cjs");
const { performanceSettings } = require("./vision/performance.cjs");
const { parseMacMemoryPressure, resourceSnapshot, evaluateResourcePressure, protectedPerformanceMode } = require("./resource-protection.cjs");
const { cleanManagedCache, managedCacheSummary, cleanExportTempDirectory } = require("./cache-manager.cjs");
const { createDiagnosticReport, writeDiagnosticReport } = require("./diagnostics.cjs");
const { locateHoops } = require("./vision/hoop-locator.cjs");
const { readCandidateReviews, saveCandidateReview, readRegressionReviews, saveRegressionReview } = require("./reviews.cjs");
const {
  createProjectState, saveProject, loadProject, loadCurrentProject,
  compareVideoReferences, replaceProjectVideo, clearProjectVideo, mergeCandidateReviews, migrateProjectOnLoad,
} = require("./projects.cjs");
const { normalizeAutomaticCandidates, planClipRangeChange } = require("./clip-rules.cjs");
const { buildCandidateStableId, contentFingerprintFromSamples, parseRotation, parseAspectRatios, rectifyRotation } = require("./candidate-identity.cjs");
const { resolveRunId, buildDetectionRecord, candidatesForDetectionRecord, describeAlgorithm, resolveFeedbackProvenance, MANUAL_BALL_RULE_VERSION } = require("./provenance.cjs");
const { writeDetectionRecord, readDetectionRecord } = require("./detection-records.cjs");
const { writeFeedbackSnapshot, readFeedbackSnapshots, deleteFeedbackSnapshot } = require("./feedback-snapshots.cjs");
const { createTaskController } = require("./tasks.cjs");
const { normalizeExportRequest, buildOutputPlan, estimateExportBytes, buildClipTranscodeArgs } = require("./exporter.cjs");

// 仅供本地验收隔离用户数据与 Vite 实例；正常开发和打包启动仍使用默认路径。
const qaUserDataPath = !app.isPackaged && typeof process.env.BASKETCUT_QA_USER_DATA === "string" && path.isAbsolute(process.env.BASKETCUT_QA_USER_DATA)
  ? path.resolve(process.env.BASKETCUT_QA_USER_DATA)
  : null;
const qaDevServerUrl = !app.isPackaged && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(process.env.BASKETCUT_DEV_SERVER_URL || "")
  ? process.env.BASKETCUT_DEV_SERVER_URL
  : "http://127.0.0.1:5173";
if (qaUserDataPath) app.setPath("userData", qaUserDataPath);

let mainWindow = null;
let detectionCancelled = false;
let taskController = null;
let sleepBlockerId = null;
let resourceMonitorTimer = null;
let thermalState = "unknown";
let auxiliaryMediaOperation = null;
let lastCacheMaintenanceAt = 0;
let cachedMemorySnapshot = null;
let cachedMemorySnapshotAt = 0;
const supportedVideoExtensions = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"]);
const idleStep = { id: "idle", label: "暂无进行中的任务", detail: "导入视频后，真实后台步骤会显示在这里" };
const defaultAnalysis = { status: "idle", progress: 0, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, message: "暂无进行中的任务", step: idleStep, steps: [] };

protocol.registerSchemesAsPrivileged([{ scheme: "basketcut-media", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }]);

function mediaUrl(filePath) {
  return `basketcut-media://local/video?path=${encodeURIComponent(filePath)}`;
}

function importPreferencesPath() {
  return path.join(app.getPath("userData"), "import-preferences.json");
}

function candidateReviewsPath() {
  return path.join(app.getPath("userData"), "candidate-reviews.json");
}

function regressionReviewsPath() {
  return path.join(app.getPath("userData"), "regression-reviews.json");
}

function currentRegressionReviewSource() {
  const root = path.join(__dirname, "..", "artifacts");
  for (const name of ["independent-review", "false-positive-review"]) {
    const directory = path.join(root, name);
    const manifestPath = path.join(directory, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (manifest.valid !== false) return { directory, manifestPath };
    } catch (error) {
      console.warn("忽略损坏的复核清单", manifestPath, error);
    }
  }
  return null;
}

function readRegressionReviewQueue() {
  const source = currentRegressionReviewSource();
  if (!source) return { total: 0, reviewed: 0, items: [] };
  try {
    const manifest = JSON.parse(fs.readFileSync(source.manifestPath, "utf8"));
    const reportKey = manifest.reportKey || manifest.sourceReportGeneratedAt || manifest.generatedAt;
    const reviews = readRegressionReviews(regressionReviewsPath()).filter((item) => item.reportKey === reportKey);
    const items = manifest.items.map((item) => {
      const review = reviews.find((entry) => entry.itemId === item.id);
      const clipPath = path.join(source.directory, item.clipPath);
      return { ...item, clipUrl: fs.existsSync(clipPath) ? mediaUrl(clipPath) : null, reviewStatus: review?.status, reviewReason: review?.reason, ballCorrection: review?.ballCorrection, reviewedAt: review?.updatedAt };
    });
    return { generatedAt: manifest.generatedAt, reportKey, kind: manifest.kind || "regression_false_positive", title: manifest.title || "真实回归误报复核", sourceGroup: manifest.sourceGroup, total: items.length, reviewed: items.filter((item) => item.reviewStatus).length, baseline: manifest.baseline, items };
  } catch (error) {
    console.warn("无法读取误报复核队列", error);
    return { total: 0, reviewed: 0, items: [] };
  }
}

function persistRegressionReview(review) {
  const saved = saveRegressionReview(regressionReviewsPath(), review);
  const source = currentRegressionReviewSource();
  if (!source) return saved;
  try {
    const manifest = JSON.parse(fs.readFileSync(source.manifestPath, "utf8"));
    const reportKey = manifest.reportKey || manifest.sourceReportGeneratedAt || manifest.generatedAt;
    if (manifest.kind === "independent_temporal" && reportKey === saved.reportKey) {
      const snapshot = readRegressionReviews(regressionReviewsPath()).filter((item) => item.reportKey === reportKey);
      const outputPath = path.join(source.directory, "reviews.json");
      const temporaryPath = `${outputPath}.tmp`;
      fs.writeFileSync(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      fs.renameSync(temporaryPath, outputPath);
    }
  } catch (error) {
    console.warn("无法写入独立复核快照", error);
  }
  return saved;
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

function publicAnalysisState(includeResult = false) {
  const task = taskController?.get();
  if (!task) return { ...defaultAnalysis };
  return {
    status: task.status,
    progress: task.progress,
    stepIndex: task.stepIndex,
    foundClips: task.foundClips,
    elapsedSeconds: task.elapsedSeconds,
    message: task.message,
    step: task.step || idleStep,
    steps: task.steps || [],
    taskId: task.id,
    taskType: task.type,
    retryable: ["failed", "cancelled"].includes(task.status),
    recoveryRequired: Boolean(task.recoveryRequired),
    processedVideoSeconds: Number.isFinite(task.processedVideoSeconds) ? task.processedVideoSeconds : 0,
    processingSpeed: Number.isFinite(task.processingSpeed) ? task.processingSpeed : 0,
    estimatedRemainingSeconds: Number.isFinite(task.estimatedRemainingSeconds) ? task.estimatedRemainingSeconds : 0,
    performanceMode: task.payload?.performanceMode || "均衡",
    requestedPerformanceMode: task.payload?.requestedPerformanceMode || task.payload?.performanceMode || "均衡",
    resourcePressure: task.resourcePressure || { level: "normal", reasons: [] },
    projectId: task.payload?.projectId || null,
    ...(includeResult ? { result: task.result } : {}),
  };
}

function taskResourcePath(task = taskController?.get()) {
  return task?.payload?.outputDirectory || task?.payload?.video?.path || task?.payload?.sourcePath || app.getPath("userData");
}

function currentResourcePressure(task = taskController?.get()) {
  const snapshot = resourceSnapshot({ targetPath: taskResourcePath(task), thermalState, memory: systemMemorySnapshot() });
  return { ...evaluateResourcePressure(snapshot), ...snapshot };
}

function systemMemorySnapshot() {
  const now = Date.now();
  if (cachedMemorySnapshot && now - cachedMemorySnapshotAt < 5000) return cachedMemorySnapshot;
  const totalGB = os.totalmem() / 1024 / 1024 / 1024;
  if (process.platform === "darwin") {
    try {
      const result = spawnSync("/usr/bin/memory_pressure", ["-Q"], { encoding: "utf8", timeout: 1500 });
      const availablePercent = parseMacMemoryPressure(result.stdout);
      if (availablePercent !== null) cachedMemorySnapshot = { freeMemoryGB: totalGB * availablePercent / 100, systemMemoryPercent: 100 - availablePercent, source: "macos-memory-pressure" };
    } catch { /* fall back to Node's cross-platform estimate */ }
  }
  if (!cachedMemorySnapshot) {
    const freeMemoryGB = os.freemem() / 1024 / 1024 / 1024;
    cachedMemorySnapshot = { freeMemoryGB, systemMemoryPercent: totalGB > 0 ? 100 - (freeMemoryGB / totalGB) * 100 : 0, source: "node-os" };
  }
  cachedMemorySnapshotAt = now;
  return cachedMemorySnapshot;
}

function stopResourceMonitor() {
  if (resourceMonitorTimer) clearInterval(resourceMonitorTimer);
  resourceMonitorTimer = null;
}

function checkActiveTaskResources() {
  const task = taskController?.get();
  if (!task || task.status !== "running") return;
  const pressure = currentResourcePressure(task);
  const previousLevel = task.resourcePressure?.level || "normal";
  if (pressure.level !== "normal" && Date.now() - lastCacheMaintenanceAt >= 60 * 60 * 1000) {
    cleanManagedCache(userDataPath());
    lastCacheMaintenanceAt = Date.now();
  }
  if (pressure.level === "warning") taskController.lowerActiveProcessPriority();
  if (pressure.level === "critical") {
    taskController.pause();
    stopSleepBlocker();
    taskController.update({ resourcePressure: pressure, resourcePaused: true, message: `为保护电脑，任务已安全暂停：${pressure.reasons.join("；")}` });
    stopResourceMonitor();
  } else if (pressure.level !== previousLevel) {
    taskController.update({ resourcePressure: pressure, message: pressure.level === "warning" ? `资源压力升高，已降低后台任务优先级：${pressure.reasons.join("；")}` : task.message });
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("analysis:progress", publicAnalysisState());
}

function collectResourceStats() {
  const metrics = app.getAppMetrics();
  const cpu = metrics.reduce((sum, metric) => sum + (metric.cpu?.percentCPUUsage || 0), 0);
  const memoryKB = metrics.reduce((sum, metric) => sum + (metric.memory?.workingSetSize || 0), 0);
  const gpu = app.getGPUFeatureStatus();
  const task = taskController?.get();
  const pressure = currentResourcePressure(task);
  return {
    cpuPercent: Math.round(cpu),
    appMemoryGB: Number((memoryKB / 1024 / 1024).toFixed(1)),
    systemMemoryPercent: Math.round(pressure.systemMemoryPercent),
    freeMemoryGB: Number(pressure.freeMemoryGB.toFixed(1)),
    memorySource: pressure.memorySource,
    diskFreeGB: pressure.diskFreeGB === null ? 0 : Number(pressure.diskFreeGB.toFixed(1)),
    processingSpeed: Number.isFinite(task?.processingSpeed) ? task.processingSpeed : 0,
    estimatedRemainingSeconds: Number.isFinite(task?.estimatedRemainingSeconds) ? task.estimatedRemainingSeconds : 0,
    gpuAcceleration: gpu.gpu_compositing === "enabled" || gpu.webgl === "enabled",
    gpuLabel: gpu.gpu_compositing === "enabled" ? "GPU 加速已启用" : "由系统管理",
    thermalState,
    pressureLevel: pressure.level,
    pressureReasons: pressure.reasons,
  };
}

function startResourceMonitor() {
  stopResourceMonitor();
  resourceMonitorTimer = setInterval(checkActiveTaskResources, 5000);
  resourceMonitorTimer.unref?.();
  checkActiveTaskResources();
}

function startSleepBlocker() {
  if (sleepBlockerId === null || !powerSaveBlocker.isStarted(sleepBlockerId)) sleepBlockerId = powerSaveBlocker.start("prevent-app-suspension");
}

function stopSleepBlocker() {
  if (sleepBlockerId !== null && powerSaveBlocker.isStarted(sleepBlockerId)) powerSaveBlocker.stop(sleepBlockerId);
  sleepBlockerId = null;
}

function notifyTask(title, body) {
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

function beginTask(type, payload, initial) {
  if (auxiliaryMediaOperation) throw new Error(`正在${auxiliaryMediaOperation}，请完成后再开始后台任务`);
  const task = taskController.create(type, payload, initial);
  startSleepBlocker();
  startResourceMonitor();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("analysis:progress", publicAnalysisState());
  return task;
}

async function runExclusiveMediaOperation(label, operation) {
  if (auxiliaryMediaOperation) throw new Error(`正在${auxiliaryMediaOperation}，请稍后再试`);
  if (["running", "paused"].includes(taskController?.get()?.status)) throw new Error("当前有后台任务正在运行，请完成或取消后再继续");
  auxiliaryMediaOperation = label;
  try {
    return await operation();
  } finally {
    auxiliaryMediaOperation = null;
  }
}

function updateTask(patch) {
  if (!taskController?.get()) return;
  taskController.update(patch);
  if (["completed", "cancelled", "failed"].includes(patch.status)) {
    stopSleepBlocker();
    stopResourceMonitor();
    if (patch.status === "completed") notifyTask("BasketCut 任务完成", patch.message || "后台任务已经完成");
    if (patch.status === "failed") notifyTask("BasketCut 任务失败", patch.message || "请打开应用查看错误信息");
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("analysis:progress", publicAnalysisState());
}

function secondsFromTimestamp(hours, minutes, seconds) {
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function formatTime(value) {
  const seconds = Math.max(0, Number(value) || 0);
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remainder.toFixed(1).padStart(4, "0")}`;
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
      const rotation = rectifyRotation(parseRotation(output));
      const { sampleAspectRatio, displayAspectRatio } = parseAspectRatios(output);
      resolve({
        duration: secondsFromTimestamp(durationMatch[1], durationMatch[2], durationMatch[3]),
        width: Number(sizeMatch[1]),
        height: Number(sizeMatch[2]),
        fps: fpsMatch ? Number(fpsMatch[1]) : 0,
        videoCodec: codecMatch[1].toLowerCase(),
        audioCodec: audioMatch?.[1]?.toLowerCase() || null,
        rotation,
        sampleAspectRatio,
        displayAspectRatio,
      });
    });
  });
}

function sampleVideoChunks(filePath, size, chunkSize = 65536) {
  const empty = { head: Buffer.alloc(0), mid: Buffer.alloc(0), tail: Buffer.alloc(0) };
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const safe = Math.max(0, Math.min(chunkSize, size));
      const midOffset = Math.max(0, Math.floor(size / 2) - Math.floor(safe / 2));
      const midLen = Math.min(safe, Math.max(0, size - midOffset));
      const tailOffset = Math.max(0, size - safe);
      const head = Buffer.alloc(safe); if (safe) fs.readSync(fd, head, 0, safe, 0);
      const mid = Buffer.alloc(midLen); if (midLen) fs.readSync(fd, mid, 0, midLen, midOffset);
      const tail = Buffer.alloc(safe); if (safe) fs.readSync(fd, tail, 0, safe, tailOffset);
      return { head, mid, tail };
    } finally { fs.closeSync(fd); }
  } catch { return empty; }
}

async function createVideoFile(filePath) {
  if (typeof filePath !== "string" || !filePath || !supportedVideoExtensions.has(path.extname(filePath).toLowerCase())) return null;
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return null;
  const media = await probeVideo(filePath);
  const fingerprint = crypto.createHash("sha256").update([stat.size, stat.mtimeMs, media.duration, media.width, media.height, media.fps, media.videoCodec, media.audioCodec].join(":")).digest("hex").slice(0, 24);
  const sampled = sampleVideoChunks(filePath, stat.size);
  const fingerprintV2 = contentFingerprintFromSamples({ size: stat.size, ...sampled });
  return {
    name: path.basename(filePath), path: filePath, url: mediaUrl(filePath),
    previewUrl: mediaUrl(filePath), previewPath: filePath, previewReady: media.videoCodec === "h264",
    thumbnailUrl: null,
    size: stat.size, mtimeMs: stat.mtimeMs, fingerprint, fingerprintV2, directory: path.dirname(filePath), ...media,
  };
}

function userDataPath() {
  return app.getPath("userData");
}

async function hydrateProject(project) {
  if (!project) return { project: null, video: null, sourceStatus: "empty" };
  if (!project.sourceVideo) return { project, video: null, sourceStatus: "empty" };
  const sourcePath = project.sourceVideo.path;
  if (!fs.existsSync(sourcePath)) return { project, video: null, sourceStatus: "missing" };
  try {
    const video = await createVideoFile(sourcePath);
    // 非破坏迁移：旧项目缺 v2 指纹/显示几何时，重新探测后惰性写回当前项目（不删旧指纹、不批量改其他项目）。
    // 历史复核（candidate-reviews.json）绝不在此自动合并；只能由未来的显式导入动作进入，且默认无训练资格（阻塞项 3）。
    const migrated = migrateProjectOnLoad(project, video);
    if (migrated !== project) project = saveProject(userDataPath(), migrated);
    return { project, video, sourceStatus: "available" };
  } catch (error) {
    return { project, video: null, sourceStatus: "unreadable", error: error.message };
  }
}

function taskSteps(kind) {
  if (kind === "preview") return [
    { id: "inspect", label: "正在读取并检查视频", detail: "读取时长、画面尺寸和编码格式" },
    { id: "preview", label: "正在准备流畅预览", detail: "转换为客户端兼容的 H.264 预览文件" },
    { id: "thumbnail", label: "正在生成素材缩略图", detail: "从视频画面中截取素材封面" },
    { id: "ready", label: "预览准备完成", detail: "原视频不会被修改" },
  ];
  if (kind === "detection") return [
    { id: "prepare", label: "正在准备整段分析", detail: "按性能模式配置本地解码和推理线程" },
    { id: "stream", label: "正在打开视频流", detail: "只读取篮筐附近区域，不修改原视频" },
    { id: "scan", label: "正在连续扫描篮筐区域", detail: "整段视频逐帧寻找运动候选并显示剩余时间" },
    { id: "tracking", label: "正在关联跨帧运动轨迹", detail: "把相邻运动候选连成篮球可能轨迹" },
    { id: "verifier", label: "正在核对轨迹规则分数", detail: "用可解释的穿筐特征记录第一层影子分数" },
    { id: "visual-verifier", label: "正在查看篮筐附近连续画面", detail: "视觉时序小模型记录第二层影子分数，不会自动删除候选" },
    { id: "summary", label: "正在整理待确认候选", detail: "候选仍全部保留，由用户逐条确认" },
    { id: "done", label: "整段检测完成", detail: "汇总扫描帧数、轨迹和待确认候选" },
  ];
  if (kind === "ball-tracking") return [
    { id: "mark", label: "已读取篮球标记", detail: "使用用户确认的关键帧和篮球位置" },
    { id: "nearby", label: "正在读取前后画面", detail: "分析标记前后约 2.5 秒的真实画面" },
    { id: "follow", label: "正在跟踪这颗篮球", detail: "结合局部模型、运动变化和跨帧位置" },
    { id: "verify", label: "正在核对穿筐轨迹", detail: "检查篮球是否真实穿过已确认篮筐" },
    { id: "visual-verifier", label: "正在查看篮筐附近连续画面", detail: "视觉时序小模型只记录影子分数，不会替用户确认" },
    { id: "ready", label: "篮球轨迹已整理", detail: "保留可见轨迹并更新待确认片段" },
  ];
  if (kind === "hoop-location") return [
    { id: "frames", label: "正在读取代表画面", detail: "从比赛不同时段抽取真实画面" },
    { id: "rim", label: "正在寻找篮圈结构", detail: "在本地分析篮圈颜色、形状和篮板边缘" },
    { id: "merge", label: "正在核对稳定位置", detail: "只保留多帧重复出现的一个或两个候选" },
    { id: "ready", label: "篮筐候选已整理", detail: "请在画面中确认、修改或改为手动框选" },
  ];
  return [
    { id: "clips", label: "正在生成选中的片段", detail: "按时间范围裁剪并统一视频格式" },
    { id: "publish", label: "正在写入导出文件", detail: "按所选模式合并成片或分别保存每个进球" },
    { id: "done", label: "导出完成", detail: "视频已经安全写入导出目录" },
  ];
}

async function runHoopLocalization(payload, existingTask = false) {
  const { video, projectId = null } = payload;
  if (!video?.path || !fs.existsSync(video.path)) throw new Error("原视频不存在或已被移动");
  const steps = taskSteps("hoop-location");
  const startedAt = Date.now();
  detectionCancelled = false;
  const taskPayload = { projectId, video: { path: video.path, name: video.name, duration: video.duration, width: video.width, height: video.height } };
  const initial = { status: "running", progress: 4, stepIndex: 0, message: "正在准备篮筐自动定位", step: steps[0], steps };
  if (existingTask) { startSleepBlocker(); updateTask(initial); } else beginTask("hoop-location", taskPayload, initial);
  try {
    const result = await locateHoops({
      ffmpegPath, videoPath: video.path, duration: video.duration,
      isCancelled: () => detectionCancelled,
      onProcess: (process) => process ? taskController.attachProcess(process) : taskController.detachProcess(),
      onProgress: ({ completed, total, time }) => {
        const ratio = completed / Math.max(1, total);
        const stepIndex = ratio < 0.45 ? 0 : ratio < 0.9 ? 1 : 2;
        updateTask({ progress: Math.round(6 + ratio * 84), stepIndex, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: `已分析 ${completed}/${total} 个代表画面，当前位于 ${clipTime(time)}`, step: steps[stepIndex] });
      },
    });
    if (projectId) {
      const currentProject = loadProject(userDataPath(), projectId);
      saveProject(userDataPath(), { ...currentProject, hoopCandidates: result.candidates });
    }
    taskController.complete(result);
    updateTask({ status: "completed", progress: 100, stepIndex: 3, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: result.candidates.length ? `找到 ${result.candidates.length} 个稳定篮筐候选，请用户确认` : "没有找到稳定篮筐候选，请改用手动框选", step: steps[3] });
    return result;
  } catch (error) {
    const cancelled = detectionCancelled || taskController?.get()?.status === "cancelled" || error.message === "篮筐定位任务已取消";
    if (!cancelled) taskController.fail(error);
    updateTask({ status: cancelled ? "cancelled" : "failed", message: error.message, step: { id: "failed", label: cancelled ? "篮筐定位已取消" : "篮筐定位失败", detail: "仍可直接使用手动框选篮筐" } });
    throw error;
  }
}

function clipTime(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(safe / 60);
  const remaining = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remaining.toFixed(1).padStart(4, "0")}`;
}

function persistCompletedCandidates(type, payload, result) {
  if (!payload?.projectId || !result) return;
  try {
    const project = loadProject(userDataPath(), payload.projectId);
    const source = type === "detection" ? "automatic" : type === "ball-tracking" ? "manual-ball" : null;
    if (!source) return;
    const reviews = project.candidateReviews || [];
    const videoIdentity = project.sourceVideo?.fingerprintV2 || project.sourceVideo?.fingerprint;
    const candidates = normalizeAutomaticCandidates(result.goalCandidates || [], project.sourceVideo?.duration || 0, { source, reviews, videoIdentity })
      .map((clip) => ({ ...clip, time: clipTime(clip.start) }));
    const clips = [...project.clips.filter((clip) => clip.source !== source), ...candidates].sort((a, b) => a.start - b.start);
    saveProject(userDataPath(), {
      ...project,
      clips,
      activeClipId: candidates[0]?.id ?? project.activeClipId,
      ...(type === "detection" ? { detectionResult: result } : { ballMark: payload.ballMark, ballTrackingResult: result }),
    });
    // M4：项目写回成功后再落检测记录。顺序很重要——记录只描述「已经确认写进项目」的这一批候选，
    // 反过来先写记录后写项目会出现「有记录但候选没落地」的孤儿归属。
    // 记录写入失败只告警，绝不影响主流程：宁可少一条归属，也不能让刚跑完的识别结果丢掉。
    try {
      persistDetectionRecord({
        projectId: payload.projectId,
        payload,
        result,
        source,
        videoIdentity,
        legacyFingerprint: project.sourceVideo?.fingerprint ?? null,
        normalizedCandidates: candidates,
      });
    } catch (error) {
      console.warn("无法写入检测记录", error);
    }
  } catch (error) {
    console.warn("无法把后台任务结果写回项目", error);
  }
}

/**
 * 为一次完整识别落一份不可变检测记录。
 * 只在检测成功完成后调用；同一 runId 重复写入会被存储层拒绝（不覆盖旧批次）。
 */
function persistDetectionRecord({ projectId, payload, result, source, videoIdentity, legacyFingerprint, normalizedCandidates }) {
  const runId = payload?.detectionRunId ?? result?.runId ?? null;
  if (!runId) return null;
  const record = buildDetectionRecord({
    runId,
    projectId,
    videoIdentity,
    legacyVideoFingerprint: legacyFingerprint,
    source,
    algorithm: result?.model?.algorithm ?? null,
    config: {
      performanceMode: payload?.performanceMode ?? null,
      requestedPerformanceMode: payload?.requestedPerformanceMode ?? null,
      video: payload?.video ? { width: payload.video.width, height: payload.video.height, duration: payload.video.duration, fps: payload.video.fps } : null,
      hoopRegion: payload?.hoopRegion ?? null,
      sampleFps: result?.model?.sampleFps ?? null,
    },
    // 稳定候选 ID 是项目归一化阶段生成的；必须与原始检测证据合并后再冻结，
    // 否则记录只能追溯到批次，无法验证具体候选是否属于该批次。
    candidates: candidatesForDetectionRecord(result?.goalCandidates ?? [], normalizedCandidates ?? []),
    summary: result?.summary ?? null,
  });
  const outcome = writeDetectionRecord(userDataPath(), projectId, record);
  return outcome.ok ? record : null;
}

function runThumbnailFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, args, { windowsHide: true });
    let errorOutput = "";
    process.stderr.on("data", (chunk) => { errorOutput += chunk.toString(); });
    process.on("error", reject);
    process.on("close", (code) => code === 0 ? resolve() : reject(new Error(errorOutput.trim().split("\n").slice(-2).join(" ") || `FFmpeg 退出码 ${code}`)));
  });
}

async function generateClipThumbnails(projectId) {
  const project = loadProject(userDataPath(), projectId);
  const sourcePath = project.sourceVideo?.path;
  if (!sourcePath || !fs.existsSync(sourcePath)) return project.clips.map((clip) => ({ clipId: clip.id, thumbnailUrl: null }));
  const stat = fs.statSync(sourcePath);
  const sourceKey = crypto.createHash("sha1").update(`${sourcePath}:${stat.size}:${stat.mtimeMs}`).digest("hex").slice(0, 16);
  const directory = path.join(userDataPath(), "cache", "candidate-thumbnails", sourceKey);
  fs.mkdirSync(directory, { recursive: true });
  const results = [];
  for (const clip of project.clips) {
    const captureAt = Math.max(0, Math.min(project.sourceVideo.duration, clip.thumbnailTime ?? clip.eventTime ?? clip.start + Math.min(clip.duration / 2, 2)));
    const clipKey = crypto.createHash("sha1").update(`${String(clip.id)}:${captureAt.toFixed(3)}`).digest("hex").slice(0, 16);
    const outputPath = path.join(directory, `${clipKey}.jpg`);
    try {
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
        await runThumbnailFfmpeg(["-y", "-hide_banner", "-ss", String(captureAt), "-i", sourcePath, "-frames:v", "1", "-vf", "scale=240:-2", "-q:v", "3", outputPath]);
      }
      results.push({ clipId: clip.id, thumbnailUrl: `data:image/jpeg;base64,${fs.readFileSync(outputPath).toString("base64")}` });
    } catch (error) {
      console.warn(`无法生成片段缩略图 ${String(clip.id)}`, error);
      results.push({ clipId: clip.id, thumbnailUrl: null });
    }
  }
  return results;
}

async function trackMarkedBall(payload, existingTask = false) {
  const { video, hoopRegion, ballMark, projectId = null, detectionRunId = null } = payload;
  if (!video?.path || !fs.existsSync(video.path)) throw new Error("原视频不存在或已被移动");
  if (!hoopRegion || !ballMark) throw new Error("请先确认篮筐区域并标记篮球");
  const steps = taskSteps("ball-tracking");
  const startedAt = Date.now();
  detectionCancelled = false;
  // M4：手动篮球跟踪同样是一个独立批次，恢复/重试沿用原 runId。
  const runId = resolveRunId(detectionRunId);
  const taskPayload = { projectId, video: { path: video.path, name: video.name, width: video.width, height: video.height, duration: video.duration, fps: video.fps, videoCodec: video.videoCodec, audioCodec: video.audioCodec }, hoopRegion, ballMark, detectionRunId: runId };
  const initial = { status: "running", progress: 4, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, message: `已在 ${ballMark.time.toFixed(1)} 秒读取篮球标记`, step: steps[0], steps };
  if (existingTask) { startSleepBlocker(); updateTask(initial); } else beginTask("ball-tracking", taskPayload, initial);
  try {
    const result = await runManualBallTracking({
      ffmpegPath, videoPath: video.path, width: video.width, height: video.height, duration: video.duration,
      hoopRegion, ballMark,
      isCancelled: () => detectionCancelled,
      onProcess: (process) => { taskController.attachProcess(process); },
      onProgress: (progress) => {
        if (progress.phase === "visual-verifier") {
          const completed = progress.completed || 0;
          const total = progress.total || 1;
          updateTask({ status: "running", progress: Math.round(94 + (completed / total) * 5), stepIndex: 4, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: progress.total ? `视觉时序小模型正在复核候选 ${Math.min(completed + 1, progress.total)}/${progress.total}，只记录影子分数` : "本次没有穿筐候选需要视觉复核", step: steps[4] });
          return;
        }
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
    taskController.detachProcess();
    const goalCount = result.goalCandidates.length;
    const message = goalCount > 0
      ? `篮球标记已关联 ${result.summary.trackedFrames} 帧轨迹，并确认 ${goalCount} 个待确认穿筐事件`
      : `篮球标记已关联 ${result.summary.trackedFrames} 帧轨迹，本次未形成完整穿筐证据`;
    // M4：手动篮球跟踪是另一套无权重规则 ＋ 事件/时序评分，归属同样在检测执行时冻结后进项目。
    const enrichedResult = {
      ...result,
      runId,
      model: { ...(result?.model ?? {}), algorithm: describeAlgorithm({ performanceMode: null, detector: { kind: "manual-ball-tracking", ruleVersion: MANUAL_BALL_RULE_VERSION }, eventScorerExecuted: true, temporalScorerExecuted: true }) },
    };
    persistCompletedCandidates("ball-tracking", taskPayload, enrichedResult);
    taskController.complete(enrichedResult);
    updateTask({ status: "completed", progress: 100, stepIndex: 5, foundClips: goalCount, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message, step: steps[5] });
    return enrichedResult;
  } catch (error) {
    taskController.detachProcess();
    const cancelled = detectionCancelled || error.message === "检测任务已取消";
    if (!cancelled) taskController.fail(error);
    updateTask({ status: cancelled ? "cancelled" : "failed", message: error.message, step: { id: cancelled ? "cancelled" : "failed", label: cancelled ? "篮球跟踪已取消" : "篮球跟踪失败", detail: cancelled ? "可以重新选择关键帧继续" : "请重新标记清晰可见的篮球" } });
    throw error;
  }
}

async function runLocalDetection(payload, existingTask = false) {
  const { video, hoopRegion, projectId = null, performanceMode = "均衡", detectionRunId = null } = payload;
  if (!video?.path || !fs.existsSync(video.path)) throw new Error("原视频不存在或已被移动");
  const steps = taskSteps("detection");
  const startedAt = Date.now();
  detectionCancelled = false;
  const startupPressure = currentResourcePressure({ payload: { video } });
  if (startupPressure.level === "critical") throw new Error(`当前资源不足，无法开始分析：${startupPressure.reasons.join("；")}`);
  const effectiveMode = protectedPerformanceMode(performanceMode, startupPressure.level);
  const settings = performanceSettings(effectiveMode);
  // M4 批次身份：暂停后恢复、失败重试、进程重启续跑都沿用 payload 里的原 runId（同一批次）；
  // 用户重新点「开始分析」时 payload 不带 runId，这里生成新批次。
  const runId = resolveRunId(detectionRunId);
  const taskPayload = { projectId, requestedPerformanceMode: performanceMode, performanceMode: settings.mode, video: { path: video.path, name: video.name, width: video.width, height: video.height, duration: video.duration, fps: video.fps, videoCodec: video.videoCodec, audioCodec: video.audioCodec }, hoopRegion, detectionRunId: runId };
  const initial = { status: "running", progress: 2, stepIndex: 0, foundClips: 0, elapsedSeconds: 0, processedVideoSeconds: 0, processingSpeed: 0, estimatedRemainingSeconds: 0, resourcePressure: startupPressure, message: startupPressure.level === "warning" ? `资源压力较高，已从${performanceMode}自动调整为${settings.mode}` : `正在按${settings.mode}准备整段扫描`, step: steps[0], steps };
  if (existingTask) { startSleepBlocker(); updateTask(initial); } else beginTask("detection", taskPayload, initial);
  try {
    const result = await runFullVideoDetection({
      ffmpegPath,
      videoPath: video.path,
      width: video.width,
      height: video.height,
      duration: video.duration,
      hoopRegion,
      performanceMode: settings.mode,
      runId,
      isCancelled: () => detectionCancelled,
      onProcess: (process) => { taskController.attachProcess(process); },
      onProgress: (progress) => {
        if (progress.phase === "full-scan") {
          const elapsedSeconds = Math.max(0.5, (Date.now() - startedAt) / 1000);
          const processedVideoSeconds = Math.max(0, progress.time || 0);
          const processingSpeed = processedVideoSeconds / elapsedSeconds;
          const ratio = Math.min(1, progress.completed / Math.max(1, progress.total));
          updateTask({
            status: "running",
            progress: Math.round(5 + ratio * 78),
            stepIndex: ratio > 0 ? 2 : 1,
            elapsedSeconds: Math.round(elapsedSeconds),
            processedVideoSeconds: Number(processedVideoSeconds.toFixed(1)),
            processingSpeed: Number(processingSpeed.toFixed(2)),
            estimatedRemainingSeconds: Number((Math.max(0, video.duration - processedVideoSeconds) / Math.max(processingSpeed, 0.01)).toFixed(0)),
            message: `正在连续扫描 ${formatTime(processedVideoSeconds)} / ${formatTime(video.duration)}，速度 ${processingSpeed.toFixed(1)}x`,
            step: steps[ratio > 0 ? 2 : 1],
          });
          return;
        }
        if (progress.phase === "tracking") {
          updateTask({ progress: 84, stepIndex: 3, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), processedVideoSeconds: video.duration, message: "正在关联整段扫描中的运动候选", step: steps[3] });
          return;
        }
        if (progress.phase === "event-verifier") {
          updateTask({ progress: 86, stepIndex: 4, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), processedVideoSeconds: video.duration, message: `正在为 ${progress.completed} 个候选记录轨迹规则影子分数`, step: steps[4] });
          return;
        }
        if (progress.phase === "visual-verifier") {
          const completed = progress.completed || 0;
          const total = progress.total || 1;
          const elapsedSeconds = Math.max(0.5, (Date.now() - startedAt) / 1000);
          const verifierSpeed = completed / elapsedSeconds;
          updateTask({ progress: Math.round(88 + (completed / total) * 10), stepIndex: 5, elapsedSeconds: Math.round(elapsedSeconds), processedVideoSeconds: video.duration, estimatedRemainingSeconds: progress.total ? Math.round((total - completed) / Math.max(verifierSpeed, 0.01)) : 0, message: progress.total ? `视觉时序小模型正在查看候选 ${Math.min(completed + 1, progress.total)}/${progress.total} 的篮筐连续画面` : "本次没有穿筐候选需要视觉复核", step: steps[5] });
          return;
        }
      },
    });
    taskController.detachProcess();
    const { ballDetections, personDetections, sampledFrames, evidenceFrames, trackCount, stableTrackCount } = result.summary;
    const goalCount = result.goalCandidates.length;
    updateTask({ status: "running", progress: 99, stepIndex: 6, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), processedVideoSeconds: video.duration, estimatedRemainingSeconds: 0, message: `正在整理 ${goalCount} 个待确认候选`, step: steps[6] });
    const message = ballDetections > 0
      ? `完成整段 ${sampledFrames} 帧扫描和 ${evidenceFrames} 帧运动证据：${trackCount} 条轨迹、${stableTrackCount} 条稳定轨迹、${goalCount} 个待确认穿筐事件`
      : `完成整段 ${sampledFrames} 帧扫描，未发现篮球运动候选；累计 ${personDetections} 次球员框`;
    persistCompletedCandidates("detection", taskPayload, result);
    taskController.complete(result);
    updateTask({ status: "completed", progress: 100, stepIndex: 7, foundClips: goalCount, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), processedVideoSeconds: video.duration, estimatedRemainingSeconds: 0, message, step: steps[7] });
    return result;
  } catch (error) {
    taskController.detachProcess();
    const cancelled = detectionCancelled || error.message === "检测任务已取消";
    if (!cancelled) taskController.fail(error);
    updateTask({ status: cancelled ? "cancelled" : "failed", message: error.message, step: { id: cancelled ? "cancelled" : "failed", label: cancelled ? "检测任务已取消" : "本地检测失败", detail: cancelled ? "未完成的抽样画面不会保留" : "请检查模型文件和视频格式" } });
    throw error;
  }
}

function runFfmpeg(args, duration, onProgress) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, args, { windowsHide: true });
    taskController?.attachProcess(process);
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
      taskController?.detachProcess(process);
      if (code === 0) resolve();
      else if (signal || taskController?.get()?.status === "cancelled") reject(new Error("任务已取消"));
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

async function preparePreview(video, existingTask = false) {
  const steps = taskSteps("preview");
  const startedAt = Date.now();
  const initial = { status: "running", progress: 4, stepIndex: 0, message: `正在检查 ${video.name}`, step: steps[0], steps };
  const taskPayload = { video: { path: video.path, name: video.name, width: video.width, height: video.height, duration: video.duration, fps: video.fps, videoCodec: video.videoCodec, audioCodec: video.audioCodec, previewPath: video.path, previewUrl: mediaUrl(video.path) } };
  if (existingTask) { startSleepBlocker(); updateTask(initial); } else beginTask("preview", taskPayload, initial);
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
    const result = { ...prepared, thumbnailUrl };
    taskController.complete({ previewPath: result.previewPath });
    updateTask({ status: "completed", progress: 100, stepIndex: 3, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: "预览和素材缩略图已经准备完成", step: steps[3] });
    return result;
  } catch (error) {
    if (taskController?.get()?.status !== "cancelled") taskController.fail(error);
    updateTask({ status: "failed", message: error.message, step: { id: "failed", label: "预览准备失败", detail: "请检查视频文件或稍后重试" } });
    throw error;
  }
}

function concatLine(filePath) { return `file '${filePath.replaceAll("'", "'\\''")}'`; }

function validateExportRequest(payload) {
  let project = null;
  if (payload?.projectId) {
    project = loadProject(userDataPath(), payload.projectId);
    if (!project.sourceVideo || project.sourceVideo.path !== payload.sourcePath) throw new Error("导出原视频与当前项目不一致");
  }
  const request = normalizeExportRequest({ ...payload, baseName: payload?.baseName || project?.name || "BasketCut" }, project?.sourceVideo?.duration || 0);
  if (project && !project.sourceVideo?.audioCodec) request.includeAudio = false;
  if (!fs.existsSync(request.sourcePath) || !fs.statSync(request.sourcePath).isFile()) throw new Error("原视频不存在或已被移动");
  if (!fs.existsSync(request.outputDirectory) || !fs.statSync(request.outputDirectory).isDirectory()) throw new Error("导出目录不可用");
  return { request, project };
}

function exportPreviewCachePath(request) {
  const clip = request.clips[0];
  const stat = fs.statSync(request.sourcePath);
  const cacheDirectory = path.join(userDataPath(), "cache", "export-previews");
  fs.mkdirSync(cacheDirectory, { recursive: true });
  const key = crypto.createHash("sha1").update(`${request.sourcePath}:${stat.size}:${stat.mtimeMs}:${clip.start}:${clip.duration}`).digest("hex").slice(0, 20);
  return path.join(cacheDirectory, `${key}.mp4`);
}

async function preflightExport(payload) {
  if (["running", "paused"].includes(taskController?.get()?.status)) throw new Error("当前有后台任务正在运行，请完成或取消后再准备导出");
  const { request, project } = validateExportRequest(payload);
  const plan = buildOutputPlan(request, fs.existsSync);
  const previewPath = exportPreviewCachePath(request);
  if (!fs.existsSync(previewPath) || fs.statSync(previewPath).size === 0) {
    const clip = request.clips[0];
    await runThumbnailFfmpeg([
      "-y", "-hide_banner", "-ss", String(clip.start), "-t", String(Math.min(3, clip.duration)), "-i", request.sourcePath,
      "-map", "0:v:0", "-vf", "scale=-2:'min(360,ih)'", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p", "-movflags", "+faststart", previewPath,
    ]);
  }
  const totalDuration = request.clips.reduce((sum, clip) => sum + clip.duration, 0);
  return {
    clipCount: request.clips.length,
    totalDuration,
    estimatedBytes: estimateExportBytes({ clips: request.clips, quality: request.quality, includeAudio: request.includeAudio, width: project?.sourceVideo?.width, height: project?.sourceVideo?.height, fps: project?.sourceVideo?.fps }),
    proposedPaths: plan.proposedPaths,
    conflicts: plan.conflicts,
    previewUrl: mediaUrl(previewPath),
  };
}

function publishExportFile(temporaryPath, outputPath) {
  fs.renameSync(temporaryPath, outputPath);
}

async function exportClips(payload, existingTask = false) {
  const { request } = validateExportRequest(payload);
  const { sourcePath, clips, outputDirectory, quality, includeAudio, mode, projectId } = request;
  const generatedPlan = buildOutputPlan(request, fs.existsSync);
  const expectedOutputCount = request.mode === "combined" ? 1 : request.clips.length;
  const resolvedOutputPaths = Array.isArray(payload?.resolvedOutputPaths)
    && payload.resolvedOutputPaths.length === expectedOutputCount
    && payload.resolvedOutputPaths.every((filePath) => typeof filePath === "string" && path.isAbsolute(filePath) && path.dirname(filePath) === outputDirectory)
    ? payload.resolvedOutputPaths
    : generatedPlan.outputPaths;
  const plan = { ...generatedPlan, outputPaths: resolvedOutputPaths };
  const steps = taskSteps("export");
  const startedAt = Date.now();
  let tempDirectory = null;
  const partPaths = [];
  const initial = { status: "running", progress: 1, stepIndex: 0, message: `准备生成 ${clips.length} 个片段`, step: steps[0], steps };
  const taskPayload = { ...request, resolvedOutputPaths: plan.outputPaths };
  if (existingTask && taskController?.get()?.tempDirectory) cleanExportTempDirectory(taskController.get().tempDirectory, outputDirectory);
  if (existingTask) { startSleepBlocker(); updateTask(initial); } else beginTask("export", taskPayload, initial);
  try {
    tempDirectory = fs.mkdtempSync(path.join(outputDirectory, ".basketcut-export-"));
    updateTask({ tempDirectory });
    for (let index = 0; index < clips.length; index += 1) {
      if (taskController?.get()?.status === "cancelled") throw new Error("任务已取消");
      const clip = clips[index];
      const outputPath = path.join(tempDirectory, `part-${String(index + 1).padStart(3, "0")}.mp4`);
      const { args, duration } = buildClipTranscodeArgs({ sourcePath, outputPath, clip, quality, includeAudio });
      await runFfmpeg(args, duration, (value) => updateTask({ progress: Math.round(2 + ((index + value / 100) / clips.length) * (mode === "combined" ? 82 : 94)), elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: `正在生成第 ${index + 1}/${clips.length} 个片段` }));
      if (taskController?.get()?.status === "cancelled") throw new Error("任务已取消");
      if (mode === "individual") {
        publishExportFile(outputPath, plan.outputPaths[index]);
        partPaths.push(plan.outputPaths[index]);
        updateTask({ result: { mode, outputPaths: [...partPaths] }, message: `已完成 ${index + 1}/${clips.length} 个独立视频` });
      } else partPaths.push(outputPath);
    }
    updateTask({ progress: mode === "combined" ? 88 : 97, stepIndex: 1, message: mode === "combined" ? "正在合并片段并安全写入成片" : "正在完成独立视频导出", step: steps[1] });
    let outputPaths = partPaths;
    if (mode === "combined") {
      if (taskController?.get()?.status === "cancelled") throw new Error("任务已取消");
      const listPath = path.join(tempDirectory, "concat.txt");
      fs.writeFileSync(listPath, partPaths.map(concatLine).join("\n"), "utf8");
      const readyPath = path.join(tempDirectory, "combined-ready.mp4");
      await runFfmpeg(["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", readyPath], clips.reduce((sum, clip) => sum + Number(clip.duration), 0), (value) => updateTask({ progress: Math.round(88 + value * 0.09) }));
      publishExportFile(readyPath, plan.outputPaths[0]);
      outputPaths = plan.outputPaths;
    }
    const result = { mode, outputPath: outputPaths[0], outputPaths, urls: outputPaths.map(mediaUrl) };
    taskController.complete(result);
    updateTask({ status: "completed", progress: 100, stepIndex: 2, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), message: mode === "combined" ? `成片已导出到 ${outputPaths[0]}` : `${outputPaths.length} 个进球视频已导出完成`, step: steps[2] });
    return result;
  } catch (error) {
    const cancelled = taskController?.get()?.status === "cancelled";
    if (!cancelled) taskController.fail(error);
    updateTask({ status: cancelled ? "cancelled" : "failed", message: error.message, step: { id: "failed", label: "导出未完成", detail: "可以检查目录空间后重试" } });
    throw error;
  } finally {
    if (tempDirectory) cleanExportTempDirectory(tempDirectory, outputDirectory);
    if (taskController?.get()) taskController.update({ tempDirectory: null });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({ width: 1480, height: 980, minWidth: 1180, minHeight: 760, title: qaUserDataPath ? "BasketCut QA" : "BasketCut", backgroundColor: "#0c111a", titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 20 }, webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  if (app.isPackaged) mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  else mainWindow.loadURL(qaDevServerUrl);
  mainWindow.on("closed", () => { mainWindow = null; });
}

async function executePersistedTask(task) {
  if (!task) return null;
  startSleepBlocker();
  startResourceMonitor();
  if (task.type === "preview") return preparePreview(task.payload.video, true);
  if (task.type === "detection") return runLocalDetection(task.payload, true);
  if (task.type === "ball-tracking") return trackMarkedBall(task.payload, true);
  if (task.type === "hoop-location") return runHoopLocalization(task.payload, true);
  if (task.type === "export") return exportClips(task.payload, true);
  throw new Error("无法恢复未知任务");
}

function resumeTask() {
  const pressure = currentResourcePressure();
  if (pressure.level === "critical") {
    taskController?.update({ resourcePressure: pressure, resourcePaused: true, message: `资源仍不足，暂时无法继续：${pressure.reasons.join("；")}` });
    return publicAnalysisState();
  }
  const resumed = taskController.resume();
  if (!resumed?.restartRequired) {
    if (resumed?.task?.status === "running") { startSleepBlocker(); startResourceMonitor(); }
    updateTask({});
    return publicAnalysisState();
  }
  const restarted = taskController.restartFromSafeCheckpoint();
  if (restarted) void executePersistedTask(restarted).catch(() => {});
  return publicAnalysisState();
}

function retryTask() {
  const pressure = currentResourcePressure();
  if (pressure.level === "critical") {
    taskController?.update({ resourcePressure: pressure, message: `资源不足，暂时无法重试：${pressure.reasons.join("；")}` });
    return publicAnalysisState();
  }
  const retry = taskController.beginRetry();
  if (retry) {
    void executePersistedTask(retry).catch(() => {});
  }
  return publicAnalysisState();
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
ipcMain.handle("hoop:locate", (_event, payload) => runHoopLocalization(payload));
ipcMain.handle("reviews:list", (_event, videoPath) => typeof videoPath === "string" ? readCandidateReviews(candidateReviewsPath()).filter((item) => item.videoPath === videoPath) : []);
ipcMain.handle("reviews:save", (_event, review) => saveCandidateReview(candidateReviewsPath(), review));
ipcMain.handle("regression-reviews:list", () => readRegressionReviewQueue());
ipcMain.handle("regression-reviews:save", (_event, review) => persistRegressionReview(review));
ipcMain.handle("feedback:submit", (_event, payload) => {
  if (!payload || typeof payload.projectId !== "string") throw new Error("无效的反馈项目");
  const userData = userDataPath();
  // M4：归属解析是纯函数，记录查找器在这里注入真实实现，便于用测试覆盖同一段逻辑。
  const withProvenance = resolveFeedbackProvenance(payload, { findRecord: (runId) => readDetectionRecord(userData, payload.projectId, runId) });
  return writeFeedbackSnapshot(userData, payload.projectId, withProvenance);
});
ipcMain.handle("feedback:list", (_event, projectId) => typeof projectId === "string" ? readFeedbackSnapshots(userDataPath(), projectId) : []);
// 不解构：renderer 传 undefined/null 时解构会直接抛 TypeError，主进程不该被脏参数打崩。
ipcMain.handle("feedback:delete", (_event, payload) => typeof payload?.projectId === "string" && typeof payload?.id === "string" ? deleteFeedbackSnapshot(userDataPath(), payload.projectId, payload.id) : false);
ipcMain.handle("projects:load-current", async () => {
  try {
    return await hydrateProject(loadCurrentProject(userDataPath()));
  } catch (error) {
    return { project: null, video: null, sourceStatus: "error", error: error.message };
  }
});
ipcMain.handle("projects:create", async (_event, video) => {
  const project = saveProject(userDataPath(), createProjectState(video));
  return hydrateProject(project);
});
ipcMain.handle("projects:save", (_event, project) => saveProject(userDataPath(), project));
ipcMain.handle("clips:automatic-ranges", (_event, { candidates, videoDuration, source, reviews, videoIdentity }) => normalizeAutomaticCandidates(candidates, videoDuration, { source, reviews, videoIdentity }).map((clip) => ({ ...clip, time: clipTime(clip.start) })));
ipcMain.handle("clips:plan-range-change", (_event, { clips, clipId, nextRange, videoDuration, options }) => planClipRangeChange(clips, clipId, nextRange, videoDuration, options));
ipcMain.handle("projects:choose-replacement", async (_event, projectId) => {
  const project = loadProject(userDataPath(), projectId);
  if (!project.sourceVideo) throw new Error("当前项目没有需要重新定位的视频");
  const result = await dialog.showOpenDialog({
    title: "重新定位项目原视频",
    defaultPath: path.dirname(project.sourceVideo.path),
    properties: ["openFile"],
    filters: [{ name: "视频文件", extensions: ["mp4", "mov", "m4v", "avi", "mkv", "webm"] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const video = await createVideoFile(result.filePaths[0]);
  return { video, comparison: compareVideoReferences(project.sourceVideo, video) };
});
ipcMain.handle("projects:confirm-replacement", async (_event, { projectId, videoPath, allowMismatch }) => {
  if (typeof videoPath !== "string" || !path.isAbsolute(videoPath)) throw new Error("无效的替代视频路径");
  const video = await createVideoFile(videoPath);
  const result = replaceProjectVideo(userDataPath(), projectId, video, Boolean(allowMismatch));
  if (!result.saved) return { ...result, video, sourceStatus: "confirmation-required" };
  return hydrateProject(result.project);
});
ipcMain.handle("projects:clear-video", async (_event, projectId) => hydrateProject(clearProjectVideo(userDataPath(), projectId)));
ipcMain.handle("clips:thumbnails", (_event, projectId) => runExclusiveMediaOperation("生成候选缩略图", () => generateClipThumbnails(projectId)));
ipcMain.handle("export:preflight", (_event, payload) => runExclusiveMediaOperation("准备导出预览", () => preflightExport(payload)));
ipcMain.handle("export:clips", (_event, payload) => exportClips(payload));
ipcMain.handle("export:select-directory", async () => {
  const result = await dialog.showOpenDialog({ title: "选择导出目录", properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : result.filePaths[0] ?? null;
});
ipcMain.handle("analysis:get-state", () => publicAnalysisState(true));
ipcMain.handle("analysis:start", () => publicAnalysisState());
ipcMain.handle("analysis:pause", () => { const task = taskController.pause(); if (task?.status === "paused") stopSleepBlocker(); updateTask({}); return publicAnalysisState(); });
ipcMain.handle("analysis:resume", () => resumeTask());
ipcMain.handle("analysis:cancel", () => { detectionCancelled = true; taskController.cancel(); stopSleepBlocker(); updateTask({}); return publicAnalysisState(); });
ipcMain.handle("analysis:retry", () => retryTask());
ipcMain.handle("system:resources", async () => collectResourceStats());
ipcMain.handle("system:export-diagnostics", async () => {
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: "info",
    buttons: ["继续导出", "取消"],
    defaultId: 0,
    cancelId: 1,
    title: "导出诊断记录",
    message: "诊断记录不包含视频画面或音频",
    detail: "为帮助定位问题，记录可能包含视频文件名、本地路径、导出目录、任务状态和电脑资源信息。",
  });
  if (confirmation.response !== 0) return null;
  const date = new Date().toISOString().slice(0, 10);
  const destination = await dialog.showSaveDialog(mainWindow, {
    title: "保存 BasketCut 诊断记录",
    defaultPath: path.join(app.getPath("documents"), `BasketCut-诊断记录-${date}.json`),
    filters: [{ name: "JSON 诊断记录", extensions: ["json"] }],
  });
  if (destination.canceled || !destination.filePath) return null;
  const report = createDiagnosticReport({
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    resources: collectResourceStats(),
    task: taskController?.get(),
    cache: managedCacheSummary(userDataPath()),
  });
  return writeDiagnosticReport(destination.filePath, report);
});

app.whenReady().then(() => {
  powerMonitor.on("thermal-state-change", (_event, details) => {
    thermalState = details?.state || "unknown";
    checkActiveTaskResources();
  });
  taskController = createTaskController(userDataPath());
  taskController.recoverAfterRestart();
  const recoveredTask = taskController.get();
  if (recoveredTask?.tempDirectory && recoveredTask?.payload?.outputDirectory) {
    cleanExportTempDirectory(recoveredTask.tempDirectory, recoveredTask.payload.outputDirectory);
    taskController.update({ tempDirectory: null });
  }
  cleanManagedCache(userDataPath());
  lastCacheMaintenanceAt = Date.now();
  protocol.handle("basketcut-media", mediaResponse);
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
