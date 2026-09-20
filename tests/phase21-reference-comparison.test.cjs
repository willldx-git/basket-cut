const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseArguments, validateManifest, compareReferenceCandidates, evaluateCandidateFrames }
  = require("../scripts/run-phase21-reference-comparison.cjs");

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-reference-probe-"));
  const video = path.join(directory, "private.mp4"); fs.writeFileSync(video, "fixture");
  const manifest = path.join(directory, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, datasetId: "phase21-reference-test",
    video: { path: video, width: 1000, height: 500, duration: 10, sha256: "f".repeat(64) },
    hoopRegion: { x: .3, y: .2, width: .1, height: .2 },
    hoopLine: { left: { x: .4, y: .5 }, right: { x: .6, y: .5 } },
    ballMark: { x: .32, y: .25, width: .02, height: .04, time: 3 },
    windows: [{ id: "goal-1", start: 2, duration: 2, label: "goal" },
      { id: "negative-1", start: 6, duration: 2, label: "non_goal" }] }));
  return { directory, video, manifest };
}

test("validate-only accepts fixed local identity and does not print video path", () => {
  const item = fixture();
  try {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, "../scripts/run-phase21-reference-comparison.cjs"),
      "--manifest", item.manifest, "--validate-only"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { valid: true, datasetId: "phase21-reference-test", windowCount: 2 });
    assert.equal(result.stdout.includes(item.video), false);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("manifest validation rejects path, hash, duplicate window and time violations", () => {
  const item = fixture();
  const base = JSON.parse(fs.readFileSync(item.manifest));
  try {
    for (const mutate of [
      (x) => { x.video.path = "relative.mp4"; },
      (x) => { x.video.sha256 = "bad"; },
      (x) => { x.ballMark.time = 11; },
      (x) => { x.windows.push({ ...x.windows[0] }); },
      (x) => { x.windows[0].duration = 20; },
      (x) => { x.hoopRegion.x = NaN; },
      (x) => { x.hoopLine.right.x = x.hoopLine.left.x; },
    ]) {
      const value = structuredClone(base); mutate(value);
      assert.throws(() => validateManifest(value));
    }
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("candidate frames compare the same fixed tracker and finite hoop-line event rule", () => {
  const detection = (x, y) => ({ classKey: "sports_ball", confidence: .1,
    x: x - .01, y: y - .01, width: .02, height: .02, source: "motion" });
  const frames = [.44, .48, .52, .56, .58].map((y, index) => ({
    time: index * .125, detections: [detection(.5, y)],
  }));
  const result = evaluateCandidateFrames(frames, { width: 1000, height: 500 },
    { left: { x: .4, y: .5 }, right: { x: .6, y: .5 } });
  assert.equal(result.tracking.stableTrackCount, 1);
  assert.equal(result.geometricEvents.length, 1);
  assert.deepEqual(result.legacyEvents, []);
  assert.equal(result.geometricEvents[0].kind, "geometric_candidate");
  assert.equal(frames[0].detections[0].trackId, undefined);
});

test("one out-of-crop candidate is rejected without aborting other reference comparisons", () => {
  const crop = { x: 100, y: 50, width: 400, height: 200 };
  const video = { width: 1000, height: 500 };
  const frame = Buffer.alloc(416 * 416 * 3, 80);
  const reference = require("../electron/vision/ball-reference.cjs").buildBallReference({
    frame, crop, sourceWidth: video.width, sourceHeight: video.height,
    ballMark: { x: .2, y: .2, width: .02, height: .04, time: 1 },
  });
  const result = compareReferenceCandidates({ frame, crop, video, reference, candidates: [
    { classKey: "sports_ball", confidence: .2, source: "motion", x: .2, y: .2, width: .02, height: .04 },
    { classKey: "sports_ball", confidence: .2, source: "motion", x: .01, y: .01, width: .02, height: .04 },
  ] });
  assert.equal(result.compared.length, 1);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "REFERENCE_OUTSIDE_SCAN_CROP");
});

test("CLI rejects relative output and never overwrites an existing report", () => {
  const item = fixture();
  try {
    const script = path.resolve(__dirname, "../scripts/run-phase21-reference-comparison.cjs");
    const relative = spawnSync(process.execPath, [script, "--manifest", item.manifest, "--output", "report.json"], { encoding: "utf8" });
    assert.equal(relative.status, 2);
    assert.match(relative.stderr, /output 必须使用绝对路径/);
    const output = path.join(item.directory, "existing.json"); fs.writeFileSync(output, "keep");
    const existing = spawnSync(process.execPath, [script, "--manifest", item.manifest, "--output", output], { encoding: "utf8" });
    assert.equal(existing.status, 2);
    assert.equal(fs.readFileSync(output, "utf8"), "keep");
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("CLI bounds the dense reference FPS and label subset", () => {
  const absolute = path.resolve("manifest.json");
  assert.equal(parseArguments(["--manifest", absolute, "--sample-fps", "50", "--label", "goal"]).sampleFps, 50);
  assert.equal(parseArguments(["--manifest", absolute]).sampleFps, 8);
  assert.throws(() => parseArguments(["--manifest", absolute, "--sample-fps", "61"]), /sample-fps/);
  assert.throws(() => parseArguments(["--manifest", absolute, "--label", "maybe"]), /label/);
});
