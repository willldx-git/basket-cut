"use strict";

const PROFILE_VERSION = "manual-ball-reference-v1";
const INPUT_SIZE = 416;
const HISTOGRAM_BINS = 8;
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const unit = (value) => finite(value) && value >= 0 && value <= 1;

function validateSource(sourceWidth, sourceHeight, crop) {
  if (![sourceWidth, sourceHeight, crop?.x, crop?.y, crop?.width, crop?.height]
    .every((value) => finite(value))
    || sourceWidth <= 0 || sourceHeight <= 0 || crop.width <= 0 || crop.height <= 0
    || crop.x < 0 || crop.y < 0 || crop.x + crop.width > sourceWidth
    || crop.y + crop.height > sourceHeight) throw new Error("INVALID_REFERENCE_SOURCE");
}

function validateRegion(region, code) {
  if (!region || ![region.x, region.y, region.width, region.height].every(finite)
    || !unit(region.x) || !unit(region.y) || region.width <= 0 || region.height <= 0
    || region.x + region.width > 1 || region.y + region.height > 1) throw new Error(code);
}

/** Mirrors full-video-scan's scale+pad=416:416:0:0 coordinate transform. */
function sourceRegionToScanRect(region, crop, sourceWidth, sourceHeight) {
  validateSource(sourceWidth, sourceHeight, crop);
  validateRegion(region, "INVALID_REFERENCE_REGION");
  const sourceRect = {
    x: region.x * sourceWidth, y: region.y * sourceHeight,
    width: region.width * sourceWidth, height: region.height * sourceHeight,
  };
  const ratio = Math.min(INPUT_SIZE / crop.width, INPUT_SIZE / crop.height);
  const left = (sourceRect.x - crop.x) * ratio;
  const top = (sourceRect.y - crop.y) * ratio;
  const right = (sourceRect.x + sourceRect.width - crop.x) * ratio;
  const bottom = (sourceRect.y + sourceRect.height - crop.y) * ratio;
  // A partial crop would mix an unknown amount of padding/background into the reference.
  if (left < 0 || top < 0 || right > INPUT_SIZE || bottom > INPUT_SIZE) {
    throw new Error("REFERENCE_OUTSIDE_SCAN_CROP");
  }
  const x = Math.max(0, Math.floor(left));
  const y = Math.max(0, Math.floor(top));
  const x2 = Math.min(INPUT_SIZE, Math.ceil(right));
  const y2 = Math.min(INPUT_SIZE, Math.ceil(bottom));
  if (x2 - x < 2 || y2 - y < 2) throw new Error("REFERENCE_TOO_SMALL");
  return { x, y, width: x2 - x, height: y2 - y, sourceRect, ratio };
}

function validateFrame(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length !== INPUT_SIZE * INPUT_SIZE * 3) {
    throw new Error("INVALID_REFERENCE_FRAME");
  }
}

function normalize(values, count) {
  return values.map((value) => Number((value / count).toFixed(8)));
}

function describeScanRect(buffer, rect) {
  validateFrame(buffer);
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isInteger)
    || rect.width < 2 || rect.height < 2 || rect.x < 0 || rect.y < 0
    || rect.x + rect.width > INPUT_SIZE || rect.y + rect.height > INPUT_SIZE) {
    throw new Error("INVALID_SCAN_RECT");
  }
  const channels = Array.from({ length: 3 }, () => Array(HISTOGRAM_BINS).fill(0));
  let texture = 0;
  let texturePairs = 0;
  let count = 0;
  // Sample the inner ellipse: edge pixels are most likely box/background contamination.
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  const radiusX = rect.width * 0.42;
  const radiusY = rect.height * 0.42;
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      const dx = (x + 0.5 - centerX) / radiusX;
      const dy = (y + 0.5 - centerY) / radiusY;
      if (dx * dx + dy * dy > 1) continue;
      const offset = (y * INPUT_SIZE + x) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        channels[channel][Math.min(HISTOGRAM_BINS - 1, Math.floor(buffer[offset + channel] / (256 / HISTOGRAM_BINS)))] += 1;
      }
      if (x + 1 < rect.x + rect.width) {
        const next = offset + 3;
        texture += (Math.abs(buffer[offset] - buffer[next])
          + Math.abs(buffer[offset + 1] - buffer[next + 1])
          + Math.abs(buffer[offset + 2] - buffer[next + 2])) / (3 * 255);
        texturePairs += 1;
      }
      if (y + 1 < rect.y + rect.height) {
        const next = offset + INPUT_SIZE * 3;
        texture += (Math.abs(buffer[offset] - buffer[next])
          + Math.abs(buffer[offset + 1] - buffer[next + 1])
          + Math.abs(buffer[offset + 2] - buffer[next + 2])) / (3 * 255);
        texturePairs += 1;
      }
      count += 1;
    }
  }
  if (count < 4) throw new Error("REFERENCE_SAMPLE_TOO_SMALL");
  return Object.freeze({
    bgrHistogram: channels.map((channel) => Object.freeze(normalize(channel, count))),
    texture: Number((texture / Math.max(1, texturePairs)).toFixed(8)),
    sampledPixels: count,
  });
}

