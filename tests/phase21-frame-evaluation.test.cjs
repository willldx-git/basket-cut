const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const evaluator = require("../scripts/evaluate-phase21-frame-detections.cjs");

const script = path.resolve(__dirname, "../scripts/evaluate-phase21-frame-detections.cjs");
const videoIdentity = "a".repeat(64);
const model = {
  originCommit: "b".repeat(40), sha256: "c".repeat(64), ultralyticsVersion: "8.3.70", torchVersion: "2.14.0",
  task: "detect", names: { 0: "Basketball", 1: "Basketball Hoop" }, parameterCount: 3011238, stride: [8, 16, 32],
};

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-phase21-frame-eval-"));
  const truth = {
    schemaVersion: "basketcut.phase21.frame-truth.v1", datasetId: "fixture-v1", videoIdentity,
    sourceSize: [100, 100], evaluationRegion: [0, 0, 80, 80], annotationPolicy: { scope: "all-visible-basketballs" },
    frames: [
      { id: "positive", timeSeconds: 1, status: "accepted", objects: [{ id: "ball-1", role: "active_shot", visibility: "visible", boxSourcePixels: [10, 10, 30, 30] }] },
      { id: "negative", timeSeconds: 2, status: "accepted", objects: [] },
      { id: "uncertain", timeSeconds: 3, status: "excluded", excludeReason: "full_occlusion", objects: [{ id: "ignored", role: "active_shot", visibility: "visible", boxSourcePixels: [1, 1, 2, 2] }] },
    ],
  };
  const report = {
    schemaVersion: "basketcut.phase21.detector-probe.v1", datasetId: "probe-v1", videoIdentity, model,
    configuration: {
      device: "cpu", inputSize: 640, confidence: 0.05, iou: 0.7, batch: 4,
      preprocessing: { decodedArray: "BGR uint8", modelColor: "RGB (Ultralytics internal conversion)", resize: "Ultralytics letterbox" },
      nms: { classAgnostic: false, maxDetections: 300 }, outputCoordinates: "original source pixels xyxy",
      training: false, modelEnabledInProduct: false,
    },
    frames: [
      { id: "positive", timeSeconds: 1, sourceSize: [100, 100], crop: null, speedMs: { inference: 4 }, detections: [
        { classId: 0, className: "Basketball", confidence: 0.9, boxSourcePixels: [11, 11, 29, 29] },
        { classId: 0, className: "Basketball", confidence: 0.2, boxSourcePixels: [50, 50, 60, 60] },
      ] },
      { id: "negative", timeSeconds: 2, sourceSize: [100, 100], crop: null, speedMs: { inference: 6 }, detections: [] },
      { id: "uncertain", timeSeconds: 3, sourceSize: [100, 100], crop: null, speedMs: { inference: 5 }, detections: [{ classId: 0, className: "Basketball", confidence: 0.99, boxSourcePixels: [1, 1, 3, 3] }] },
    ],
  };
  const truthPath = path.join(directory, "truth.json"); const reportPath = path.join(directory, "report.json");
  fs.writeFileSync(truthPath, JSON.stringify(truth)); fs.writeFileSync(reportPath, JSON.stringify(report));
  return { directory, truth, report, truthPath, reportPath };
}

test("boxIou 对相同、部分重叠和分离框给出稳定结果", () => {
  assert.equal(evaluator.boxIou([0, 0, 10, 10], [0, 0, 10, 10]), 1);
  assert.equal(evaluator.boxIou([0, 0, 10, 10], [5, 5, 15, 15]), 25 / 175);
  assert.equal(evaluator.boxIou([0, 0, 2, 2], [3, 3, 4, 4]), 0);
});

