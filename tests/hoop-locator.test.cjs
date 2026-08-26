const test = require("node:test");
const assert = require("node:assert/strict");
const { detectHoopCandidatesInFrame, mergeFrameCandidates } = require("../electron/vision/hoop-locator.cjs");

function frame(width = 160, height = 90) {
  return Buffer.alloc(width * height * 3, 70);
}

function pixel(buffer, width, x, y, red, green, blue) {
  const offset = (y * width + x) * 3;
  buffer[offset] = red; buffer[offset + 1] = green; buffer[offset + 2] = blue;
}

function drawHoop(buffer, width, centerX, centerY) {
  for (let x = centerX - 8; x <= centerX + 8; x += 1) {
    for (let y = centerY; y <= centerY + 2; y += 1) pixel(buffer, width, x, y, 190, 85, 35);
  }
  for (let x = centerX - 15; x <= centerX + 15; x += 1) {
    pixel(buffer, width, x, centerY - 14, 210, 210, 205);
    pixel(buffer, width, x, centerY - 13, 210, 210, 205);
  }
  for (let y = centerY - 14; y <= centerY + 6; y += 1) {
    pixel(buffer, width, centerX - 15, y, 210, 210, 205);
    pixel(buffer, width, centerX + 15, y, 210, 210, 205);
  }
}

test("单帧颜色与篮板结构能够形成篮筐候选", () => {
  const width = 160; const height = 90; const buffer = frame(width, height);
  drawHoop(buffer, width, 80, 40);
  const candidates = detectHoopCandidatesInFrame(buffer, width, height);
  assert.ok(candidates.length >= 1);
  assert.ok(Math.abs(candidates[0].centerX - 0.5) < 0.05);
  assert.ok(candidates[0].region.width >= 0.045);
});

test("跨代表帧只保留稳定位置并最多返回两个篮筐", () => {
  const stableLeft = { centerX: 0.25, centerY: 0.35, frameScore: 0.8, region: { x: 0.21, y: 0.31, width: 0.08, height: 0.1 } };
  const stableRight = { centerX: 0.75, centerY: 0.36, frameScore: 0.76, region: { x: 0.71, y: 0.32, width: 0.08, height: 0.1 } };
  const noise = { centerX: 0.5, centerY: 0.5, frameScore: 0.95, region: { x: 0.46, y: 0.46, width: 0.08, height: 0.1 } };
  const result = mergeFrameCandidates([[stableLeft, stableRight, noise], [stableLeft, stableRight], [stableLeft, stableRight], [stableLeft, stableRight], [stableLeft, stableRight]], 5);
  assert.equal(result.length, 2);
  assert.ok(result.every((candidate) => candidate.supportFrames === 5));
  assert.ok(result.every((candidate) => candidate.confidence > 0.7));
  const sameFrameNoise = mergeFrameCandidates([[
    noise,
    { ...noise, centerX: 0.51 },
    { ...noise, centerX: 0.49 },
  ], [], [], [], []], 5);
  assert.deepEqual(sameFrameNoise, []);
});

test("空白画面不会伪造篮筐候选", () => {
  assert.deepEqual(detectHoopCandidatesInFrame(frame(160, 90), 160, 90), []);
  assert.deepEqual(mergeFrameCandidates([[], [], [], []], 4), []);
});
