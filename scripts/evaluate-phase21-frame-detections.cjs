#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const TRUTH_SCHEMA = "basketcut.phase21.frame-truth.v1";
const REPORT_SCHEMA = "basketcut.phase21.detector-probe.v1";
const OUTPUT_SCHEMA = "basketcut.phase21.frame-evaluation.v1";
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const SHA256 = /^[0-9a-f]{64}$/i;
const GIT_COMMIT = /^[0-9a-f]{40}$/i;

class ContractError extends Error {}

function finite(value, label, minimum = null) {
  if (typeof value !== "number" || !Number.isFinite(value) || (minimum !== null && value < minimum)) {
    throw new ContractError(`${label} 必须是${minimum === null ? "" : `大于等于 ${minimum} 的`}有限数值`);
  }
  return value;
}

function validateBox(value, label, sourceSize) {
  if (!Array.isArray(value) || value.length !== 4) throw new ContractError(`${label} 必须是 xyxy 四元组`);
  const box = value.map((item, index) => finite(item, `${label}[${index}]`, 0));
  if (!(box[0] < box[2] && box[1] < box[3])) throw new ContractError(`${label} 必须具有正面积`);
  if (box[2] > sourceSize[0] || box[3] > sourceSize[1]) throw new ContractError(`${label} 超出原图边界`);
  return box;
}

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw new ContractError(`${label} 必须是正整数`);
  return value;
}

function validateModel(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) throw new ContractError("探针报告 model 非法");
  if (!GIT_COMMIT.test(model.originCommit || "")) throw new ContractError("探针报告 model.originCommit 必须是 40 位提交");
  if (!SHA256.test(model.sha256 || "")) throw new ContractError("探针报告缺少合法模型 SHA256");
  if (typeof model.ultralyticsVersion !== "string" || !model.ultralyticsVersion) {
    throw new ContractError("探针报告 model.ultralyticsVersion 缺失");
  }
  if (typeof model.torchVersion !== "string" || !model.torchVersion) throw new ContractError("探针报告 model.torchVersion 缺失");
  if (model.task !== "detect") throw new ContractError("探针报告 model.task 必须是 detect");
  if (JSON.stringify(model.names) !== JSON.stringify({ 0: "Basketball", 1: "Basketball Hoop" })) {
    throw new ContractError("探针报告 model.names 与固定类别不一致");
  }
  positiveInteger(model.parameterCount, "探针报告 model.parameterCount");
  if (!Array.isArray(model.stride) || model.stride.length === 0) throw new ContractError("探针报告 model.stride 非法");
  model.stride.forEach((value, index) => positiveInteger(value, `探针报告 model.stride[${index}]`));
}

function validateConfiguration(configuration) {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) {
    throw new ContractError("探针报告 configuration 非法");
  }
  if (typeof configuration.device !== "string" || !configuration.device) throw new ContractError("探针报告 configuration.device 缺失");
  const inputSize = positiveInteger(configuration.inputSize, "探针报告 configuration.inputSize");
  if (inputSize % 32 !== 0) throw new ContractError("探针报告 configuration.inputSize 必须能被 32 整除");
  const confidence = finite(configuration.confidence, "探针报告 configuration.confidence", 0);
  if (confidence <= 0 || confidence > 1) throw new ContractError("探针报告 configuration.confidence 必须在 (0,1] 内");
  const iou = finite(configuration.iou, "探针报告 configuration.iou", 0);
  if (iou <= 0 || iou > 1) throw new ContractError("探针报告 configuration.iou 必须在 (0,1] 内");
  positiveInteger(configuration.batch, "探针报告 configuration.batch");
  const expectedPreprocessing = {
    decodedArray: "BGR uint8",
    modelColor: "RGB (Ultralytics internal conversion)",
    resize: "Ultralytics letterbox",
  };
  if (JSON.stringify(configuration.preprocessing) !== JSON.stringify(expectedPreprocessing)) {
    throw new ContractError("探针报告 preprocessing 与固定契约不一致");
  }
  if (configuration.nms?.classAgnostic !== false || configuration.nms?.maxDetections !== 300) {
    throw new ContractError("探针报告 NMS 与固定契约不一致");
  }
  if (configuration.outputCoordinates !== "original source pixels xyxy") {
    throw new ContractError("探针报告输出坐标契约不一致");
  }
  if (configuration.training !== false || configuration.modelEnabledInProduct !== false) {
    throw new ContractError("探针报告越过离线评估边界");
  }
  return confidence;
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new ContractError(`${label} 无法解析：${error.message}`);
  }
}

