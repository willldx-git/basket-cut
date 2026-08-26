const model = require("./models/goal-event-logistic.json");

function featureValue(event, name) {
  const value = Number(event[name]) || 0;
  return model.featureTransforms?.[name] === "log1p" ? Math.log1p(value) : value;
}

function scoreGoalEvent(event) {
  const standardized = model.featureNames.map((name, index) => {
    const scale = model.scales[index] || 1;
    return (featureValue(event, name) - model.means[index]) / scale;
  });
  const linear = model.weights[0] + standardized.reduce((sum, value, index) => sum + value * model.weights[index + 1], 0);
  const score = 1 / (1 + Math.exp(-linear));
  return {
    score: Number(score.toFixed(4)),
    decision: score >= model.threshold ? "likely_goal" : "needs_review",
    threshold: model.threshold,
    mode: model.activation,
    modelType: model.modelType,
  };
}

function verifierMetadata() {
  return {
    modelType: model.modelType,
    mode: model.activation,
    threshold: model.threshold,
    trainedAt: model.trainedAt,
    positiveEvents: model.dataset.positiveEvents,
    negativeEvents: model.dataset.negativeEvents,
  };
}

module.exports = { scoreGoalEvent, verifierMetadata };