test("评估区分全部篮球框与 active_shot，并排除不确定帧", () => {
  const item = fixture();
  try {
    const truth = evaluator.loadTruth(item.truthPath); const report = evaluator.loadProbeReport(item.reportPath, truth);
    const metrics = evaluator.evaluateReport(truth, report, 0.05, 0.3);
    assert.deepEqual({ tp: metrics.tp, fp: metrics.fp, fn: metrics.fn }, { tp: 1, fp: 1, fn: 0 });
    assert.deepEqual(metrics.activeShot, {
      total: 1, matched: 1, recall: 1,
      byVisibility: { visible: { total: 1, matched: 1, recall: 1 }, partial: { total: 0, matched: 0, recall: null } },
    });
    assert.equal(metrics.acceptedFrames, 2);
    assert.equal(metrics.averageInferenceMsPerImage, 5);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("置信度扫描会移除低分误检且不改变真值", () => {
  const item = fixture();
  try {
    const truth = evaluator.loadTruth(item.truthPath); const report = evaluator.loadProbeReport(item.reportPath, truth);
    const low = evaluator.evaluateReport(truth, report, 0.05, 0.3); const high = evaluator.evaluateReport(truth, report, 0.5, 0.3);
    assert.equal(low.fp, 1); assert.equal(high.fp, 0); assert.equal(high.tp, 1); assert.equal(high.fn, 0);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("视频身份、帧时间和模型身份不一致时拒绝比较", () => {
  const item = fixture();
  try {
    const truth = evaluator.loadTruth(item.truthPath);
    item.report.videoIdentity = "d".repeat(64); fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /视频身份不一致/);
    item.report.videoIdentity = videoIdentity; item.report.frames[0].timeSeconds = 1.1; fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /时间与真值不一致/);
    item.report.frames[0].timeSeconds = 1; const other = structuredClone(item.report); other.model.sha256 = "e".repeat(64);
    assert.throws(() => evaluator.compare(truth, [{ label: "a", data: item.report }, { label: "b", data: other }], [0.05], 0.3), /模型身份不一致/);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("探针 crop 必须覆盖评估区，配置与检测置信度必须合法", () => {
  const item = fixture();
  try {
    const truth = evaluator.loadTruth(item.truthPath);
    item.report.frames[0].crop = { x: 0, y: 0, width: 40, height: 40 };
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /未完整覆盖 evaluationRegion/);
    item.report.frames[0].crop = null; item.report.configuration.confidence = 2;
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /必须在 \(0,1\] 内/);
    item.report.configuration.confidence = 0.05; item.report.frames[0].detections[0].classId = 7;
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /classId 非法/);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("探针模型身份、固定预处理和离线边界缺失时拒绝评估", () => {
  const item = fixture();
  try {
    const truth = evaluator.loadTruth(item.truthPath);
    delete item.report.model.parameterCount; fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /parameterCount 必须是正整数/);
    item.report.model.parameterCount = 3011238; item.report.configuration.preprocessing.resize = "stretch";
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /preprocessing 与固定契约不一致/);
    item.report.configuration.preprocessing.resize = "Ultralytics letterbox"; item.report.configuration.modelEnabledInProduct = true;
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /越过离线评估边界/);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("探针拒绝非法帧时间、越界 crop 与错配类别名", () => {
  const item = fixture();
  try {
    const truth = evaluator.loadTruth(item.truthPath);
    item.report.frames[0].timeSeconds = null; fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /timeSeconds 必须是/);
    item.report.frames[0].timeSeconds = 1; item.report.frames[0].crop = { x: 0, y: 0, width: 101, height: 100 };
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /crop 超出原图边界/);
    item.report.frames[0].crop = null; item.report.frames[0].detections[0].className = "Basketball Hoop";
    fs.writeFileSync(item.reportPath, JSON.stringify(item.report));
    assert.throws(() => evaluator.loadProbeReport(item.reportPath, truth), /className 非法/);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("CLI 新建只读评估报告并拒绝覆盖", () => {
  const item = fixture(); const output = path.join(item.directory, "evaluation.json");
  try {
    const args = [script, "--truth", item.truthPath, "--report", item.reportPath, "--label", "full", "--output", output, "--thresholds", "0.05,0.5", "--iou", "0.3"];
    const first = spawnSync("node", args, { encoding: "utf8" }); assert.equal(first.status, 0, first.stderr);
    const data = JSON.parse(fs.readFileSync(output, "utf8")); assert.equal(data.schemaVersion, "basketcut.phase21.frame-evaluation.v1");
    assert.equal(data.comparisons[0].metrics.length, 2); assert.equal(JSON.stringify(data).includes(item.directory), false);
    const second = spawnSync("node", args, { encoding: "utf8" }); assert.equal(second.status, 2); assert.match(second.stderr, /拒绝覆盖/);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});

test("CLI 拒绝不安全或重复 label，防止报告语义混淆", () => {
  const item = fixture(); const output = path.join(item.directory, "evaluation.json");
  try {
    const unsafe = spawnSync("node", [script, "--truth", item.truthPath, "--report", item.reportPath, "--label", "/private/full", "--output", output], { encoding: "utf8" });
    assert.equal(unsafe.status, 2); assert.match(unsafe.stderr, /label 必须安全且不可重复/);
    const duplicate = spawnSync("node", [script, "--truth", item.truthPath, "--report", item.reportPath, "--label", "same", "--report", item.reportPath, "--label", "same", "--output", output], { encoding: "utf8" });
    assert.equal(duplicate.status, 2); assert.match(duplicate.stderr, /label 必须安全且不可重复/);
  } finally { fs.rmSync(item.directory, { recursive: true, force: true }); }
});
