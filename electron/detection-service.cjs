const { runManualBallTracking } = require("./vision/yolox.cjs");
const { runFullVideoDetection } = require("./vision/full-video-scan.cjs");
const { locateHoops } = require("./vision/hoop-locator.cjs");

function requireRunner(value, name) {
  if (typeof value !== "function") throw new Error(`检测服务缺少 ${name} 执行器`);
  return value;
}

function createDetectionService({
  fullVideo = runFullVideoDetection,
  manualBall = runManualBallTracking,
  hoopLocation = locateHoops,
} = {}) {
  const runners = {
    fullVideo: requireRunner(fullVideo, "整段检测"),
    manualBall: requireRunner(manualBall, "篮球局部校验"),
    hoopLocation: requireRunner(hoopLocation, "篮筐定位"),
  };
  return {
    runFullVideo(options) {
      return runners.fullVideo(options);
    },
    trackManualBall(options) {
      return runners.manualBall(options);
    },
    validateManualBall(options) {
      return runners.manualBall({ ...options, validationOnly: true });
    },
    locateHoops(options) {
      return runners.hoopLocation(options);
    },
  };
}

module.exports = { createDetectionService };
