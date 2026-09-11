const os = require("node:os");

function signalProcess(processHandle, signal) {
  if (!processHandle || typeof processHandle.kill !== "function") return false;
  try {
    return processHandle.kill(signal) !== false;
  } catch {
    return false;
  }
}

function createDefaultProcessControl({ platform = process.platform, setPriority = os.setPriority } = {}) {
  return {
    platform,
    pause(processHandle) {
      if (platform === "win32") return false;
      return signalProcess(processHandle, "SIGSTOP");
    },
    resume(processHandle) {
      if (platform === "win32") return false;
      return signalProcess(processHandle, "SIGCONT");
    },
    terminate(processHandle, { resumeFirst = false } = {}) {
      if (resumeFirst && platform !== "win32") signalProcess(processHandle, "SIGCONT");
      return signalProcess(processHandle, "SIGTERM");
    },
    lowerPriority(processHandle) {
      if (!processHandle?.pid) return false;
      try {
        setPriority(processHandle.pid, 10);
        return true;
      } catch {
        return false;
      }
    },
  };
}

module.exports = { createDefaultProcessControl, signalProcess };
