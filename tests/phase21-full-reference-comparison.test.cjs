const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArguments, metricsFor, compareMetrics }
  = require("../scripts/run-phase21-full-reference-comparison.cjs");

test("full comparison uses fixed two-second one-to-one metrics", () => {
  const result = metricsFor([10, 20, 30], [
    { eventTime: 9 }, { eventTime: 11 }, { eventTime: 22 }, { eventTime: 40 },
  ]);
  assert.equal(result.tp, 2);
  assert.equal(result.fp, 2);
  assert.equal(result.fn, 1);
  assert.deepEqual(result.missedTruthTimes, [30]);
  assert.deepEqual(result.falsePositiveTimes, [11, 40]);
  assert.equal(result.precision, .5);
  assert.equal(result.recall, .666667);
});

test("full comparison reports lost and gained truth without net-count masking", () => {
  const result = compareMetrics([10, 20, 30],
    [{ eventTime: 10 }, { eventTime: 20 }], [{ eventTime: 20 }, { eventTime: 30 }]);
  assert.deepEqual(result.lostTruthTimes, [10]);
  assert.deepEqual(result.gainedTruthTimes, [30]);
  assert.equal(result.baseline.tp, result.withReference.tp);
});

test("CLI requires absolute paths and refuses an existing report before scanning", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-full-reference-"));
  try {
    const manifest = path.join(directory, "input.json");
    const output = path.join(directory, "report.json");
    fs.writeFileSync(output, "keep");
    assert.throws(() => parseArguments(["--manifest", "relative.json", "--output", output]), /manifest/);
    assert.throws(() => parseArguments(["--manifest", manifest, "--output", "relative.json"]), /output/);
    assert.throws(() => parseArguments(["--manifest", manifest, "--output", output]), /拒绝覆盖/);
    assert.equal(fs.readFileSync(output, "utf8"), "keep");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
