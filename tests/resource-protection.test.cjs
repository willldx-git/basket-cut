const test = require("node:test");
const assert = require("node:assert/strict");
const { parseMacMemoryPressure, evaluateResourcePressure, protectedPerformanceMode } = require("../electron/resource-protection.cjs");

test("macOS memory pressure output exposes reclaimable memory instead of raw free pages", () => {
  assert.equal(parseMacMemoryPressure("System-wide memory free percentage: 64%"), 64);
  assert.equal(parseMacMemoryPressure("unexpected output"), null);
});

test("normal resources preserve the requested performance mode", () => {
  const result = evaluateResourcePressure({ freeMemoryGB: 8, systemMemoryPercent: 50, diskFreeGB: 100, thermalState: "nominal" });
  assert.equal(result.level, "normal");
  assert.equal(protectedPerformanceMode("高性能", result.level), "高性能");
});

test("warning pressure steps performance down one level", () => {
  const result = evaluateResourcePressure({ freeMemoryGB: 1.5, systemMemoryPercent: 92, diskFreeGB: 7, thermalState: "serious" });
  assert.equal(result.level, "warning");
  assert.equal(protectedPerformanceMode("高性能", result.level), "均衡");
  assert.equal(protectedPerformanceMode("均衡", result.level), "节能");
});

test("critical pressure is reported with actionable reasons", () => {
  const result = evaluateResourcePressure({ freeMemoryGB: 0.3, systemMemoryPercent: 98, diskFreeGB: 1, thermalState: "critical" });
  assert.equal(result.level, "critical");
  assert.equal(protectedPerformanceMode("高性能", result.level), "节能");
  assert.ok(result.reasons.length >= 3);
});
