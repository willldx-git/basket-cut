const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function diagnosticTaskSnapshot(task) {
  if (!task) return null;
  const payload = task.payload || {};
  return {
    id: task.id,
    type: task.type,
    status: task.status,
    progress: task.progress,
    message: task.message,
    error: task.error,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    performanceMode: payload.performanceMode,
    sourceFileName: payload.video?.name || (payload.sourcePath ? path.basename(payload.sourcePath) : null),
    sourcePath: payload.video?.path || payload.sourcePath || null,
    outputDirectory: payload.outputDirectory || null,
    resourcePressure: task.resourcePressure || null,
  };
}

function createDiagnosticReport({ appVersion, platform, arch, release, resources, task, cache, generatedAt = new Date().toISOString() }) {
  return {
    schemaVersion: 1,
    generatedAt,
    privacyNotice: "不包含视频画面、音频、识别帧或候选片段；可能包含用户确认导出的文件名和本地路径。",
    application: { name: "BasketCut", version: appVersion },
    system: { platform, arch, release },
    resources,
    task: diagnosticTaskSnapshot(task),
    cache,
  };
}

function writeDiagnosticReport(filePath, report) {
  if (!path.isAbsolute(filePath)) throw new Error("诊断记录必须保存到绝对路径");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
  }
  return filePath;
}

module.exports = { diagnosticTaskSnapshot, createDiagnosticReport, writeDiagnosticReport };
