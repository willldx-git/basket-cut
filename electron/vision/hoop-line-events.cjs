"use strict";

// Offline experiment only. These are geometric candidates, never goal probabilities.
// All tuning values are explicit; production scanning does not import this module.
const RULE_VERSION = "hoop-line-observed-v1";
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const unit = (value) => finite(value) && value >= 0 && value <= 1;

function createHoopGeometry({ left: inputLeft, right: inputRight, sourceWidth, sourceHeight,
  aboveWidths, belowWidths, sideWidths: inputSideWidths = 0 }) {
  const left = inputLeft && Object.freeze({ x: inputLeft.x, y: inputLeft.y });
  const right = inputRight && Object.freeze({ x: inputRight.x, y: inputRight.y });
  if (![sourceWidth, sourceHeight, aboveWidths, belowWidths].every((v) => finite(v) && v > 0)
    || !finite(inputSideWidths) || inputSideWidths < 0
    || !left || !right || ![left.x, left.y, right.x, right.y].every(unit)
    || right.x - left.x <= 1e-6) throw new Error("INVALID_HOOP_GEOMETRY");
  // Measure in source pixels, not normalized square coordinates (16:9 is not 1:1).
  const dx = (right.x - left.x) * sourceWidth;
  const dy = (right.y - left.y) * sourceHeight;
  const length = Math.hypot(dx, dy);
  const sideMargin = inputSideWidths * length / sourceWidth;
  const lineY = (x) => left.y + (x - left.x) * (right.y - left.y) / (right.x - left.x);
  const locate = (point) => {
    if (!point || !unit(point.x) || !unit(point.y)) throw new Error("INVALID_OBSERVATION");
    return {
      inside: point.x >= left.x && point.x <= right.x,
      nearby: point.x >= left.x - sideMargin && point.x <= right.x + sideMargin,
      // Positive means below the sloped line in displayed source-image coordinates.
      distanceWidths: (point.y - lineY(point.x)) * sourceHeight / length,
    };
  };
  const roi = Object.freeze({
    x: Math.max(0, left.x - sideMargin), right: Math.min(1, right.x + sideMargin),
    top: Math.max(0, Math.min(left.y, right.y) - aboveWidths * length / sourceHeight),
    bottom: Math.min(1, Math.max(left.y, right.y) + belowWidths * length / sourceHeight),
  });
  return Object.freeze({ left, right, sourceWidth, sourceHeight, length,
    aboveWidths, belowWidths, sideWidths: inputSideWidths, roi, locate });
}

function validateOptions(options) {
  const { toleranceWidths, maxGapSeconds, maxEventSeconds, minBelowObservations, dedupeSeconds } = options;
  if (![toleranceWidths, maxGapSeconds, maxEventSeconds].every((v) => finite(v) && v > 0)
    || !Number.isInteger(minBelowObservations) || minBelowObservations < 2
    || !finite(dedupeSeconds) || dedupeSeconds < 0) throw new Error("INVALID_EVENT_OPTIONS");
}

/** One track, time-ordered source-image centers; observed:true required explicitly.
 * Predictions may be present but never arm/cross/confirm or refresh the actual-observation clock.
 * Caller remains responsible for ball identity, track quality, and reference-ball comparison.
 */
function evaluateHoopTrack({ geometry, observations, options }) {
  validateOptions(options);
  if (!geometry || typeof geometry.locate !== "function" || !Array.isArray(observations)
    || options.toleranceWidths >= Math.min(geometry.aboveWidths, geometry.belowWidths)) {
    throw new Error("INVALID_TRACK_INPUT");
  }
  // Reject malformed sequence in full, not a partial success followed by silently skipped input.
  let lastTime = -Infinity;
  let trackId;
  for (const point of observations) {
    if (!point || !finite(point.time) || point.time < 0 || point.time <= lastTime
      || typeof point.observed !== "boolean" || typeof point.trackId !== "string" || !point.trackId.trim()) {
      throw new Error("INVALID_TRACK_INPUT");
    }
    geometry.locate(point);
    trackId ??= point.trackId;
    if (point.trackId !== trackId) throw new Error("MIXED_TRACK_IDENTITIES");
    lastTime = point.time;
  }
  const events = [];
  const rejections = [];
  let previous = null;
  let armed = null;
  let crossing = null;
  let belowCount = 0;
  const reset = (reason, time) => {
    if (armed) rejections.push({ reason, time, trackId });
    armed = null; crossing = null; belowCount = 0;
  };
  for (const point of observations) {
    if (!point.observed) continue;
    const position = geometry.locate(point);
    if (previous && point.time - previous.time > options.maxGapSeconds) {
      reset("observation_gap", point.time);
      previous = null;
    }
    if (armed && point.time - armed.time > options.maxEventSeconds) reset("event_timeout", point.time);
    if (!position.nearby || position.distanceWidths < -geometry.aboveWidths
      || position.distanceWidths > geometry.belowWidths) {
      reset("outside_observation_region", point.time);
      previous = null;
      continue;
    }
    if (crossing && position.distanceWidths < 0) reset("returned_above", point.time);
    if (!armed && position.distanceWidths <= -options.toleranceWidths) armed = point;
    if (armed && !crossing && previous && previous.distanceWidths < 0 && position.distanceWidths >= 0) {
      const fraction = -previous.distanceWidths / (position.distanceWidths - previous.distanceWidths);
      const x = previous.x + fraction * (point.x - previous.x);
      // Cross the finite segment, never the infinitely extended hoop line.
      if (x >= geometry.left.x && x <= geometry.right.x) {
        crossing = { time: previous.time + fraction * (point.time - previous.time), x };
      }
    }
    if (crossing) {
      belowCount = position.distanceWidths >= options.toleranceWidths ? belowCount + 1 : 0;
      if (belowCount >= options.minBelowObservations) {
        const last = events.at(-1);
        if (!last || crossing.time - last.time > options.dedupeSeconds) {
          events.push({ kind: "geometric_candidate", trackId, time: crossing.time,
            observedAboveTime: armed.time, confirmedBelowTime: point.time,
            belowObservations: belowCount, ruleVersion: RULE_VERSION });
        } else rejections.push({ reason: "duplicate_crossing", time: crossing.time, trackId });
        armed = null; crossing = null; belowCount = 0;
      }
    }
    previous = { ...point, ...position };
  }
  if (armed) reset(crossing ? "insufficient_below_observations" : "no_downward_crossing", lastTime);
  return { ruleVersion: RULE_VERSION, parameters: { ...options },
    geometry: { left: geometry.left, right: geometry.right, sourceWidth: geometry.sourceWidth,
      sourceHeight: geometry.sourceHeight, aboveWidths: geometry.aboveWidths,
      belowWidths: geometry.belowWidths, sideWidths: geometry.sideWidths },
    events, rejections };
}

module.exports = { RULE_VERSION, createHoopGeometry, evaluateHoopTrack };