function loadTruth(file) {
  const data = readJson(file, "真值");
  if (data?.schemaVersion !== TRUTH_SCHEMA) throw new ContractError(`真值 schemaVersion 必须是 ${TRUTH_SCHEMA}`);
  if (!SAFE_ID.test(data.datasetId || "")) throw new ContractError("真值 datasetId 非法");
  if (!SHA256.test(data.videoIdentity || "")) throw new ContractError("真值 videoIdentity 必须是 SHA256");
  if (!Array.isArray(data.sourceSize) || data.sourceSize.length !== 2) throw new ContractError("真值 sourceSize 非法");
  const sourceSize = data.sourceSize.map((value, index) => finite(value, `sourceSize[${index}]`, 1));
  const evaluationRegion = validateBox(data.evaluationRegion, "evaluationRegion", sourceSize);
  if (!Array.isArray(data.frames) || data.frames.length === 0) throw new ContractError("真值 frames 必须是非空数组");
  const ids = new Set();
  const objectIds = new Set();
  const frames = data.frames.map((frame, frameIndex) => {
    const label = `frames[${frameIndex}]`;
    if (!SAFE_ID.test(frame?.id || "") || ids.has(frame.id)) throw new ContractError(`${label}.id 非法或重复`);
    ids.add(frame.id);
    const status = frame.status;
    if (!['accepted', 'excluded'].includes(status)) throw new ContractError(`${label}.status 非法`);
    if (status === 'excluded' && !SAFE_ID.test(frame.excludeReason || "")) {
      throw new ContractError(`${label}.excludeReason 缺失`);
    }
    const objects = status === 'accepted' ? frame.objects : [];
    if (status === 'accepted' && !Array.isArray(objects)) throw new ContractError(`${label}.objects 必须是数组`);
    return {
      id: frame.id,
      timeSeconds: finite(frame.timeSeconds, `${label}.timeSeconds`, 0),
      status,
      excludeReason: status === 'excluded' ? frame.excludeReason : null,
      objects: (objects || []).map((object, objectIndex) => {
        const objectLabel = `${label}.objects[${objectIndex}]`;
        if (!SAFE_ID.test(object?.id || "") || objectIds.has(object.id)) {
          throw new ContractError(`${objectLabel}.id 非法或重复`);
        }
        objectIds.add(object.id);
        if (!['active_shot', 'other_ball'].includes(object.role)) throw new ContractError(`${objectLabel}.role 非法`);
        if (!['visible', 'partial'].includes(object.visibility)) throw new ContractError(`${objectLabel}.visibility 非法`);
        const box = validateBox(object.boxSourcePixels, `${objectLabel}.boxSourcePixels`, sourceSize);
        const centerX = (box[0] + box[2]) / 2;
        const centerY = (box[1] + box[3]) / 2;
        if (!(centerX >= evaluationRegion[0] && centerX <= evaluationRegion[2]
          && centerY >= evaluationRegion[1] && centerY <= evaluationRegion[3])) {
          throw new ContractError(`${objectLabel} 中心不在 evaluationRegion 内`);
        }
        return { id: object.id, role: object.role, visibility: object.visibility, boxSourcePixels: box };
      }),
    };
  });
  return { ...data, sourceSize, evaluationRegion, frames, videoIdentity: data.videoIdentity.toLowerCase() };
}

