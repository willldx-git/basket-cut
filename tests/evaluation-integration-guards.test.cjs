const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {compareRuns} = require('../evaluation/compare.cjs');
const {validateActivationRequest} = require('../evaluation/model-version.cjs');
const {evaluationRequest} = require('./helpers/evaluation-request.cjs');
const m = require('../evaluation/fixtures/manifest-fake-broad.json');
const b = require('../evaluation/fixtures/baseline-fake-broad.json');
const c = require('../evaluation/fixtures/candidate-fake-broad-pass.json');
const compare = (manifest, baseline, candidate) => compareRuns({manifest,baselineRecords:{[b.videoIdentity]:baseline},candidateRecords:{[c.videoIdentity]:candidate}});
const legacyRequest = () => ({candidate:{modelVersion:'9.9.9',featureVersion:'fake',modelFile:'UNRELATED.onnx',modelSha256:'a'.repeat(64),schema:{featureCount:1,inputNames:['x'],outputNames:['y']}},expectedSha256:'a'.repeat(64),requiredFeatureVersion:'fake',expectedSchema:{featureCount:1,inputNames:['x'],outputNames:['y']},evaluationReport:compare(m,b,c),currentBaseline:{modelVersion:'1',datasetId:m.datasetId},authorization:{status:'granted',grantedBy:'FICTIONAL',reference:'test'}});
test('C-01: unrelated model cannot borrow a detection report',()=>{
 assert.equal(validateActivationRequest(legacyRequest()).state,'rejected');
});
test('C-01: actual comparator output admits the bound model, not unrelated warnings',()=>{
 const request=evaluationRequest();assert.equal(request.evaluationReport.verdict,'offline_pass');
 assert.equal(validateActivationRequest(request).state,'active');
 request.evaluationReport.admissionWarnings.push({source:'temporalScorer',detail:'unrelated optional source'});
 assert.equal(validateActivationRequest(request).state,'active');
 request.evaluationReport.admissionWarnings.push({source:'eventScorer',detail:'compared source incomplete'});
 assert.equal(validateActivationRequest(request).state,'rejected');
});
for(const [name,change] of Object.entries({
 'wrong model':r=>{r.candidate.modelFile='another.onnx';},
 'wrong hash':r=>{r.candidate.modelSha256=r.expectedSha256='c'.repeat(64);},
 'wrong batch':r=>{r.expectedEvaluation.runs[0].candidateRunId='other-run';},
 'wrong manifest':r=>{r.expectedEvaluation.manifestSha256='d'.repeat(64);},
 'missing identity':r=>{delete r.evaluationReport.evaluationIdentity;},
 'empty expected batch':r=>{r.expectedEvaluation.runs=[];},
 'missing baseline identity':r=>{delete r.currentBaseline.modelFile;},
 'source not executed':r=>{r.evaluationReport.evaluationIdentity.runs[0].candidate.models.eventScorer.status='not_executed';},
 'source incomplete':r=>{r.evaluationReport.evaluationIdentity.runs[0].baseline.models.eventScorer.status='metadata_incomplete';},
 'missing feature contract':r=>{r.requiredFeatureVersion=null;},
 'empty schema':r=>{r.expectedSchema={};},
 'invalid schema type':r=>{r.expectedSchema.inputNames='motion_grid';},
 'empty schema names':r=>{r.expectedSchema.outputNames=[];},
 'missing algorithm contract':r=>{r.algorithmCompat=null;},
 'wrong running algorithm':r=>{r.currentAlgorithmVersion='3.0.0';},
 'invalid batch entry':r=>{r.evaluationReport.evaluationIdentity.runs=[null];},
 'invalid warnings':r=>{r.evaluationReport.admissionWarnings={};},
})) test(`C-01/02: ${name} rejected from otherwise valid request`,()=>{
 const r=evaluationRequest();change(r);const result=validateActivationRequest(r);assert.equal(result.state,'rejected');assert.equal(result.currentModelUnchanged,true);
});
test('C-03: identical times in different videos cannot hide a lost hit',()=>{
 const manifest=structuredClone(m);manifest.evaluationProfile='core-66';
 manifest.videos.push({...structuredClone(manifest.videos[0]),videoId:'other',videoIdentity:'other'});
 const empty={...b,candidates:[]},hit={...b,candidates:[{eventTime:10}]};
 const report=compareRuns({manifest,baselineRecords:{[b.videoIdentity]:hit,other:{...empty,videoIdentity:'other'}},candidateRecords:{[b.videoIdentity]:empty,other:{...hit,videoIdentity:'other'}}});
 assert.equal(report.verdict,'offline_fail');assert.equal(report.hitChanges.lost[0].videoIdentity,b.videoIdentity);
});
for (const kind of ['parent-link','directory-input','existing-report','new-output']) test(`C-04: ${kind} output behavior`,()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'basketcut-output-test-'));
 try {
  const input=path.join(dir,'manifest.json'),bytes=JSON.stringify(m);fs.writeFileSync(input,bytes);
  let out=path.join(dir,'report.json');
  let baseline=path.resolve(__dirname,'../evaluation/fixtures/baseline-fake-broad.json');
  if(kind==='parent-link'){fs.symlinkSync(dir,path.join(dir,'alias'));out=path.join(dir,'alias','manifest.json');}
  if(kind==='existing-report')fs.writeFileSync(out,'existing report');
  if(kind==='directory-input'){baseline=path.join(dir,'records');fs.mkdirSync(baseline);out=path.join(baseline,'b.json');fs.writeFileSync(out,JSON.stringify(b));}
  const before=fs.existsSync(out)?fs.readFileSync(out,'utf8'):null;
  const result=spawnSync(process.execPath,[path.resolve(__dirname,'../scripts/run-offline-evaluation.cjs'),'--manifest',input,'--baseline',baseline,'--candidate',path.resolve(__dirname,'../evaluation/fixtures/candidate-fake-broad-pass.json'),'--out',out,'--json'],{encoding:'utf8'});
  assert.equal(fs.readFileSync(input,'utf8'),bytes);
  assert.equal(result.status,kind==='new-output'?0:2);
  if(before!==null)assert.equal(fs.readFileSync(out,'utf8'),before);
  else assert.equal(JSON.parse(fs.readFileSync(out,'utf8')).verdict,'offline_pass');
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('C-02: hash is case insensitive and does not claim file IO',()=>{
 const r=evaluationRequest();r.candidate.modelSha256=r.candidate.modelSha256.toUpperCase();
 const result=validateActivationRequest(r);assert.equal(result.state,'active');assert.match(result.checks.find(x=>x.name==='sha256').detail,/未读取实际文件/);
});
test('C-02: empty contracts and invalid hash independently fail checks',()=>{
 const r=legacyRequest(); r.candidate.modelSha256=r.expectedSha256='NOT-A-HASH';r.candidate.schema=r.expectedSchema={};r.requiredFeatureVersion=null;
 const result=validateActivationRequest(r);
 for(const name of ['sha256','schema','feature_version','algorithm_compat','baseline_anchor']) assert.ok(result.blocking.includes(name),name);
});
test('C-03: core equal TP counts cannot compensate a lost existing goal',()=>{
 const manifest=structuredClone(m);manifest.evaluationProfile='core-66';manifest.videos[0].durationSeconds=1400;
 const truth=Array.from({length:66},(_,i)=>10+i*20);manifest.videos[0].groundTruthEvents=truth;
 const report=compare(manifest,{...b,candidates:truth.slice(0,65).map(eventTime=>({eventTime}))},{...c,candidates:truth.slice(1).map(eventTime=>({eventTime}))});
 assert.equal(report.verdict,'offline_fail');
 assert.deepEqual(report.hitChanges.lost.map(x=>x.truthTime),[10]);
 assert.deepEqual(report.hitChanges.gained.map(x=>x.truthTime),[1310]);
});
test('C-03: net gain still fails if an old hit is lost; preserved hits may pass',()=>{
 const manifest=structuredClone(m);manifest.evaluationProfile='core-66';
 const records=times=>times.map(eventTime=>({eventTime}));
 assert.equal(compare(manifest,{...b,candidates:records([10,30])},{...c,candidates:records([30,50,70])}).verdict,'offline_fail');
 assert.equal(compare(manifest,{...b,candidates:records([10,30])},{...c,candidates:records([12,28,70])}).verdict,'offline_pass');
});
for(const kind of ['symlink','hardlink']) test(`C-04: ${kind} cannot overwrite input`,()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'basketcut-alias-test-'));
 try {
  const input=path.join(dir,'manifest.json'),out=path.join(dir,'report.json');const bytes=JSON.stringify(m);fs.writeFileSync(input,bytes);
  if(kind==='symlink')fs.symlinkSync(input,out);else fs.linkSync(input,out);
  const result=spawnSync(process.execPath,[path.resolve(__dirname,'../scripts/run-offline-evaluation.cjs'),'--manifest',input,'--baseline',path.resolve(__dirname,'../evaluation/fixtures/baseline-fake-broad.json'),'--candidate',path.resolve(__dirname,'../evaluation/fixtures/candidate-fake-broad-pass.json'),'--out',out,'--json'],{encoding:'utf8'});
  assert.equal(fs.readFileSync(input,'utf8'),bytes);assert.equal(result.status,2);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
