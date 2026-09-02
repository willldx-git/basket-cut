const ACTIVE_PANELS = new Set(["source-preview", "hoop-marking", "ball-marking", "analysis-progress", "results"]);

function normalizeBallValidation(value) {
  if (!value || typeof value !== "object") return null;
  const status = value.status === "valid" ? "valid" : value.status === "invalid" ? "invalid" : null;
  if (!status) return null;
  const start = Number(value.start);
  const end = Number(value.end);
  const trackedFrames = Number(value.trackedFrames);
  if (![start, end, trackedFrames].every(Number.isFinite) || start < 0 || end < start || trackedFrames < 0) return null;
  return {
    status,
    start,
    end,
    trackedFrames: Math.round(trackedFrames),
    checkedAt: typeof value.checkedAt === "string" ? value.checkedAt : new Date(0).toISOString(),
  };
}

function normalizeSetupState(project, sourceVideo) {
  const regionComplete = Boolean(sourceVideo && project.regionConfirmed && project.hoopRegion);
  const persistedBallValidation = normalizeBallValidation(project.setup?.ballValidation);
  const legacyTrackedFrames = Number(project.ballTrackingResult?.summary?.trackedFrames);
  const ballValidation = persistedBallValidation || (project.ballMark && Number.isFinite(legacyTrackedFrames) && legacyTrackedFrames > 0 ? {
    status: "valid",
    start: Math.max(0, Number(project.ballTrackingResult?.start) || Number(project.ballMark.time) - 1.25),
    end: Math.max(0, Number(project.ballTrackingResult?.end) || Number(project.ballMark.time) + 1.25),
    trackedFrames: Math.round(legacyTrackedFrames),
    checkedAt: typeof project.updatedAt === "string" ? project.updatedAt : new Date(0).toISOString(),
  } : null);
  const ballComplete = Boolean(regionComplete && project.ballMark && ballValidation?.status === "valid");
  let activePanel = ACTIVE_PANELS.has(project.setup?.activePanel) ? project.setup.activePanel : "source-preview";
  if (!sourceVideo) activePanel = "source-preview";
  else if (activePanel === "hoop-marking" && !sourceVideo) activePanel = "source-preview";
  else if (activePanel === "ball-marking" && !regionComplete) activePanel = "source-preview";
  else if (activePanel === "analysis-progress" && !ballComplete) activePanel = "source-preview";
  else if (activePanel === "results" && !project.detectionResult && !(project.clips || []).some((clip) => clip.source === "automatic")) activePanel = "source-preview";
  return {
    activePanel,
    ballValidation: ballComplete ? ballValidation : null,
    resultsStale: Boolean(project.setup?.resultsStale && (project.detectionResult || (project.clips || []).some((clip) => clip.source === "automatic"))),
  };
}

function prepareManualClipsForReimport(clips, videoDuration) {
  if (!(videoDuration >= 0.2)) return [];
  return (clips || []).filter((clip) => clip.source === "manual").map((clip) => {
    const start = Math.max(0, Math.min(Number(clip.start) || 0, videoDuration - 0.2));
    const duration = Math.max(0.2, Math.min(Number(clip.duration) || 0.2, videoDuration - start));
    return {
      ...clip,
      start: Number(start.toFixed(3)),
      duration: Number(duration.toFixed(3)),
      time: "",
      selected: false,
      needsReconfirmation: true,
      aiStart: undefined,
      aiDuration: undefined,
      eventTime: undefined,
      thumbnailTime: Number(start.toFixed(3)),
      reviewStatus: undefined,
      reviewReason: undefined,
    };
  });
}

function confidenceTier(score) {
  const percent = Math.max(0, Math.min(100, Math.round((Number(score) || 0) * 100)));
  return { percent, tier: percent >= 60 ? "high" : percent >= 30 ? "medium" : "low", label: percent >= 60 ? "高" : percent >= 30 ? "中" : "低" };
}

module.exports = { ACTIVE_PANELS, normalizeBallValidation, normalizeSetupState, prepareManualClipsForReimport, confidenceTier };