function buildBallReference({ frame, crop, sourceWidth, sourceHeight, ballMark }) {
  validateRegion(ballMark, "INVALID_BALL_MARK");
  if (!finite(ballMark.time) || ballMark.time < 0) throw new Error("INVALID_BALL_MARK");
  const scanRect = sourceRegionToScanRect(ballMark, crop, sourceWidth, sourceHeight);
  const descriptor = describeScanRect(frame, scanRect);
  return Object.freeze({
    profileVersion: PROFILE_VERSION,
    markTime: ballMark.time,
    sourceSize: Object.freeze({ width: sourceWidth, height: sourceHeight }),
    sourceBoxSize: Object.freeze({ width: ballMark.width, height: ballMark.height,
      area: Number((ballMark.width * ballMark.height).toFixed(10)) }),
    descriptor,
  });
}

function histogramSimilarity(left, right) {
  let coefficient = 0;
  for (let channel = 0; channel < 3; channel += 1) {
    for (let bin = 0; bin < HISTOGRAM_BINS; bin += 1) {
      coefficient += Math.sqrt(left[channel][bin] * right[channel][bin]);
    }
  }
  return Math.max(0, Math.min(1, coefficient / 3));
}

function ratioSimilarity(value, reference) {
  if (!finite(value) || !finite(reference) || value <= 0 || reference <= 0) return 0;
  return Math.exp(-Math.abs(Math.log(value / reference)));
}

/** Returns separate evidence dimensions. No combined score or threshold is invented here. */
function compareCandidateToReference({ frame, crop, sourceWidth, sourceHeight, candidate, reference }) {
  if (!reference || reference.profileVersion !== PROFILE_VERSION) throw new Error("INVALID_BALL_REFERENCE");
  validateRegion(candidate, "INVALID_CANDIDATE_REGION");
  const scanRect = sourceRegionToScanRect(candidate, crop, sourceWidth, sourceHeight);
  const descriptor = describeScanRect(frame, scanRect);
  const sourceArea = candidate.width * candidate.height;
  return Object.freeze({
    profileVersion: PROFILE_VERSION,
    appearanceSimilarity: Number(histogramSimilarity(reference.descriptor.bgrHistogram, descriptor.bgrHistogram).toFixed(6)),
    textureSimilarity: Number(ratioSimilarity(descriptor.texture + 1e-6, reference.descriptor.texture + 1e-6).toFixed(6)),
    areaSimilarity: Number(ratioSimilarity(sourceArea, reference.sourceBoxSize.area).toFixed(6)),
    widthSimilarity: Number(ratioSimilarity(candidate.width, reference.sourceBoxSize.width).toFixed(6)),
    heightSimilarity: Number(ratioSimilarity(candidate.height, reference.sourceBoxSize.height).toFixed(6)),
    sampledPixels: descriptor.sampledPixels,
  });
}

const EVIDENCE_KEYS = Object.freeze([
  "appearanceSimilarity", "textureSimilarity", "areaSimilarity", "widthSimilarity", "heightSimilarity",
]);

/** Removes only candidates that another candidate weakly beats in every reference dimension. */
function paretoReferenceCandidates(items) {
  if (!Array.isArray(items)) throw new Error("INVALID_REFERENCE_CANDIDATES");
  for (const item of items) {
    if (!item || !item.candidate || !item.evidence || item.evidence.profileVersion !== PROFILE_VERSION
      || EVIDENCE_KEYS.some((key) => !unit(item.evidence[key]))) {
      throw new Error("INVALID_REFERENCE_CANDIDATES");
    }
  }
  const dominated = [];
  const selected = items.filter((item, itemIndex) => {
    const dominatorIndex = items.findIndex((other, otherIndex) => otherIndex !== itemIndex
      && EVIDENCE_KEYS.every((key) => other.evidence[key] >= item.evidence[key])
      && EVIDENCE_KEYS.some((key) => other.evidence[key] > item.evidence[key]));
    if (dominatorIndex < 0) return true;
    dominated.push({ item, itemIndex, dominatorIndex });
    return false;
  });
  return Object.freeze({ method: "pareto-reference-v1", evidenceKeys: EVIDENCE_KEYS,
    selected: Object.freeze(selected), dominated: Object.freeze(dominated) });
}

module.exports = {
  PROFILE_VERSION, INPUT_SIZE, sourceRegionToScanRect, describeScanRect,
  buildBallReference, compareCandidateToReference, paretoReferenceCandidates,
};
