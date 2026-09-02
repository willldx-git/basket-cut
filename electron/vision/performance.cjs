const PERFORMANCE_MODES = new Set(["节能", "均衡", "高性能"]);

function performanceSettings(mode = "均衡") {
  const normalized = PERFORMANCE_MODES.has(mode) ? mode : "均衡";
  if (normalized === "节能") {
    return { mode: normalized, sampleFps: 6, ffmpegThreads: 2, onnxThreads: 2 };
  }
  if (normalized === "高性能") {
    return { mode: normalized, sampleFps: 8, ffmpegThreads: 8, onnxThreads: 8 };
  }
  return { mode: normalized, sampleFps: 8, ffmpegThreads: 4, onnxThreads: 4 };
}

function inferenceSessionOptions(settings = performanceSettings()) {
  return {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
    intraOpNumThreads: Math.max(1, Math.min(10, Number(settings.onnxThreads) || 4)),
  };
}

module.exports = { performanceSettings, inferenceSessionOptions };
