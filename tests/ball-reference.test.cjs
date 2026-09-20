const test = require("node:test");
const assert = require("node:assert/strict");
const {
  INPUT_SIZE, sourceRegionToScanRect, describeScanRect, buildBallReference, compareCandidateToReference,
  paretoReferenceCandidates,
} = require("../electron/vision/ball-reference.cjs");

const crop = { x: 100, y: 50, width: 400, height: 200 };
const sourceWidth = 1000;
const sourceHeight = 500;
const mark = { x: .2, y: .2, width: .04, height: .08, time: 3.25 };

function frame(fill = [0, 0, 0]) {
  const value = Buffer.alloc(INPUT_SIZE * INPUT_SIZE * 3);
  for (let offset = 0; offset < value.length; offset += 3) {
    value[offset] = fill[0]; value[offset + 1] = fill[1]; value[offset + 2] = fill[2];
  }
  return value;
}

function paint(value, rect, color, stripes = false) {
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      const offset = (y * INPUT_SIZE + x) * 3;
      const delta = stripes && (x + y) % 2 ? 70 : 0;
      value[offset] = Math.min(255, color[0] + delta);
      value[offset + 1] = Math.min(255, color[1] + delta);
      value[offset + 2] = Math.min(255, color[2] + delta);
    }
  }
}

