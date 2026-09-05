const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("basketCut", {
  selectVideo: () => ipcRenderer.invoke("video:select"),
  importDroppedVideo: (file) => ipcRenderer.invoke("video:from-path", webUtils.getPathForFile(file)),
  prepareVideoPreview: (video) => ipcRenderer.invoke("video:prepare-preview", video),
  runLocalDetection: (video, hoopRegion, projectId, performanceMode) => ipcRenderer.invoke("detection:run", { video, hoopRegion, projectId, performanceMode }),
  trackMarkedBall: (video, hoopRegion, ballMark, projectId) => ipcRenderer.invoke("ball:track", { video, hoopRegion, ballMark, projectId }),
  locateHoops: (video, projectId) => ipcRenderer.invoke("hoop:locate", { video, projectId }),
  getCandidateReviews: (videoPath) => ipcRenderer.invoke("reviews:list", videoPath),
  saveCandidateReview: (review) => ipcRenderer.invoke("reviews:save", review),
  submitFeedback: (payload) => ipcRenderer.invoke("feedback:submit", payload),
  listFeedback: (projectId) => ipcRenderer.invoke("feedback:list", projectId),
  deleteFeedback: (projectId, id) => ipcRenderer.invoke("feedback:delete", { projectId, id }),
  getRegressionReviewQueue: () => ipcRenderer.invoke("regression-reviews:list"),
  saveRegressionReview: (review) => ipcRenderer.invoke("regression-reviews:save", review),
  loadCurrentProject: () => ipcRenderer.invoke("projects:load-current"),
  createProject: (video) => ipcRenderer.invoke("projects:create", video),
  saveProject: (project) => ipcRenderer.invoke("projects:save", project),
  chooseReplacementVideo: (projectId) => ipcRenderer.invoke("projects:choose-replacement", projectId),
  confirmReplacementVideo: (projectId, videoPath, allowMismatch) => ipcRenderer.invoke("projects:confirm-replacement", { projectId, videoPath, allowMismatch }),
  clearCurrentProjectVideo: (projectId) => ipcRenderer.invoke("projects:clear-video", projectId),
  normalizeAutomaticClips: (candidates, videoDuration, source, reviews, videoIdentity) => ipcRenderer.invoke("clips:automatic-ranges", { candidates, videoDuration, source, reviews, videoIdentity }),
  planClipRangeChange: (clips, clipId, nextRange, videoDuration, options) => ipcRenderer.invoke("clips:plan-range-change", { clips, clipId, nextRange, videoDuration, options }),
  getClipThumbnails: (projectId) => ipcRenderer.invoke("clips:thumbnails", projectId),
  preflightExport: (payload) => ipcRenderer.invoke("export:preflight", payload),
  exportClips: (payload) => ipcRenderer.invoke("export:clips", payload),
  selectExportDirectory: () => ipcRenderer.invoke("export:select-directory"),
  getAnalysisState: () => ipcRenderer.invoke("analysis:get-state"),
  startAnalysis: () => ipcRenderer.invoke("analysis:start"),
  pauseAnalysis: () => ipcRenderer.invoke("analysis:pause"),
  resumeAnalysis: () => ipcRenderer.invoke("analysis:resume"),
  cancelAnalysis: () => ipcRenderer.invoke("analysis:cancel"),
  retryAnalysis: () => ipcRenderer.invoke("analysis:retry"),
  getResourceStats: () => ipcRenderer.invoke("system:resources"),
  exportDiagnostics: () => ipcRenderer.invoke("system:export-diagnostics"),
  onAnalysisProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("analysis:progress", listener);
    return () => ipcRenderer.removeListener("analysis:progress", listener);
  },
});