function modelIdentity(model) {
  return JSON.stringify({
    originCommit: model?.originCommit,
    sha256: model?.sha256,
    ultralyticsVersion: model?.ultralyticsVersion,
    task: model?.task,
    names: model?.names,
    parameterCount: model?.parameterCount,
    stride: model?.stride,
  });
}

function loadProbeReport(file, truth) {
  const data = readJson(file, "探针报告");
  if (data?.schemaVersion !== REPORT_SCHEMA) throw new ContractError(`探针报告 schemaVersion 必须是 ${REPORT_SCHEMA}`);
  if (!SAFE_ID.test(data.datasetId || "")) throw new ContractError("探针报告 datasetId 非法");
  if (data.videoIdentity?.toLowerCase() !== truth.videoIdentity) throw new ContractError("探针报告与真值的视频身份不一致");
  validateModel(data.model);
  if (!Array.isArray(data.frames)) throw new ContractError("探针报告 frames 非法");
  validateConfiguration(data.configuration);
  const truthById = new Map(truth.frames.map((frame) => [frame.id, frame]));
  const seen = new Set();
  for (const [index, frame] of data.frames.entries()) {
    const expected = truthById.get(frame?.id);
    if (!expected || seen.has(frame.id)) throw new ContractError(`探针报告 frames[${index}] 身份未知或重复`);
    seen.add(frame.id);
    const frameTime = finite(frame.timeSeconds, `帧 ${frame.id}.timeSeconds`, 0);
    if (Math.abs(frameTime - expected.timeSeconds) > 1e-6) throw new ContractError(`帧 ${frame.id} 时间与真值不一致`);
    if (JSON.stringify(frame.sourceSize) !== JSON.stringify(truth.sourceSize)) throw new ContractError(`帧 ${frame.id} 原图尺寸不一致`);
    if (frame.crop !== null) {
      const crop = frame.crop;
      if (!crop || ![crop.x, crop.y, crop.width, crop.height].every(Number.isInteger)
        || crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0) {
        throw new ContractError(`帧 ${frame.id} crop 非法`);
      }
      const cropBox = [crop.x, crop.y, crop.x + crop.width, crop.y + crop.height];
      if (cropBox[2] > truth.sourceSize[0] || cropBox[3] > truth.sourceSize[1]) {
        throw new ContractError(`帧 ${frame.id} crop 超出原图边界`);
      }
      if (cropBox[0] > truth.evaluationRegion[0] || cropBox[1] > truth.evaluationRegion[1]
        || cropBox[2] < truth.evaluationRegion[2] || cropBox[3] < truth.evaluationRegion[3]) {
        throw new ContractError(`帧 ${frame.id} crop 未完整覆盖 evaluationRegion`);
      }
    }
    if (!Array.isArray(frame.detections)) throw new ContractError(`帧 ${frame.id} detections 非法`);
    for (const [detectionIndex, detection] of frame.detections.entries()) {
      validateBox(detection.boxSourcePixels, `帧 ${frame.id} detections[${detectionIndex}]`, truth.sourceSize);
      const confidence = finite(detection.confidence, `帧 ${frame.id} detections[${detectionIndex}].confidence`, 0);
      if (confidence > 1) throw new ContractError(`帧 ${frame.id} detections[${detectionIndex}].confidence 必须小于等于 1`);
      if (![0, 1].includes(detection.classId)) throw new ContractError(`帧 ${frame.id} detections[${detectionIndex}].classId 非法`);
      const expectedClassName = detection.classId === 0 ? "Basketball" : "Basketball Hoop";
      if (detection.className !== expectedClassName) throw new ContractError(`帧 ${frame.id} detections[${detectionIndex}].className 非法`);
    }
  }
  if (seen.size !== truth.frames.length) throw new ContractError("探针报告未覆盖全部真值帧");
  return data;
}

function boxIou(left, right) {
  const x1 = Math.max(left[0], right[0]);
  const y1 = Math.max(left[1], right[1]);
  const x2 = Math.min(left[2], right[2]);
  const y2 = Math.min(left[3], right[3]);
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const leftArea = (left[2] - left[0]) * (left[3] - left[1]);
  const rightArea = (right[2] - right[0]) * (right[3] - right[1]);
  return intersection / (leftArea + rightArea - intersection);
}

