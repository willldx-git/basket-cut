const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createDiagnosticReport, writeDiagnosticReport } = require("../electron/diagnostics.cjs");

test("diagnostic report keeps useful paths but excludes task media results", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-diagnostics-test-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const report = createDiagnosticReport({
    appVersion: "0.2.0", platform: "darwin", arch: "arm64", release: "test",
    resources: { pressureLevel: "normal" }, cache: { totalFiles: 2 },
    task: { id: "task-1", type: "detection", status: "completed", progress: 100, payload: { video: { name: "game.mov", path: "/videos/game.mov" } }, result: { frames: ["private-frame-data"] } },
    generatedAt: "2026-08-27T00:00:00.000Z",
  });
  const serialized = JSON.stringify(report);
  assert.match(serialized, /game\.mov/);
  assert.doesNotMatch(serialized, /private-frame-data/);
  const output = path.join(directory, "diagnostics.json");
  writeDiagnosticReport(output, report);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), JSON.parse(JSON.stringify(report)));
});
