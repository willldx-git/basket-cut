const { app, BrowserWindow, dialog, ipcMain } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { pathToFileURL } = require("node:url");

let mainWindow = null;
const defaultAnalysis = {
  status: "idle",
  progress: 0,
  stepIndex: 0,
  foundClips: 0,
  elapsedSeconds: 0,
  message: "暂无进行中的任务",
};

let analysisState = { ...defaultAnalysis };

function publicAnalysisState() {
  return {
    ...analysisState,
    step: { id: "idle", label: "暂无进行中的任务", detail: "导入视频后，真实分析步骤会显示在这里" },
    steps: [],
  };
}

function broadcastAnalysis() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("analysis:progress", publicAnalysisState());
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 980,
    minWidth: 1180,
    minHeight: 760,
    title: "BasketCut",
    backgroundColor: "#0c111a",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 20 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  } else {
    mainWindow.loadURL("http://127.0.0.1:5173");
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle("video:select", async () => {
  const result = await dialog.showOpenDialog({
    title: "选择篮球比赛视频",
    properties: ["openFile"],
    filters: [
      { name: "视频文件", extensions: ["mp4", "mov", "m4v", "avi", "mkv", "webm"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const filePath = result.filePaths[0];
  const stat = fs.statSync(filePath);
  return {
    name: path.basename(filePath),
    path: filePath,
    url: pathToFileURL(filePath).href,
    size: stat.size,
    directory: path.dirname(filePath),
  };
});

ipcMain.handle("export:select-directory", async () => {
  const result = await dialog.showOpenDialog({
    title: "选择导出目录",
    properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle("analysis:get-state", () => publicAnalysisState());
ipcMain.handle("analysis:start", () => {
  analysisState = { ...defaultAnalysis, message: "真实分析引擎尚未接入" };
  broadcastAnalysis();
  return publicAnalysisState();
});
ipcMain.handle("analysis:pause", () => {
  return publicAnalysisState();
});
ipcMain.handle("analysis:resume", () => {
  return publicAnalysisState();
});
ipcMain.handle("analysis:cancel", () => {
  analysisState = { ...defaultAnalysis };
  broadcastAnalysis();
  return publicAnalysisState();
});

ipcMain.handle("system:resources", async () => {
  const metrics = app.getAppMetrics();
  const cpu = metrics.reduce((sum, metric) => sum + (metric.cpu?.percentCPUUsage || 0), 0);
  const memoryKB = metrics.reduce((sum, metric) => sum + (metric.memory?.workingSetSize || 0), 0);
  const gpu = app.getGPUFeatureStatus();
  return {
    cpuPercent: Math.round(cpu),
    appMemoryGB: Number((memoryKB / 1024 / 1024).toFixed(1)),
    systemMemoryPercent: Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100),
    freeMemoryGB: Number((os.freemem() / 1024 / 1024 / 1024).toFixed(1)),
    gpuAcceleration: gpu.gpu_compositing === "enabled" || gpu.webgl === "enabled",
    gpuLabel: gpu.gpu_compositing === "enabled" ? "GPU 加速已启用" : "由系统管理",
  };
});

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