function centerInRegion(box, region) {
  const x = (box[0] + box[2]) / 2;
  const y = (box[1] + box[3]) / 2;
  return x >= region[0] && x <= region[2] && y >= region[1] && y <= region[3];
}

function safeRatio(numerator, denominator) {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(6));
}

function evaluateReport(truth, report, confidence, iouThreshold) {
  const reportById = new Map(report.frames.map((frame) => [frame.id, frame]));
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let activeTotal = 0;
  let activeMatched = 0;
  const activeVisibility = { visible: { total: 0, matched: 0 }, partial: { total: 0, matched: 0 } };
  let acceptedFrames = 0;
  const misses = [];
  const falsePositives = [];
  for (const frameTruth of truth.frames) {
    if (frameTruth.status !== 'accepted') continue;
    acceptedFrames += 1;
    const predictions = reportById.get(frameTruth.id).detections
      .filter((item) => item.classId === 0 && item.confidence >= confidence
        && centerInRegion(item.boxSourcePixels, truth.evaluationRegion))
      .sort((left, right) => right.confidence - left.confidence);
    const unmatched = new Set(frameTruth.objects.map((_, index) => index));
    for (const prediction of predictions) {
      let bestIndex = null;
      let bestIou = -1;
      for (const index of unmatched) {
        const value = boxIou(prediction.boxSourcePixels, frameTruth.objects[index].boxSourcePixels);
        if (value > bestIou) { bestIou = value; bestIndex = index; }
      }
      if (bestIndex !== null && bestIou >= iouThreshold) {
        tp += 1;
        unmatched.delete(bestIndex);
        if (frameTruth.objects[bestIndex].role === 'active_shot') {
          activeMatched += 1;
          activeVisibility[frameTruth.objects[bestIndex].visibility].matched += 1;
        }
      } else {
        fp += 1;
        falsePositives.push({ frameId: frameTruth.id, confidence: prediction.confidence, boxSourcePixels: prediction.boxSourcePixels });
      }
    }
    for (const index of unmatched) {
      fn += 1;
      const object = frameTruth.objects[index];
      misses.push({ frameId: frameTruth.id, objectId: object.id, role: object.role, visibility: object.visibility });
    }
    for (const object of frameTruth.objects.filter((item) => item.role === 'active_shot')) {
      activeTotal += 1;
      activeVisibility[object.visibility].total += 1;
    }
  }
  const inference = report.frames.map((frame) => frame.speedMs?.inference).filter(Number.isFinite);
  return {
    confidence,
    iouThreshold,
    acceptedFrames,
    truthObjects: tp + fn,
    tp, fp, fn,
    precision: safeRatio(tp, tp + fp),
    recall: safeRatio(tp, tp + fn),
    f1: safeRatio(2 * tp, 2 * tp + fp + fn),
    activeShot: {
      total: activeTotal,
      matched: activeMatched,
      recall: safeRatio(activeMatched, activeTotal),
      byVisibility: Object.fromEntries(Object.entries(activeVisibility).map(([key, value]) => [key, {
        ...value,
        recall: safeRatio(value.matched, value.total),
      }])),
    },
    averageInferenceMsPerImage: inference.length ? Number((inference.reduce((a, b) => a + b, 0) / inference.length).toFixed(6)) : null,
    misses,
    falsePositives,
  };
}

