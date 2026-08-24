const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("basketCut", {
  selectVideo: () => ipcRenderer.invoke("video:select"),
  importDroppedVideo: (file) => ipcRenderer.invoke("video:from-path", webUtils.getPathForFile(file)),
  prepareVideoPreview: (video) => ipcRenderer.invoke("video:prepare-preview", video),
  runLocalDetection: (video, hoopRegion) => ipcRenderer.invoke("detection:run", { video, hoopRegion }),
  trackMarkedBall: (video, hoopRegion, ballMark) => ipcRenderer.invoke("ball:track", { video, hoopRegion, ballMark }),
  exportClips: (payload) => ipcRenderer.invoke("export:clips", payload),
  selectExportDirectory: () => ipcRenderer.invoke("export:select-directory"),
  getAnalysisState: () => ipcRenderer.invoke("analysis:get-state"),
  startAnalysis: () => ipcRenderer.invoke("analysis:start"),
  pauseAnalysis: () => ipcRenderer.invoke("analysis:pause"),
  resumeAnalysis: () => ipcRenderer.invoke("analysis:resume"),
  cancelAnalysis: () => ipcRenderer.invoke("analysis:cancel"),
  getResourceStats: () => ipcRenderer.invoke("system:resources"),
  onAnalysisProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("analysis:progress", listener);
    return () => ipcRenderer.removeListener("analysis:progress", listener);
  },
});
