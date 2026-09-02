const fs = require("node:fs");
const os = require("node:os");

const MODE_ORDER = ["节能", "均衡", "高性能"];

function diskFreeGB(targetPath) {
  try {
    const stats = fs.statfsSync(targetPath);
    return (stats.bavail * stats.bsize) / 1024 / 1024 / 1024;
  } catch {
    return null;
  }
}

function parseMacMemoryPressure(output) {
  const match = String(output || "").match(/free percentage:\s*(\d+(?:\.\d+)?)%/i);
  return match ? Math.max(0, Math.min(100, Number(match[1]))) : null;
}

function resourceSnapshot({ targetPath, thermalState = "unknown", memory = null } = {}) {
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  return {
    freeMemoryGB: Number.isFinite(memory?.freeMemoryGB) ? memory.freeMemoryGB : freeMemory / 1024 / 1024 / 1024,
    systemMemoryPercent: Number.isFinite(memory?.systemMemoryPercent) ? memory.systemMemoryPercent : totalMemory > 0 ? ((totalMemory - freeMemory) / totalMemory) * 100 : 0,
    memorySource: memory?.source || "node-os",
    diskFreeGB: targetPath ? diskFreeGB(targetPath) : null,
    thermalState,
  };
}

function evaluateResourcePressure(snapshot) {
  const reasons = [];
  let level = "normal";
  const elevate = (next) => {
    const order = { normal: 0, warning: 1, critical: 2 };
    if (order[next] > order[level]) level = next;
  };
  if (snapshot.thermalState === "critical") {
    elevate("critical"); reasons.push("电脑温度已达到系统危险级别");
  } else if (snapshot.thermalState === "serious") {
    elevate("warning"); reasons.push("电脑温度较高");
  }
  if (snapshot.freeMemoryGB < 0.5 || snapshot.systemMemoryPercent >= 97) {
    elevate("critical"); reasons.push("可用内存不足 0.5 GB");
  } else if (snapshot.freeMemoryGB < 2 || snapshot.systemMemoryPercent >= 90) {
    elevate("warning"); reasons.push("可用内存较低");
  }
  if (snapshot.diskFreeGB !== null && snapshot.diskFreeGB < 2) {
    elevate("critical"); reasons.push("磁盘可用空间不足 2 GB");
  } else if (snapshot.diskFreeGB !== null && snapshot.diskFreeGB < 8) {
    elevate("warning"); reasons.push("磁盘可用空间不足 8 GB");
  }
  return { level, reasons };
}

function protectedPerformanceMode(requestedMode, pressureLevel) {
  const index = Math.max(0, MODE_ORDER.indexOf(requestedMode));
  if (pressureLevel === "critical") return "节能";
  if (pressureLevel === "warning") return MODE_ORDER[Math.max(0, index - 1)];
  return MODE_ORDER[index] || "均衡";
}

module.exports = { MODE_ORDER, diskFreeGB, parseMacMemoryPressure, resourceSnapshot, evaluateResourcePressure, protectedPerformanceMode };