function compare(truth, reports, confidenceThresholds, iouThreshold) {
  const identity = modelIdentity(reports[0].data.model);
  if (reports.some((item) => modelIdentity(item.data.model) !== identity)) throw new ContractError("对照报告模型身份不一致");
  const minimum = Math.min(...confidenceThresholds);
  for (const item of reports) {
    if (item.data.configuration?.confidence > minimum) throw new ContractError(`报告 ${item.label} 未保留最低阈值所需检测框`);
  }
  const excludedReasons = {};
  for (const frame of truth.frames.filter((item) => item.status === 'excluded')) {
    excludedReasons[frame.excludeReason] = (excludedReasons[frame.excludeReason] || 0) + 1;
  }
  return {
    schemaVersion: OUTPUT_SCHEMA,
    datasetId: truth.datasetId,
    videoIdentity: truth.videoIdentity,
    model: reports[0].data.model,
    evaluationRegion: truth.evaluationRegion,
    annotationPolicy: truth.annotationPolicy,
    frameCounts: {
      total: truth.frames.length,
      accepted: truth.frames.filter((item) => item.status === 'accepted').length,
      excluded: truth.frames.filter((item) => item.status === 'excluded').length,
      excludedReasons,
    },
    comparisons: reports.map((item) => ({
      label: item.label,
      probeDatasetId: item.data.datasetId,
      configuration: item.data.configuration,
      metrics: confidenceThresholds.map((confidence) => evaluateReport(truth, item.data, confidence, iouThreshold)),
    })),
    limitations: [
      "开发视频的小样本帧级诊断，不是独立模型准入结果",
      "active_shot 只评估可见且可可靠判框的目标球",
      "Ultralytics speedMs 是库内每图统计，不等于整段端到端耗时",
    ],
  };
}

function writeExclusive(file, data) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  let failed = false;
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fs.fsyncSync(fd);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    fs.closeSync(fd);
    if (failed) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

function pathExists(file) {
  try { fs.lstatSync(file); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function parseArgs(argv) {
  const result = { reports: [], thresholds: [0.05, 0.1, 0.25, 0.5], iou: 0.3 };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1];
    if (key === '--truth') { result.truth = value; index += 1; }
    else if (key === '--report') { result.reports.push(value); index += 1; }
    else if (key === '--label') { result.labels = [...(result.labels || []), value]; index += 1; }
    else if (key === '--output') { result.output = value; index += 1; }
    else if (key === '--thresholds') { result.thresholds = value.split(',').map(Number); index += 1; }
    else if (key === '--iou') { result.iou = Number(value); index += 1; }
    else if (key === '--help') { result.help = true; }
    else throw new ContractError(`未知参数：${key}`);
  }
  return result;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("用法：evaluate-phase21-frame-detections.cjs --truth FILE --report FILE --label NAME [--report FILE --label NAME] --output FILE [--thresholds 0.05,0.1,0.25,0.5] [--iou 0.3]");
    console.log("只读取本地帧级真值与探针报告；不运行检测、不训练、不启用产品模型。");
    return 0;
  }
  if (!args.truth || !args.output || args.reports.length === 0 || args.reports.length !== args.labels?.length) {
    throw new ContractError("必须提供 truth、至少一组同数量的 report/label 以及 output");
  }
  if (args.labels.some((label) => !SAFE_ID.test(label)) || new Set(args.labels).size !== args.labels.length) {
    throw new ContractError("label 必须安全且不可重复");
  }
  if (!args.thresholds.length || args.thresholds.some((value) => !Number.isFinite(value) || value <= 0 || value > 1)) {
    throw new ContractError("thresholds 必须在 (0,1] 内");
  }
  if (!Number.isFinite(args.iou) || args.iou <= 0 || args.iou > 1) throw new ContractError("iou 必须在 (0,1] 内");
  const output = path.resolve(args.output);
  if (pathExists(output)) throw new ContractError("输出已存在，拒绝覆盖");
  const truth = loadTruth(path.resolve(args.truth));
  const reports = args.reports.map((file, index) => ({ label: args.labels[index], data: loadProbeReport(path.resolve(file), truth) }));
  const result = compare(truth, reports, args.thresholds, args.iou);
  writeExclusive(output, result);
  console.log(JSON.stringify({ ok: true, output, comparisons: result.comparisons.length }));
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = error instanceof ContractError ? 2 : 3;
  }
}

module.exports = { ContractError, boxIou, loadTruth, loadProbeReport, evaluateReport, compare, main };
