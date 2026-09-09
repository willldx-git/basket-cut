/**
 * M5 · 模型版本启用 / 回退 —— 纯校验与状态机层（**不连接生产运行时**）。
 *
 * 本模块刻意做成纯函数：输入都是调用方显式传入的元数据，输出只是「能不能启用 / 要不要回退」的判定，
 * **不读、不写、不复制、不覆盖任何权重文件**，也不提供任何客户端「启用模型」入口。
 *
 * 为什么这样切：
 * - 启用模型是一件不可逆的产品决策（一旦换版本，用户看到的候选会变）。
 * - 校验逻辑必须能被离线反复重放、被测试穷举，因此不能夹带 IO。
 * - 「校验通过」与「真的启用」之间必须隔着一道**显式授权**，本模块只负责前半段。
 *
 * 失败语义：任何一项校验不通过，返回 `currentModelUnchanged: true`，
 * 即「保持现有模型不变」。不存在「部分启用」或「先切过去出问题再说」。
 */

const { isSha256, modelIdentity, validateReportIdentity } = require('./report-identity.cjs');
const ACTIVATION = Object.freeze({
  /** 校验通过，但仍需主 Agent 显式授权才能真正启用。 */
  APPROVED_PENDING_AUTHORIZATION: "approved_pending_authorization",
  /** 校验失败，当前模型保持不变。 */
  REJECTED: "rejected",
  /** 已授权并完成启用（本层只描述状态，不执行文件操作）。 */
  ACTIVE: "active",
  /** 回退到上一个版本。 */
  ROLLED_BACK: "rolled_back",
});

const CHECK = Object.freeze({
  METADATA: "metadata",
  SHA256: "sha256",
  FEATURE_VERSION: "feature_version",
  SCHEMA: "schema",
  ALGORITHM_COMPAT: "algorithm_compat",
  EVALUATION_REPORT: "evaluation_report",
  BASELINE_ANCHOR: "baseline_anchor",
  AUTHORIZATION: "authorization",
});

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 版本比较：只支持 `主.次.修` 这种点分数字版本。
 * 不支持 semver 的预发布后缀 —— 模型版本不该有 rc/beta 这种模糊状态进生产。
 */
function parseVersion(value) {
  if (!isNonEmptyString(value)) return null;
  const parts = value.trim().split(".");
  if (parts.length === 0 || parts.length > 3) return null;
  const numbers = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : null));
  if (numbers.some((num) => num === null || !Number.isSafeInteger(num))) return null;
  while (numbers.length < 3) numbers.push(0);
  return numbers;
}

