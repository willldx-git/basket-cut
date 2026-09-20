const test = require("node:test");
const assert = require("node:assert/strict");
const { createHoopGeometry, evaluateHoopTrack } = require("../electron/vision/hoop-line-events.cjs");

const input = () => ({ left: { x: .4, y: .5 }, right: { x: .6, y: .5 },
  sourceWidth: 1920, sourceHeight: 1080, aboveWidths: 1, belowWidths: 1, sideWidths: .25 });
const options = { toleranceWidths: .1, maxGapSeconds: .25, maxEventSeconds: 2,
  minBelowObservations: 2, dedupeSeconds: 1 };
const points = (ys, extra = {}) => ys.map((y, i) => ({ x: .5, y, time: i * .1,
  observed: true, trackId: "track-a", ...extra }));
const run = (observations, overrides = {}) => evaluateHoopTrack({
  geometry: createHoopGeometry(input()), observations, options, ...overrides });

test("geometry uses source aspect ratio, slope and a finite segment", () => {
  const g = createHoopGeometry({ ...input(), right: { x: .6, y: .6 } });
  assert.equal(g.locate({ x: .5, y: .55 }).distanceWidths, 0);
  assert.ok(Math.abs(g.length - Math.hypot(384, 108)) < 1e-10);
  assert.equal(g.locate({ x: .7, y: .65 }).inside, false);
  assert.equal(g.locate({ x: .7, y: .65 }).nearby, false);
  assert.ok(g.locate({ x: .5, y: .6 }).distanceWidths > 0);
  assert.ok(g.roi.top >= 0 && g.roi.bottom <= 1);
});

test("approach may begin beside the rim while the actual crossing stays on the finite segment", () => {
  const p = points([.4, .48, .52, .56, .58]);
  p[0].x = .37;
  p[1].x = .38;
  assert.equal(run(p).events.length, 1);
  p[2].x = p[3].x = p[4].x = .7;
  assert.equal(run(p).events.length, 0);
});

test("geometry rejects reversed, vertical, nonfinite or out-of-image endpoints", () => {
  for (const extra of [{ right: { x: .4, y: .6 } }, { left: { x: .7, y: .5 } },
    { sourceWidth: 0 }, { belowWidths: NaN }, { sideWidths: -1 }, { right: { x: 2, y: .5 } }]) {
    assert.throws(() => createHoopGeometry({ ...input(), ...extra }), /INVALID_HOOP_GEOMETRY/);
  }
});

test("caller changes cannot mutate geometry or ROI during a run", () => {
  const source = input(); const g = createHoopGeometry(source);
  source.left.y = .1;
  assert.equal(g.locate({ x: .5, y: .5 }).distanceWidths, 0);
  assert.ok(Object.isFrozen(g) && Object.isFrozen(g.left) && Object.isFrozen(g.roi));
});

test("above-cross-below produces evidence-backed geometric candidate, not a goal score", () => {
  const result = run(points([.4, .48, .52, .56, .58]));
  assert.equal(result.events.length, 1);
  assert.ok(Math.abs(result.events[0].time - .15) < 1e-12);
  assert.equal(result.events[0].confirmedBelowTime, .4);
  assert.equal(result.events[0].kind, "geometric_candidate");
  assert.equal(result.events[0].confidence, undefined);
});

test("finite geometry works on a tilted hoop", () => {
  for (const endpoints of [{ left: { x: .4, y: .5 }, right: { x: .6, y: .6 } },
    { left: { x: .4, y: .6 }, right: { x: .6, y: .5 } }]) {
    const geometry = createHoopGeometry({ ...input(), ...endpoints });
    assert.equal(run(points([.45, .53, .57, .61, .63]), { geometry }).events.length, 1);
  }
});

test("side exit before crossing cannot be joined to later below observations", () => {
  const p = points([.4, .48, .52, .56, .58]); p[1].x = .7;
  assert.equal(run(p).events.length, 0);
  assert.equal(run(p).rejections[0].reason, "outside_observation_region");
});

test("report preserves actual parameters and input remains untouched", () => {
  const p = points([.4, .48, .56, .58]); const snapshot = JSON.stringify(p);
  const result = run(p);
  assert.equal(JSON.stringify(p), snapshot);
  assert.deepEqual(result.parameters, options);
  assert.notEqual(result.parameters, options);
  assert.equal(result.geometry.sourceWidth, 1920);
});

test("upward, side, below-only, shallow jitter and single below observations reject", () => {
  for (const p of [points([.6, .56, .52, .48, .4]), points([.4, .48, .56, .6], { x: .7 }),
    points([.56, .58, .6]), points([.49, .51, .49, .51]), points([.4, .48, .56])]) {
    assert.equal(run(p).events.length, 0);
  }
});

test("predicted points never provide above, crossing or below evidence", () => {
  assert.equal(run(points([.4, .48, .56, .58], { observed: false })).events.length, 0);
  const p = points([.4, .48, .56, .58]); p[2].observed = p[3].observed = false;
  assert.equal(run(p).events.length, 0);
  assert.equal(run(p).rejections[0].reason, "no_downward_crossing");
});

test("predicted bridge cannot conceal a long gap between actual observations", () => {
  const p = points([.4, .48, .49, .5, .52, .56, .58]);
  p.slice(1, 5).forEach((point) => { point.observed = false; });
  const r = run(p);
  assert.equal(r.events.length, 0);
  assert.equal(r.rejections[0].reason, "observation_gap");
});

test("upward rebound cancels a crossing before below confirmation", () => {
  assert.equal(run(points([.4, .48, .56, .49, .56])).events.length, 0);
  assert.ok(run(points([.4, .48, .56, .49])).rejections.some((r) => r.reason === "returned_above"));
});

test("outside ROI and timeout clear pending evidence", () => {
  assert.equal(run(points([.4, .48, .95, .56, .58])).events.length, 0);
  const r = run(points([.4, .48, .52, .56, .58]), { options: { ...options, maxEventSeconds: .15 } });
  assert.equal(r.events.length, 0);
  assert.ok(r.rejections.some((r) => r.reason === "event_timeout"));
});

test("repeated crossing dedupes without preventing a later independent sequence", () => {
  const ys = [.4, .48, .56, .58];
  const p = [...points(ys), ...points(ys).map((p) => ({ ...p, time: p.time + .4 })),
    ...points(ys).map((p) => ({ ...p, time: p.time + 2 }))];
  const r = run(p);
  assert.equal(r.events.length, 2);
  assert.ok(r.rejections.some((r) => r.reason === "duplicate_crossing"));
});

test("bad sequence, missing evidence identity and unsafe options fail atomically", () => {
  for (const bad of [{ time: NaN }, { time: -.1 }, { observed: undefined }, { x: Infinity },
    { trackId: "track-b" }]) {
    const p = points([.4, .48, .56, .58]); Object.assign(p[2], bad);
    assert.throws(() => run(p), /INVALID|MIXED/);
  }
  assert.throws(() => run(points([.4, .48]).reverse()), /INVALID/);
  for (const extra of [{ minBelowObservations: 1 }, { maxGapSeconds: 0 },
    { toleranceWidths: 2 }, { dedupeSeconds: -1 }]) {
    assert.throws(() => run([], { options: { ...options, ...extra } }), /INVALID/);
  }
  assert.deepEqual(run([]).events, []);
});
