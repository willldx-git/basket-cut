const {compareRuns} = require('../../evaluation/compare.cjs');
const {manifestDigest} = require('../../evaluation/report-identity.cjs');
const manifest = require('../../evaluation/fixtures/manifest-fake-broad.json');
const baseline = require('../../evaluation/fixtures/baseline-fake-broad.json');
const candidate = require('../../evaluation/fixtures/candidate-fake-broad-pass.json');
function evaluationRequest() {
  const model={modelVersion:'1.2.0',featureVersion:'motion-grid-v1',modelFile:'goal-temporal-motion.onnx',modelSha256:'a'.repeat(64),schema:{featureCount:96,inputNames:['motion_grid'],outputNames:['goal_score']}};
  const old={...model,modelVersion:'1.1.0',modelSha256:'b'.repeat(64),datasetId:manifest.datasetId};
  const b={...baseline,algorithm:{...baseline.algorithm,eventScorer:{...old,status:'executed'}}};
  const c={...candidate,algorithm:{...candidate.algorithm,eventScorer:{...model,status:'executed'}}};
  return {candidate:model,currentBaseline:old,expectedSha256:model.modelSha256,requiredFeatureVersion:model.featureVersion,expectedSchema:model.schema,
    currentAlgorithmVersion:'2.0.0',algorithmCompat:{minVersion:'2.0.0',maxVersion:'2.1.0'},comparisonSource:'eventScorer',
    expectedEvaluation:{manifestSha256:manifestDigest(manifest),runs:[{videoIdentity:baseline.videoIdentity,baselineRunId:baseline.runId,candidateRunId:candidate.runId}]},
    evaluationReport:compareRuns({manifest,baselineRecords:{[b.videoIdentity]:b},candidateRecords:{[c.videoIdentity]:c}}),
    authorization:{status:'granted',grantedBy:'FICTIONAL',reference:'fictional test only'}};
}
module.exports={evaluationRequest};
