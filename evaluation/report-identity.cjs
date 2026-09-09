const { createHash } = require('node:crypto');

const isSha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const serialize = value => JSON.stringify(canonical(value));
const manifestDigest = manifest => createHash('sha256').update(serialize(manifest)).digest('hex');
const modelKeys = ['modelFile', 'modelSha256', 'modelVersion', 'featureVersion'];
function modelIdentity(value) {
  if (!value || !modelKeys.every(key => nonempty(value[key])) || !isSha256(value.modelSha256)) return null;
  return Object.fromEntries(modelKeys.map(key => [key, key === 'modelSha256' ? value[key].toLowerCase() : value[key]]));
}
function sameModel(a, b) {
  const left = modelIdentity(a), right = modelIdentity(b);
  return Boolean(left && right && serialize(left) === serialize(right));
}
function recordIdentity(record) {
  return {
    runId: record?.runId ?? null,
    models: Object.fromEntries(['eventScorer', 'temporalScorer'].map(source => [source, {
      status: record?.algorithm?.[source]?.status ?? null,
      identity: modelIdentity(record?.algorithm?.[source]),
    }])),
  };
}
function buildReportIdentity(manifest, baseline, candidate) {
  return {
    schemaVersion: 1,
    manifestSha256: manifestDigest(manifest),
    runs: manifest.videos.map(video => ({
      videoIdentity: video.videoIdentity,
      baseline: recordIdentity(baseline.get(video.videoIdentity)),
      candidate: recordIdentity(candidate.get(video.videoIdentity)),
    })).sort((a, b) => a.videoIdentity.localeCompare(b.videoIdentity)),
  };
}
// Expected binding comes from the caller's selected evaluation, never defaulted from the report.
function validateReportIdentity({ report, expected, source, candidate, baseline }) {
  const fail = detail => ({ ok: false, detail });
  if (!['eventScorer', 'temporalScorer'].includes(source)) return fail('缺少或非法被比较模型来源');
  const binding = report?.evaluationIdentity;
  if (binding?.schemaVersion !== 1 || !isSha256(expected?.manifestSha256) || binding.manifestSha256 !== expected.manifestSha256) return fail('评估清单哈希缺失或不匹配');
  if (!nonempty(report.datasetId) || report.datasetId !== baseline?.datasetId) return fail('评估集身份缺失或不匹配');
  if (!Array.isArray(binding.runs) || binding.runs.length === 0 || !Array.isArray(expected.runs)) return fail('检测批次绑定缺失');
  if (binding.runs.some(row => !row || typeof row !== 'object') || expected.runs.some(row => !row || typeof row !== 'object')) return fail('检测批次条目非法');
  const runs = binding.runs.map(row => ({videoIdentity:row.videoIdentity,baselineRunId:row.baseline?.runId,candidateRunId:row.candidate?.runId}));
  const sorted = rows => [...rows].sort((a,b) => String(a.videoIdentity).localeCompare(String(b.videoIdentity)));
  if (runs.some(row => !Object.values(row).every(nonempty)) || new Set(runs.map(row=>row.videoIdentity)).size !== runs.length || serialize(sorted(runs)) !== serialize(sorted(expected.runs))) return fail('视频或检测批次缺失/不匹配');
  if (report.exclusions?.excludedCount !== 0 || report.exclusions?.sideChannelCount !== 0 || report.exclusions?.includedCount !== runs.length) return fail('模型比较未覆盖完整选定评估集');
  if (!Array.isArray(report.admissionWarnings) || report.admissionWarnings.some(warning => !warning || warning.source === source)) return fail('准入警告缺失/非法或被比较来源元信息不完整，不具备模型版本比较资格');
  for (const row of binding.runs) {
    for (const side of ['baseline','candidate']) {
      const model = row[side]?.models?.[source];
      if (model?.status !== 'executed' || !sameModel(model.identity, side === 'candidate' ? candidate : baseline)) return fail(`${row.videoIdentity} ${side} ${source} 模型未执行或版本/哈希身份不匹配`);
    }
  }
  return {ok:true,detail:'评估清单、视频、批次与两侧模型来源/版本/哈希绑定一致（调用方提供的证据，非签名认证）'};
}
module.exports = { isSha256, modelIdentity, manifestDigest, buildReportIdentity, validateReportIdentity };