function compareVersion(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

/**
 * 权重文件的结构契约比对：`featureCount` 与输入/输出名。
 *
 * 为什么必须查：哈希一致只说明「字节没变」，不代表「这个模型能吃当前代码产出的特征」。
 * 特征数或输入输出名对不上时，推理往往**不报错，只是给出一个错的结果** ——
 * 这类静默错误比崩溃危险得多，所以必须在启用前挡住。
 */
function namesEqual(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
  if (actual.length !== expected.length) return false;
  const left = [...actual].sort();
  const right = [...expected].sort();
  return left.every((name, index) => name === right[index]);
}

function schemaMatches(candidateSchema, expectedSchema) {
  const valid = schema => schema && !Array.isArray(schema) && Number.isSafeInteger(schema.featureCount) && schema.featureCount > 0 &&
    ['inputNames','outputNames'].every(key => Array.isArray(schema[key]) && schema[key].length > 0 && schema[key].every(isNonEmptyString) && new Set(schema[key]).size === schema[key].length);
  if (!valid(candidateSchema) || !valid(expectedSchema)) return {ok:false,detail:'结构契约必须完整：正整数 featureCount 与非空、无重复的输入输出名'};
  if (!expectedSchema || typeof expectedSchema !== "object") {
    return { ok: false, detail: "未提供期望的权重结构契约（featureCount / 输入输出名），无法确认模型能吃当前特征，拒绝启用" };
  }
  const actual = candidateSchema && typeof candidateSchema === "object" ? candidateSchema : null;
  if (!actual) {
    return { ok: false, detail: "候选版本未声明权重结构契约，无法比对，拒绝启用" };
  }
  if (Number.isFinite(expectedSchema.featureCount) && actual.featureCount !== expectedSchema.featureCount) {
    return {
      ok: false,
      detail: `featureCount 不一致：候选 ${actual.featureCount ?? "null"}，当前代码期望 ${expectedSchema.featureCount}；` +
        `特征数对不上会产生不报错的错误推理结果`,
    };
  }
  if (expectedSchema.inputNames && !namesEqual(actual.inputNames, expectedSchema.inputNames)) {
    return { ok: false, detail: `模型输入名不一致：候选 [${(actual.inputNames ?? []).join(", ")}] vs 期望 [${expectedSchema.inputNames.join(", ")}]` };
  }
  if (expectedSchema.outputNames && !namesEqual(actual.outputNames, expectedSchema.outputNames)) {
    return { ok: false, detail: `模型输出名不一致：候选 [${(actual.outputNames ?? []).join(", ")}] vs 期望 [${expectedSchema.outputNames.join(", ")}]` };
  }
  return { ok: true, detail: `权重结构契约一致（featureCount=${actual.featureCount ?? "未声明"}）` };
}

/**
 * 校验一次「启用候选版本」的请求。
 *
 * 七道校验缺一不可，任何一道失败都直接 REJECTED 且当前模型不变：
 * 1. 元数据齐全（版本号、featureVersion、模型文件名）
 * 2. SHA256 与实际文件哈希一致（杜绝「元数据说 1.2.0 实际是旧权重」）
 * 3. featureVersion 与当前特征提取代码一致（特征改了模型没重训 = 静默的错误结果）
 * 4. 权重结构契约：featureCount 与输入输出名一致（对不上往往不报错、只给错误结果）
 * 5. 算法兼容版本在允许区间
 * 6. 评估报告身份匹配且结论为 offline_pass（拿别的模型的报告来背书也算失败）
 * 7. 显式授权记录在案 —— **没有授权即使全部校验通过也不得进入 ACTIVE**
 *
 * 基线锚点（能否回退）作为第 8 项硬条件单列；它不属于"模型对不对"，而属于"错了能不能退回来"。
 */
function validateActivationRequest({
  candidate = null,
  expectedSha256 = null,
  requiredFeatureVersion = null,
  expectedSchema = null,
  algorithmCompat = null,
  currentAlgorithmVersion = null,
  comparisonSource = null,
  expectedEvaluation = null,
  evaluationReport = null,
  currentBaseline = null,
  authorization = null,
} = {}) {
  const checks = [];
  const addCheck = (name, passed, detail) => checks.push({ name, passed: Boolean(passed), detail });

  // 1. 元数据
  const hasMetadata =
    Boolean(candidate) &&
    isNonEmptyString(candidate.modelVersion) &&
    isNonEmptyString(candidate.featureVersion) &&
    isNonEmptyString(candidate.modelFile);
  addCheck(
    CHECK.METADATA,
    hasMetadata,
    hasMetadata
      ? `候选版本 ${candidate.modelVersion}（${candidate.modelFile}）元数据齐全`
      : "候选版本缺少 modelVersion / featureVersion / modelFile，无法确认身份",
  );

  // 2. SHA256
  const shaMatches =
    hasMetadata && isSha256(expectedSha256) && isSha256(candidate.modelSha256) && candidate.modelSha256.toLowerCase() === expectedSha256.toLowerCase();
  addCheck(
    CHECK.SHA256,
    shaMatches,
    shaMatches
      ? `SHA256 格式合法且与调用方提供的哈希一致（${String(expectedSha256).slice(0, 16)}…）；本层未读取实际文件`
      : `SHA256 格式非法或不匹配：候选声明 ${candidate?.modelSha256 ?? "null"}，调用方提供 ${expectedSha256 ?? "null"}`,
  );

  // 3. featureVersion
  const featureMatches =
    hasMetadata && isNonEmptyString(requiredFeatureVersion) && candidate.featureVersion === requiredFeatureVersion;
  addCheck(
    CHECK.FEATURE_VERSION,
    featureMatches,
    featureMatches
      ? `featureVersion=${candidate?.featureVersion ?? "null"} 与当前特征提取一致`
      : `featureVersion 不一致：候选 ${candidate?.featureVersion ?? "null"}，当前代码要求 ${requiredFeatureVersion ?? "null"}；` +
          `特征变了而模型没重训会产生静默的错误结果`,
  );

  // 4. 权重结构契约（featureCount / 输入输出名）
  const schema = schemaMatches(candidate?.schema, expectedSchema);
  addCheck(CHECK.SCHEMA, schema.ok, schema.detail);

  // 5. 算法兼容版本
  let compatPassed = false;
  let compatDetail = "缺少当前算法版本或兼容区间，拒绝跳过校验";
  if (algorithmCompat && (algorithmCompat.minVersion || algorithmCompat.maxVersion)) {
    const min = compareVersion(currentAlgorithmVersion, algorithmCompat.minVersion);
    const max = compareVersion(currentAlgorithmVersion, algorithmCompat.maxVersion);
    compatPassed = hasMetadata && min !== null && max !== null && min >= 0 && max <= 0;
    compatDetail = compatPassed
      ? `当前算法 ${currentAlgorithmVersion} 落在兼容区间 [${algorithmCompat.minVersion}, ${algorithmCompat.maxVersion}]`
      : `当前算法 ${currentAlgorithmVersion ?? '缺失'} 或兼容区间非法/不匹配`;
  }
  addCheck(CHECK.ALGORITHM_COMPAT, compatPassed, compatDetail);

  // 5. 评估报告身份 + 结论
  const report = evaluationReport ?? {};
  const reportPassed = report.verdict === "offline_pass";
  const identityCheck = validateReportIdentity({report,expected:expectedEvaluation,source:comparisonSource,candidate,baseline:currentBaseline});
  const reportIdentityMatches = identityCheck.ok;
  addCheck(
    CHECK.EVALUATION_REPORT,
    reportPassed && reportIdentityMatches,
    !reportPassed
      ? `评估报告结论为 ${report.verdict ?? "缺失"}，只有 offline_pass 才可进入启用讨论（insufficient_evidence 不是 pass）`
      : identityCheck.detail,
  );

  // 6. 基线锚点：必须知道「从哪个版本切走」，否则无法回退
  const baselineAnchored = Boolean(modelIdentity(currentBaseline));
  addCheck(
    CHECK.BASELINE_ANCHOR,
    baselineAnchored,
    baselineAnchored
      ? `当前基线版本 ${currentBaseline.modelVersion} 已锚定，回退路径可用`
      : "缺少当前基线版本锚点，无法在失败时回退",
  );

  // 授权：单独列出，因为它不改变「校验是否通过」，只决定最终状态能不能进 ACTIVE。
  const authorized = Boolean(authorization) && authorization.status === "granted" && isNonEmptyString(authorization.grantedBy);
  addCheck(
    CHECK.AUTHORIZATION,
    authorized,
    authorized
      ? `已获得 ${authorization.grantedBy} 的显式授权（${authorization.reference ?? "无记录"}）`
      : "未获得显式授权；即便全部校验通过也不得启用（启用权限归主 Agent）",
  );

  const coreChecksPassed = checks
    .filter((check) => check.name !== CHECK.AUTHORIZATION)
    .every((check) => check.passed);

  // 失败一律「保持现有模型不变」，没有中间态。
  if (!coreChecksPassed) {
    return {
      state: ACTIVATION.REJECTED,
      ok: false,
      checks,
      currentModelUnchanged: true,
      modelEnabled: false,
      blocking: checks.filter((check) => !check.passed && check.name !== CHECK.AUTHORIZATION).map((check) => check.name),
      message: "启用校验未通过，当前模型保持原版本不变",
    };
  }

  return {
    state: authorized ? ACTIVATION.ACTIVE : ACTIVATION.APPROVED_PENDING_AUTHORIZATION,
    ok: true,
    checks,
    // 只有真正拿到授权才谈得上「启用」；否则模型文件与运行时状态都不应改变。
    currentModelUnchanged: !authorized,
    modelEnabled: authorized,
    blocking: [],
    message: authorized
      ? "校验通过且已授权，可以进入启用流程（本层不执行文件操作）"
      : "校验通过但尚未授权，当前模型保持不变；启用需要主 Agent 显式授权",
  };
}

/**
 * 回退计划：不删除任何文件，只把「当前版本指针」指回上一个版本。
 * 回退必须能在不重训、不重评的前提下完成，因此要求 previous 的哈希与元数据都还在。
 */
function planRollback({ current = null, previous = null, reason = null } = {}) {
  const checks = [];
  const addCheck = (name, passed, detail) => checks.push({ name, passed: Boolean(passed), detail });

  const hasPrevious = Boolean(previous) && isNonEmptyString(previous.modelVersion) && isSha256(previous.modelSha256);
  addCheck(
    "previous_version",
    hasPrevious,
    hasPrevious ? `上一版本 ${previous.modelVersion} 元数据与哈希完整，可直接切回` : "缺少上一版本的版本号或哈希，无法回退",
  );
  const hasCurrent = Boolean(current) && isNonEmptyString(current.modelVersion);
  addCheck("current_version", hasCurrent, hasCurrent ? `当前版本 ${current.modelVersion} 已记录，可写入回退审计` : "缺少当前版本，无法记录回退来源");
  addCheck("reason", isNonEmptyString(reason), isNonEmptyString(reason) ? `回退原因已记录：${reason}` : "回退必须记录原因（何时、为何、从哪个版本到哪个版本）");

  const ok = checks.every((check) => check.passed);
  return {
    ok,
    state: ok ? ACTIVATION.ROLLED_BACK : ACTIVATION.REJECTED,
    checks,
    // 回退是「切回去」不是「删掉新的」：当前版本文件保留，保证可以再切回来。
    deleteCurrentVersion: false,
    trainingRequired: false,
    evaluationRequired: false,
    fromVersion: current?.modelVersion ?? null,
    toVersion: previous?.modelVersion ?? null,
    message: ok ? `回退计划就绪：${current?.modelVersion} → ${previous?.modelVersion}（不重训、不重评）` : "回退计划不完整，保持当前版本不变",
  };
}

module.exports = {
  ACTIVATION,
  CHECK,
  parseVersion,
  compareVersion,
  namesEqual,
  schemaMatches,
  validateActivationRequest,
  planRollback,
};
