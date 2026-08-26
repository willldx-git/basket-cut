const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const FEATURE_NAMES = [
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

function featureVector(event) {
  return FEATURE_NAMES.map((name) => {
    const value = Number(event[name]) || 0;
    return name === "verticalToHorizontalRatio" ? Math.log1p(value) : value;
  });
}

function buildRows(report) {
  const rows = [];
  for (const video of report.videos) {
    for (const match of video.matches || []) rows.push({ videoId: video.id, label: 1, features: featureVector(match.event) });
    for (const event of video.falsePositiveEvents || []) rows.push({ videoId: video.id, label: 0, features: featureVector(event) });
  }
  return rows;
}

function trainLogistic(rows, { iterations = 8000, learningRate = 0.03, l2 = 0.03 } = {}) {
  if (!rows.length) throw new Error("没有可训练的事件样本");
  const dimension = FEATURE_NAMES.length;
  const means = Array(dimension).fill(0);
  const scales = Array(dimension).fill(0);
  for (const row of rows) row.features.forEach((value, index) => { means[index] += value / rows.length; });
  for (const row of rows) row.features.forEach((value, index) => { scales[index] += ((value - means[index]) ** 2) / rows.length; });
  for (let index = 0; index < dimension; index += 1) scales[index] = Math.sqrt(scales[index]) || 1;
  const standardized = rows.map((row) => ({
    ...row,
    values: row.features.map((value, index) => (value - means[index]) / scales[index]),
  }));
  const positiveCount = standardized.filter((row) => row.label === 1).length;
  const negativeCount = standardized.length - positiveCount;
  if (!positiveCount || !negativeCount) throw new Error("训练集必须同时包含进球和误报样本");
  const weights = Array(dimension + 1).fill(0);
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const gradients = Array(dimension + 1).fill(0);
    for (const row of standardized) {
      const linear = weights[0] + row.values.reduce((sum, value, index) => sum + value * weights[index + 1], 0);
      const probability = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, linear))));
      const classWeight = row.label ? standardized.length / (2 * positiveCount) : standardized.length / (2 * negativeCount);
      const error = (probability - row.label) * classWeight;
      gradients[0] += error;
      row.values.forEach((value, index) => { gradients[index + 1] += error * value; });
    }
    for (let index = 0; index < weights.length; index += 1) {
      gradients[index] /= standardized.length;
      if (index > 0) gradients[index] += l2 * weights[index];
      weights[index] -= learningRate * gradients[index];
    }
  }
  return { means, scales, weights };
}

function probability(model, row) {
  const values = row.features.map((value, index) => (value - model.means[index]) / model.scales[index]);
  const linear = model.weights[0] + values.reduce((sum, value, index) => sum + value * model.weights[index + 1], 0);
  return 1 / (1 + Math.exp(-linear));
}

function metrics(rows, model, threshold) {
  const counts = { truePositive: 0, falsePositive: 0, falseNegative: 0, trueNegative: 0 };
  for (const row of rows) {
    const predicted = probability(model, row) >= threshold;
    if (predicted && row.label) counts.truePositive += 1;
    else if (predicted) counts.falsePositive += 1;
    else if (row.label) counts.falseNegative += 1;
    else counts.trueNegative += 1;
  }
  return {
    ...counts,
    recall: counts.truePositive / Math.max(1, counts.truePositive + counts.falseNegative),
    precision: counts.truePositive / Math.max(1, counts.truePositive + counts.falsePositive),
    accuracy: (counts.truePositive + counts.trueNegative) / Math.max(1, rows.length),
  };
}

function leaveOneVideoOut(rows, threshold) {
  const videoIds = [...new Set(rows.map((row) => row.videoId))];
  return videoIds.map((videoId) => {
    const trainingRows = rows.filter((row) => row.videoId !== videoId);
    const validationRows = rows.filter((row) => row.videoId === videoId);
    return { videoId, ...metrics(validationRows, trainLogistic(trainingRows), threshold) };
  });
}

function main() {
  const reportPath = path.join(ROOT, "artifacts", "real-regression", "latest.json");
  if (!fs.existsSync(reportPath)) throw new Error("缺少调参集回归报告，请先运行 npm run test:real");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const rows = buildRows(report);
  const threshold = 0.3;
  const trained = trainLogistic(rows);
  const model = {
    schemaVersion: 1,
    modelType: "standardized-logistic-regression",
    activation: "shadow",
    trainedAt: new Date().toISOString(),
    sourceReportGeneratedAt: report.generatedAt,
    threshold,
    featureNames: FEATURE_NAMES,
    featureTransforms: { verticalToHorizontalRatio: "log1p" },
    means: trained.means.map((value) => Number(value.toFixed(8))),
    scales: trained.scales.map((value) => Number(value.toFixed(8))),
    weights: trained.weights.map((value) => Number(value.toFixed(8))),
    dataset: {
      videos: [...new Set(rows.map((row) => row.videoId))],
      positiveEvents: rows.filter((row) => row.label === 1).length,
      negativeEvents: rows.filter((row) => row.label === 0).length,
    },
    trainingMetrics: metrics(rows, trained, threshold),
    leaveOneVideoOut: leaveOneVideoOut(rows, threshold),
    note: "影子模式只记录分数，不参与候选过滤。跨视频验证稳定前不得切换为 active。",
  };
  const outputPath = path.join(ROOT, "electron", "vision", "models", "goal-event-logistic.json");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(model, null, 2)}\n`);
  console.log(`模型已写入 ${path.relative(ROOT, outputPath)}`);
  console.log(`训练样本：${model.dataset.positiveEvents} 个进球，${model.dataset.negativeEvents} 个误报`);
  console.log(`训练集阈值 ${threshold}：召回率 ${(model.trainingMetrics.recall * 100).toFixed(1)}%，精确率 ${(model.trainingMetrics.precision * 100).toFixed(1)}%`);
  for (const result of model.leaveOneVideoOut) {
    console.log(`留出 ${result.videoId}.mp4：召回率 ${(result.recall * 100).toFixed(1)}%，精确率 ${(result.precision * 100).toFixed(1)}%`);
  }
}

if (require.main === module) main();

module.exports = { FEATURE_NAMES, featureVector, buildRows, trainLogistic, probability, metrics, leaveOneVideoOut };
