const EVENT_FEATURE_NAMES = [
  "confidence",
  "crossingDuration",
  "downwardDistance",
  "crossingXRatio",
  "crossingYRatio",
  "aboveHeightRatio",
  "belowDepthRatio",
  "horizontalTravel",
  "verticalToHorizontalRatio",
  "crossingFrameCount",
  "maximumFrameGap",
];

function cleanEventFeatures(event) {
  return Object.fromEntries(EVENT_FEATURE_NAMES.map((name) => [name, Number(event?.[name]) || 0]));
}

function eventFeatureVector(event) {
  const clean = cleanEventFeatures(event);
  return EVENT_FEATURE_NAMES.map((name) => name === "verticalToHorizontalRatio" ? Math.log1p(clean[name]) : clean[name]);
}

function pointCenter(point) {
  return { x: point.x + point.width / 2, y: point.y + point.height / 2 };
}

function reconstructEventFeatures(trackEvidence, hoopRegion, options = {}) {
  if (!Array.isArray(trackEvidence) || trackEvidence.length < 2 || !hoopRegion) return null;
  const ordered = trackEvidence
    .map((point) => ({ ...point, center: pointCenter(point) }))
    .filter((point) => Number.isFinite(point.time) && Number.isFinite(point.center.x) && Number.isFinite(point.center.y))
    .sort((left, right) => left.time - right.time);
  if (ordered.length < 2) return null;
  const rimLine = hoopRegion.y + hoopRegion.height * 0.82;
  const hoopCenterX = hoopRegion.x + hoopRegion.width / 2;
  let segment;
  let crossing;
  let above;
  let below;
  if (options.occludedAtRim === true) {
    segment = ordered.slice(-Math.min(5, ordered.length));
    above = segment[0];
    below = segment.at(-1);
    crossing = below;
  } else {
    let aboveIndex = -1;
    let belowIndex = -1;
    let bestDistance = -Infinity;
    for (let start = 0; start < ordered.length - 1; start += 1) {
      for (let end = start + 1; end < ordered.length; end += 1) {
        const elapsed = ordered[end].time - ordered[start].time;
        const distance = ordered[end].center.y - ordered[start].center.y;
        if (elapsed <= 1.25 && distance > bestDistance) {
          aboveIndex = start;
          belowIndex = end;
          bestDistance = distance;
        }
      }
    }
    if (aboveIndex < 0 || belowIndex < 0) return null;
    above = ordered[aboveIndex];
    below = ordered[belowIndex];
    segment = ordered.slice(aboveIndex, belowIndex + 1);
    crossing = segment.reduce((nearest, point) => Math.abs(point.center.y - rimLine) < Math.abs(nearest.center.y - rimLine) ? point : nearest, segment[0]);
  }
  const downwardDistance = below.center.y - above.center.y;
  const horizontalTravel = Math.max(...segment.map((point) => point.center.x)) - Math.min(...segment.map((point) => point.center.x));
  const maximumFrameGap = segment.slice(1).reduce((maximum, point, index) => Math.max(maximum, point.time - segment[index].time), 0);
  const confidence = options.occludedAtRim === true
    ? segment.reduce((sum, point) => sum + (Number(point.confidence) || 0), 0) / segment.length
    : ((Number(above.confidence) || 0) + (Number(crossing.confidence) || 0) + (Number(below.confidence) || 0)) / 3;
  return cleanEventFeatures({
    confidence,
    crossingDuration: below.time - above.time,
    downwardDistance,
    crossingXRatio: Math.abs(crossing.center.x - hoopCenterX) / Math.max(hoopRegion.width, 0.001),
    crossingYRatio: Math.abs(crossing.center.y - rimLine) / Math.max(hoopRegion.height, 0.001),
    aboveHeightRatio: (rimLine - above.center.y) / Math.max(hoopRegion.height, 0.001),
    belowDepthRatio: options.occludedAtRim === true ? 0 : (below.center.y - rimLine) / Math.max(hoopRegion.height, 0.001),
    horizontalTravel,
    verticalToHorizontalRatio: downwardDistance / Math.max(horizontalTravel, 0.001),
    crossingFrameCount: segment.length,
    maximumFrameGap,
  });
}

module.exports = { EVENT_FEATURE_NAMES, cleanEventFeatures, eventFeatureVector, reconstructEventFeatures };