test("source coordinates mirror 416 scale and lower-right padding", () => {
  const rect = sourceRegionToScanRect(mark, crop, sourceWidth, sourceHeight);
  assert.deepEqual({ x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    { x: 104, y: 52, width: 42, height: 42 });
  assert.equal(rect.ratio, 1.04);
});

test("reference rejects partial crop, tiny boxes and malformed source", () => {
  assert.throws(() => sourceRegionToScanRect({ ...mark, x: .05 }, crop, sourceWidth, sourceHeight), /OUTSIDE/);
  assert.throws(() => sourceRegionToScanRect({ ...mark, width: .0001 }, crop, sourceWidth, sourceHeight), /TOO_SMALL/);
  assert.throws(() => sourceRegionToScanRect(mark, { ...crop, width: 0 }, sourceWidth, sourceHeight), /SOURCE/);
  assert.throws(() => sourceRegionToScanRect({ ...mark, x: NaN }, crop, sourceWidth, sourceHeight), /REGION/);
});

test("descriptor uses inner ellipse rather than painted box corners", () => {
  const value = frame([0, 0, 0]);
  const rect = { x: 20, y: 20, width: 20, height: 20 };
  paint(value, rect, [0, 0, 255]);
  for (const [x, y] of [[20, 20], [39, 20], [20, 39], [39, 39]]) {
    const offset = (y * INPUT_SIZE + x) * 3; value[offset] = 255; value[offset + 2] = 0;
  }
  const descriptor = describeScanRect(value, rect);
  assert.equal(descriptor.bgrHistogram[2][7], 1);
  assert.equal(descriptor.bgrHistogram[0][7], 0);
  assert.ok(descriptor.sampledPixels < rect.width * rect.height);
});

test("identical appearance, texture and size compare as one", () => {
  const value = frame([20, 30, 40]);
  const scan = sourceRegionToScanRect(mark, crop, sourceWidth, sourceHeight);
  paint(value, scan, [40, 80, 120], true);
  const reference = buildBallReference({ frame: value, crop, sourceWidth, sourceHeight, ballMark: mark });
  const comparison = compareCandidateToReference({ frame: value, crop, sourceWidth, sourceHeight,
    candidate: { x: mark.x, y: mark.y, width: mark.width, height: mark.height }, reference });
  assert.deepEqual({ appearance: comparison.appearanceSimilarity, texture: comparison.textureSimilarity,
    area: comparison.areaSimilarity, width: comparison.widthSimilarity, height: comparison.heightSimilarity },
  { appearance: 1, texture: 1, area: 1, width: 1, height: 1 });
  assert.equal(comparison.combinedScore, undefined);
});

test("appearance, texture and scale remain independent evidence", () => {
  const referenceFrame = frame([0, 0, 0]);
  const markRect = sourceRegionToScanRect(mark, crop, sourceWidth, sourceHeight);
  paint(referenceFrame, markRect, [20, 80, 180], true);
  const reference = buildBallReference({ frame: referenceFrame, crop, sourceWidth, sourceHeight, ballMark: mark });

  const candidate = { x: .3, y: .25, width: .08, height: .16 };
  const candidateRect = sourceRegionToScanRect(candidate, crop, sourceWidth, sourceHeight);
  const similar = frame([0, 0, 0]); paint(similar, candidateRect, [20, 80, 180], true);
  const different = frame([0, 0, 0]); paint(different, candidateRect, [220, 10, 10], false);
  const sameColors = compareCandidateToReference({ frame: similar, crop, sourceWidth, sourceHeight, candidate, reference });
  const otherColors = compareCandidateToReference({ frame: different, crop, sourceWidth, sourceHeight, candidate, reference });
  assert.ok(sameColors.appearanceSimilarity > otherColors.appearanceSimilarity);
  assert.ok(sameColors.textureSimilarity > otherColors.textureSimilarity);
  assert.equal(sameColors.areaSimilarity, .25);
  assert.equal(sameColors.widthSimilarity, .5);
  assert.equal(sameColors.heightSimilarity, .5);
});

test("profile copies scalar identity and does not expose frame bytes", () => {
  const value = frame([20, 30, 40]);
  const reference = buildBallReference({ frame: value, crop, sourceWidth, sourceHeight, ballMark: mark });
  assert.equal(reference.markTime, 3.25);
  assert.equal(reference.frame, undefined);
  assert.ok(Object.isFrozen(reference) && Object.isFrozen(reference.descriptor));
  assert.equal(JSON.stringify(reference).includes("videoPath"), false);
});

test("invalid frames, marks, candidates and profile versions fail closed", () => {
  assert.throws(() => buildBallReference({ frame: Buffer.alloc(3), crop, sourceWidth, sourceHeight, ballMark: mark }), /FRAME/);
  assert.throws(() => buildBallReference({ frame: frame(), crop, sourceWidth, sourceHeight,
    ballMark: { ...mark, time: -1 } }), /BALL_MARK/);
  const reference = buildBallReference({ frame: frame(), crop, sourceWidth, sourceHeight, ballMark: mark });
  assert.throws(() => compareCandidateToReference({ frame: frame(), crop, sourceWidth, sourceHeight,
    candidate: { ...mark, width: 0 }, reference }), /CANDIDATE/);
  assert.throws(() => compareCandidateToReference({ frame: frame(), crop, sourceWidth, sourceHeight,
    candidate: mark, reference: { ...reference, profileVersion: "future" } }), /REFERENCE/);
});

test("Pareto selection removes only candidates weakly beaten in every dimension", () => {
  const evidence = (values) => ({ profileVersion: "manual-ball-reference-v1", sampledPixels: 10,
    appearanceSimilarity: values[0], textureSimilarity: values[1], areaSimilarity: values[2],
    widthSimilarity: values[3], heightSimilarity: values[4] });
  const items = [
    { candidate: { id: "best" }, evidence: evidence([.9, .8, .7, .6, .5]) },
    { candidate: { id: "beaten" }, evidence: evidence([.8, .8, .6, .5, .5]) },
    { candidate: { id: "tradeoff" }, evidence: evidence([.7, .9, .5, .8, .6]) },
  ];
  const result = paretoReferenceCandidates(items);
  assert.deepEqual(result.selected.map((item) => item.candidate.id), ["best", "tradeoff"]);
  assert.deepEqual(result.dominated.map((item) => [item.itemIndex, item.dominatorIndex]), [[1, 0]]);
  assert.equal(result.method, "pareto-reference-v1");
});

test("Pareto selection retains exact ties and rejects malformed evidence", () => {
  const good = { profileVersion: "manual-ball-reference-v1", appearanceSimilarity: 1,
    textureSimilarity: 1, areaSimilarity: 1, widthSimilarity: 1, heightSimilarity: 1 };
  const tied = [{ candidate: { id: 1 }, evidence: good }, { candidate: { id: 2 }, evidence: { ...good } }];
  assert.equal(paretoReferenceCandidates(tied).selected.length, 2);
  assert.throws(() => paretoReferenceCandidates([{ candidate: {}, evidence: { ...good, areaSimilarity: 2 } }]), /INVALID/);
  assert.throws(() => paretoReferenceCandidates(null), /INVALID/);
});
