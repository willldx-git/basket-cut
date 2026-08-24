const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("basketCut", {
  selectVideo: () => ipcRenderer.invoke("video:select"),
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
