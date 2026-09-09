/**
 * M5 · 来源与授权排除（可审计 exclusion report）。
 *
 * 原则来自 m5-design.md 第 6 节：**既不丢弃，也不混进主指标。做法是「单列 + 标注」，不是「排除后假装不存在」。**
 * 因此本模块输出的两份列表都必须出现在最终报告里 —— 读者需要知道主指标到底覆盖了多少数据，
 * 否则会发生「可用的 30 条被读成全部的 100 条」这种误读。
 *
 * 硬边界：
 * - 默认绝不读取 Electron 日常 userData、artifacts 或测试夹具；所有输入必须由调用方显式传入。
 * - linked:false 的手动漏检是**合法终态**（用户确实认为这里漏了），只是默认排除出正式指标与训练，
 *   且必须在报告里写明排除原因，不允许静默丢弃。
 */

/** 排除类别。每一项都必须带上可审计的 reason，不允许出现「原因不明」的排除。 */
const EXCLUSION_CATEGORY = Object.freeze({
  MISSING_PROVENANCE: "missing_provenance",
  VIDEO_IDENTITY_MISMATCH: "video_identity_mismatch",
  CROSS_SPLIT_LEAK: "cross_split_leak",
  NOT_AUTHORIZED: "not_authorized",
  MANUAL_UNLINKED: "manual_unlinked",
  NO_DETECTION_RECORD: "no_detection_record",
  MANIFEST_INVALID: "manifest_invalid",
  /** manifest.exclusions 里显式排除的条目（用户主动声明，非校验失败）。 */
  MANIFEST_EXCLUDED: "manifest_excluded",
  /** 反馈无法归属到本评估集内任何视频（无匹配视频 / 无视频身份）。 */
  FEEDBACK_NO_VIDEO: "feedback_no_video",
});

/** 算法归属的三个来源键。 */
const ALGORITHM_SOURCES = Object.freeze(["detector", "eventScorer", "temporalScorer"]);

/**
 * 每个来源的归属类型：
 * - `rule`：运动/轨迹规则检测。按实际 ruleVersion / source 校验，**不要求模型权重哈希**
 *   （规则检测本就没有权重，强求哈希会逼出假数据）。
 * - `model`：模型打分来源（事件模型 / 时序模型）。执行态必须带模型身份、哈希与版本字段。
 */
const ALGORITHM_SOURCE_KIND = Object.freeze({ detector: "rule", eventScorer: "model", temporalScorer: "model" });

/**
 * 合法的状态集合（与 M4 `PROVENANCE_STATUS` 对齐）。**未知状态一律拒绝**——这是第三轮遗留漏洞的根因：
 * 原实现只看「是否有非空 status」，于是 `nonsense` / `not_executed` / `unavailable` 都能通过。
 * - `executed`：确实执行过，需带可追溯身份字段。
 * - `metadata_incomplete`：明确记录「版本信息不完整」——允许进指标但必须单列注明；
 *   且仅当记录了算法身份（modelFile / ruleVersion+source）时才算有效，纯状态字符串不得获得资格。
 * - `not_executed` / `unavailable` / `unknown`：该来源未提供有效归属。本来源无效，**但不连带否定其他有效来源**
 *   （例如可选影子模型没跑，不应否定有效的规则检测）。
 *
 * 注意：影子模型在 M4 里**不是**一个 status，而是布尔字段 `shadow: true`（status 仍是 executed）。
 * 因此状态集合里没有 "shadow"；早前把它当状态是凭想象定的，已按真实结构纠正。
 */
const ALGORITHM_STATUSES = Object.freeze(["executed", "metadata_incomplete", "not_executed", "unavailable", "unknown"]);

/**
 * 无有效归属的状态。`unknown` 是 M4 `PROVENANCE_STATUS.UNKNOWN` 的如实取值，
 * 与 `not_executed` / `unavailable` 一样代表「本来源没有可追溯归属」。
 *
 * 注意：影子模型在 M4 里**不是**一个 status，而是布尔字段 `shadow: true`
 * （status 仍为 `executed`）。早前把 "shadow" 当状态是凭想象定的，已按真实结构纠正。
 */
const ALGORITHM_INVALID_STATUSES = Object.freeze(["not_executed", "unavailable", "unknown"]);

/** 授权范围：默认最小，沿用 manifest 既定规则。 */
const ALLOWED_AUTH_SCOPES = Object.freeze(["evaluation-only", "training"]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 校验「完整 64 位十六进制 SHA256」格式。合法的写法只接受 0-9 / a-f 共 64 字符：
 * - 太短、太长或混入非 hex 字符一律视为非法。
 * - 「格式合法」不等于「文件内容已经被验证」——这是本模块的口径：报告必须区分
 *   「字段通过格式校验」与「权重哈希与实际文件一致」两件事，**不得混淆这两种保证**。
 */
function isValidSha256Hex(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return /^[0-9a-fA-F]{64}$/.test(trimmed);
}

/**
 * 逐来源校验算法归属。
 *
 * @returns {{ok: boolean, incomplete: boolean, reason: string|null, detail: string}}
 */
function validateAlgorithmSource(key, entry, isProvided) {
  // 「该来源未提供」与「提供了非法来源」是两件事：
  // - 未提供（isProvided=false，可选来源）：软无效，不连带否定其他来源。
  // - 提供了非法（非对象/null 但**已显式提供**该键）：**blocking**——用户既然选择记录该来源，
  //   却填了非法值，说明录入链有问题；不能借「本来就打算可选」掩盖。
  // 注意：M4 真实数据的写法里，缺失的来源字段被显式写为 `eventScorer: null`，这与
  // 完全不写该键是同一语义（"我们没跑这个来源"）。这里统一处理：null = 未提供。
  const effectivelyProvided = isProvided && entry !== null && entry !== undefined;
  if (!effectivelyProvided) {
    return { ok: false, incomplete: false, reason: "source_not_provided", blocking: false, detail: `${key}: 本来源未提供（可选来源，留空合法，不连带否定其他来源）` };
  }
  if (!entry || typeof entry !== "object") {
    return { ok: false, incomplete: false, reason: "source_invalid", blocking: true, detail: `${key}: 已提供本来源但值为非对象/null，非法来源必须拒绝该视频的算法归属，不得被其他来源掩盖` };
  }
  // 第 1 道闸：status 字段本身必须是非空字符串，且必须在合法状态集合内。
  // **不是合法集合里的值（"nonsense"/"weird"/空串等）一律拒绝——这是 blocking 错误**：
  // 用户既然提供了该来源字段却填了无法识别的状态，说明录入链有问题；不能被其他有效来源掩盖。
  const status = entry.status;
  if (typeof status !== "string" || status.trim().length === 0 || !ALGORITHM_STATUSES.includes(status)) {
    return { ok: false, incomplete: false, reason: "status_unrecognized", blocking: true, detail: `${key}: status="${String(status)}" 不在合法状态集合（${ALGORITHM_STATUSES.join("/")}）内，非法/未知状态必须拒绝该来源，不得被其他来源掩盖` };
  }
  // 第 2 道闸：合法集合内但语义为「本来源未提供有效归属」的状态——
  // **不连带否定其他有效来源**。例如可选影子模型标 not_executed，不应否定有效的规则检测。
  if (ALGORITHM_INVALID_STATUSES.includes(status)) {
    return { ok: false, incomplete: false, reason: `status_${status}`, blocking: false, detail: `${key}: status=${status}，该来源未提供有效归属（本来源无效，但不连带否定其他有效来源）` };
  }

  const kind = ALGORITHM_SOURCE_KIND[key];
  if (kind === "rule") {
    const ruleVersion = entry.ruleVersion;
    const sourceRef = entry.source;
    if (!isNonEmptyString(ruleVersion)) {
      return { ok: false, incomplete: false, reason: "rule_version_missing", blocking: true, detail: `${key}: 规则检测缺少 ruleVersion，无法识别是哪套规则` };
    }
    if (!isNonEmptyString(sourceRef)) {
      return { ok: false, incomplete: false, reason: "rule_source_missing", blocking: true, detail: `${key}: 规则检测缺少 source，无法追溯规则来源` };
    }
    if (status === "metadata_incomplete") {
      return { ok: true, incomplete: true, reason: null, detail: `${key}: 规则检测已执行（${ruleVersion} / ${sourceRef}），部分版本元信息不完整但已明确记录` };
    }
    return { ok: true, incomplete: false, reason: null, detail: `${key}: 规则检测已执行（${ruleVersion} / ${sourceRef}）` };
  }

  // model 来源。字段名以 M4 `describeAlgorithm` 实际输出为准：
  // modelFile（身份）/ modelSha256（权重哈希）/ modelVersion|featureVersion（版本）。
  const model = entry.modelFile;
  const hash = entry.modelSha256;
  // 影子模型在 M4 里是布尔字段 shadow:true，status 仍是 executed —— 不是一个独立状态。
  const shadowMark = entry.shadow === true ? "（影子）" : "";
  if (status === "metadata_incomplete") {
    // 明确记录的 metadata_incomplete：必须至少记录模型身份 + 完整 SHA256，否则只是个状态字符串，不得凭它获得资格。
    // 这正是 M4 事件模型的真实处境：JSON 里没有版本号，但文件名与 SHA256 是确定的。
    if (!isNonEmptyString(model)) {
      return { ok: false, incomplete: false, reason: "model_identity_missing", blocking: true, detail: `${key}: 标为 metadata_incomplete 但未记录模型身份（modelFile），仅凭状态字符串不得获得资格` };
    }
    if (!isValidSha256Hex(hash)) {
      return {
        ok: false,
        incomplete: false,
        reason: "model_hash_invalid",
        blocking: true,
        detail: `${key}: 标为 metadata_incomplete 且缺少或格式非法的 modelSha256（必须是 64 位十六进制），无法校验权重身份，不得获得资格`,
      };
    }
    return { ok: true, incomplete: true, reason: null, detail: `${key}: 模型 ${model}${shadowMark} 版本元信息不完整但已明确记录（身份与权重哈希已知）` };
  }
  if (!isNonEmptyString(model)) {
    return { ok: false, incomplete: false, reason: "model_identity_missing", blocking: true, detail: `${key}: 模型来源缺少 modelFile 身份` };
  }
  if (!isValidSha256Hex(hash)) {
    return {
      ok: false,
      incomplete: false,
      reason: "model_hash_invalid",
      blocking: true,
      detail: `${key}: 模型来源 modelSha256 格式非法（必须是 64 位十六进制），无法校验权重身份。注：格式合法不等于文件内容已验证`,
    };
  }
  const version = entry.modelVersion ?? entry.featureVersion;
  if (!isNonEmptyString(version)) {
    return { ok: false, incomplete: false, reason: "model_version_missing", blocking: true, detail: `${key}: 模型来源缺少版本字段（modelVersion / featureVersion）` };
  }
  return { ok: true, incomplete: false, reason: null, detail: `${key}: 模型 ${model} ${version}${shadowMark} 已执行且身份完整` };
}

/**
 * 判断算法归属整体是否「真的存在且可追溯」。
 *
 * 四态（明确区分，不可混淆）：
 * - 完整归属：至少一个来源 `executed` / `shadow` 且身份字段齐全。
 * - 明确记录的 metadata_incomplete：至少一个来源带身份且标 metadata_incomplete（允许进指标，但单列注明）。
 * - 未执行 / 不可用：所有来源都是 `not_executed` / `unavailable` → 无有效来源 → 排除。
 * - 完全缺失：null / 空对象 / 全未知状态 → 排除。
 *
 * 关键：只有在「至少一个来源是真正的有效归属」时，记录才被接纳；
 * 不能借一个不相关的有效来源，掩盖「本次真正被比较的来源」缺失。
 *
 * @returns {{valid: boolean, reason: string|null, detail: string, incomplete: string[], sourcesValid: string[], sourcesIncomplete: string[], sourcesInvalid: string[]}}
 */
function validateAlgorithm(algorithm) {
  if (!algorithm || typeof algorithm !== "object") {
    return { valid: false, reason: "algorithm_missing", detail: "检测记录没有算法归属（algorithm 为 null 或非对象）", incomplete: [], sourcesValid: [], sourcesIncomplete: [], sourcesInvalid: [], notes: [], blockingInvalid: [] };
  }
  const results = ALGORITHM_SOURCES.map((key) => {
    const isProvided = Object.prototype.hasOwnProperty.call(algorithm, key) && algorithm[key] !== undefined;
    return { key, ...validateAlgorithmSource(key, algorithm[key], isProvided) };
  });
  const valid = results.filter((item) => item.ok);
  const incomplete = results.filter((item) => item.ok && item.incomplete);
  const invalid = results.filter((item) => !item.ok);
  // 第 3 道闸：任何来源的 blocking 错误必须**整体拒绝**算法归属——
  // 「一个有效 detector + 一个 nonsense eventScorer」的组合不得被 detector 掩盖，
  // 因为被比较的来源正是后者。
  const blockingInvalid = invalid.filter((item) => item.blocking === true);
  if (blockingInvalid.length > 0) {
    const reasons = blockingInvalid.map((item) => item.detail).join("；");
    return {
      valid: false,
      reason: "algorithm_blocking_invalid_source",
      detail: `算法归属中存在 blocking 错误（${reasons}），整体拒绝比较`,
      incomplete: [],
      sourcesValid: valid.map((item) => item.key),
      sourcesIncomplete: incomplete.map((item) => item.key),
      sourcesInvalid: invalid.map((item) => item.key),
      blockingInvalid: blockingInvalid.map((item) => item.key),
      notes: results.map((item) => item.detail),
    };
  }
  if (valid.length === 0) {
    const reasons = invalid.map((item) => item.detail).join("；");
    return {
      valid: false,
      reason: "algorithm_no_valid_source",
      detail: `算法归属没有任何有效来源：${reasons}`,
      incomplete: [],
      sourcesValid: [],
      sourcesIncomplete: incomplete.map((item) => item.key),
      sourcesInvalid: invalid.map((item) => item.key),
      blockingInvalid: blockingInvalid.map((item) => item.key),
      notes: results.map((item) => item.detail),
    };
  }
  return {
    valid: true,
    reason: null,
    detail: valid.map((item) => item.detail).join("；"),
    incomplete: incomplete.map((item) => item.key),
    sourcesValid: valid.map((item) => item.key),
    sourcesIncomplete: incomplete.map((item) => item.key),
    sourcesInvalid: invalid.map((item) => item.key),
    blockingInvalid: [],
    notes: results.map((item) => item.detail),
  };
}

/**
 * 共享的视频授权校验，供 classifyVideo 与 classifyFeedback 复用。
 * 沿用 manifest 既定规则：status 必须为 granted、scope 必须在允许范围、且必须有追溯字段
 * （grantedBy / reference）。视频授权不能被扩张解释为「任意反馈均已获授权」——
 * 每条反馈都必须核验其所属视频的授权。
 */
function evaluateAuthorization(video, expectedSplit = null) {
  const auth = (video && typeof video === "object" && video.authorization) || {};
  if (auth.status !== "granted") {
    return { ok: false, reason: EXCLUSION_CATEGORY.NOT_AUTHORIZED, detail: `授权状态为 ${typeof auth.status === "string" ? auth.status : "未知"}，未授权数据不得进入评估` };
  }
  if (!ALLOWED_AUTH_SCOPES.includes(auth.scope)) {
    return { ok: false, reason: EXCLUSION_CATEGORY.NOT_AUTHORIZED, detail: `授权 scope=${typeof auth.scope === "string" ? auth.scope : "未知"} 不在允许范围（evaluation-only / training），不能据此宣称反馈已获授权` };
  }
  if (!isNonEmptyString(auth.grantedBy)) {
    return { ok: false, reason: EXCLUSION_CATEGORY.NOT_AUTHORIZED, detail: "授权缺少追溯字段 grantedBy" };
  }
  if (!isNonEmptyString(auth.reference)) {
    return { ok: false, reason: EXCLUSION_CATEGORY.NOT_AUTHORIZED, detail: "授权缺少追溯字段 reference" };
  }
  if (auth.scope === "training" && (video.split ?? expectedSplit) === "test") {
    return { ok: false, reason: EXCLUSION_CATEGORY.NOT_AUTHORIZED, detail: "test 数据被授权训练，该测试集已永久失效" };
  }
  return { ok: true, detail: `授权有效（${auth.scope}）` };
}

/**
 * 真值不完整不是「排除」，而是「单列且禁止算 recall」。
 * 单独列一类，避免和真正的排除混在一起 —— 这类数据仍然能贡献精确率。
 */
const SIDE_CHANNEL = "truth_incomplete";

function normalizeIdentity(value) {
  return typeof value === "string" && value ? value : null;
}

/**
 * 判断一条视频数据能否进入主指标。
 *
 * @param {object} args
 * @param {object} args.video manifest 里的视频条目
 * @param {object|null} args.record 该视频对应的不可变检测记录（baseline 或 candidate）
 * @param {string|null} args.expectedSplit manifest 声明的 split
 * @returns {{ included: boolean, category: string|null, reason: string }}
 */
function classifyVideo({ video, record, expectedSplit = null, explicitExclusion = null }) {
  if (!video || typeof video !== "object") {
    return { included: false, category: EXCLUSION_CATEGORY.MANIFEST_INVALID, reason: "视频条目缺失" };
  }
  const videoId = video.videoId ?? "(未命名视频)";

  // manifest 里显式排除的条目：用户主动声明不要它，优先级高于一切校验。
  // 不执行这条会让「标注未完成的视频」照样进指标，等于把人工排除当摆设。
  if (explicitExclusion) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MANIFEST_EXCLUDED,
      reason: `${videoId}: 在 manifest.exclusions 中显式排除 —— ${explicitExclusion.reason ?? "（未填写原因）"}`,
    };
  }

  const auth = evaluateAuthorization(video, expectedSplit);
  if (!auth.ok) {
    return { included: false, category: EXCLUSION_CATEGORY.NOT_AUTHORIZED, reason: `${videoId}: ${auth.detail}` };
  }
  if (expectedSplit && video.split && video.split !== expectedSplit) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.CROSS_SPLIT_LEAK,
      reason: `${videoId}: 条目 split=${video.split} 与 manifest.split=${expectedSplit} 不一致，存在跨集泄漏`,
    };
  }
  // provenance 缺失：没有不可变检测记录就无法确认这批候选是哪个模型、哪次检测产出的，
  // 比较 baseline 与 candidate 会把「检测器随机性」误读成「模型差异」。
  if (!record || record.status !== "complete") {
    return { included: false, category: EXCLUSION_CATEGORY.NO_DETECTION_RECORD, reason: `${videoId}: 缺少完整检测记录，无法确认候选来源批次` };
  }
  if (!record.runId) {
    return { included: false, category: EXCLUSION_CATEGORY.MISSING_PROVENANCE, reason: `${videoId}: 检测记录缺少 runId，无法追溯批次` };
  }
  const videoIdentity = normalizeIdentity(video.videoIdentity);
  const recordIdentity = normalizeIdentity(record.videoIdentity);
  if (!videoIdentity || !recordIdentity) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH,
      reason: `${videoId}: 视频身份缺失（manifest=${videoIdentity ?? "null"} / 记录=${recordIdentity ?? "null"}），无法建立关联`,
    };
  }
  if (videoIdentity !== recordIdentity) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH,
      reason: `${videoId}: 视频身份不一致（manifest=${videoIdentity} / 记录=${recordIdentity}），该检测结果不属于本视频`,
    };
  }
  // 算法归属必须是「真的存在且可追溯」：没有有效归属就无法确认这批候选是哪个模型、哪套规则产出的，
  // 比较 baseline 与 candidate 会把来源差异误读成模型差异。未知状态 / not_executed / unavailable /
  // 纯 metadata_incomplete 空壳都不得通过。
  const validation = validateAlgorithm(record.algorithm);
  if (!validation.valid) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MISSING_PROVENANCE,
      reason: `${videoId}: ${validation.detail}（${validation.reason}）`,
    };
  }
  const result = {
    included: true,
    category: null,
    reason: `${videoId}: 通过来源与授权校验`,
    algorithmDetail: validation.detail,
  };
  // 明确记录的 metadata_incomplete：允许进指标，但必须在报告里单列注明版本未知。
  if (validation.incomplete.length > 0) {
    result.algorithmIncomplete = validation.incomplete;
  }
  return result;
}

/**
 * 判断一条反馈快照能否进入正式指标 / 未来训练。
 *
 * 用户反馈默认 `trainingEligible: false`；只有显式、可审计、可撤销的批次授权才能改变这一点，
 * 而本轮（M5 基础设施）**不提供任何自动提升资格的路径**，只负责如实标注与排除。
 */
function classifyFeedback({ snapshot, video = null, explicitExclusion = null, videoExcludedReason = null }) {
  if (!snapshot || typeof snapshot !== "object") {
    return { included: false, category: EXCLUSION_CATEGORY.MANIFEST_INVALID, reason: "反馈快照缺失", trainingEligible: false };
  }
  const id = snapshot.id ?? "(未命名快照)";

  // 旧数据没有 runId：单列为 legacy，只作趋势参考，不进主指标，也不静默补写。
  if (!snapshot.runId) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MISSING_PROVENANCE,
      reason: `${id}: 无 runId（M4 之前的旧快照），单列为 legacy 数据集，不进主指标且不得静默迁移`,
      trainingEligible: false,
    };
  }
  const source = snapshot.source ?? "automatic";
  // linked:false 的手动漏检是合法终态：用户确实认为这里漏了一个进球。
  // 但它没有可归因的检测批次，放进指标会让「漏检」同时污染 precision 和 recall 口径，
  // 因此默认排除出正式指标与训练，并在报告里写明原因。
  if (source === "manual" && snapshot.attribution && snapshot.attribution.linked === false) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MANUAL_UNLINKED,
      reason: `${id}: 手动漏检未关联到任何检测批次（${snapshot.attribution.reason ?? "原因未记录"}），保留反馈但排除出正式指标与训练`,
      trainingEligible: false,
    };
  }
  // 显式排除视频的反馈必须同步排除，保留人工排除原因。
  if (explicitExclusion) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MANIFEST_EXCLUDED,
      reason: `${id}: 所属视频在 manifest.exclusions 中显式排除 —— ${explicitExclusion.reason ?? "（未填写原因）"}，其反馈不得进入正式指标`,
      trainingEligible: false,
    };
  }
  // 视频因来源校验失败被排除时，其反馈不得反而被宣称可进入正式指标。
  if (videoExcludedReason) {
    return {
      included: false,
      category: videoExcludedReason.category ?? EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH,
      reason: `${id}: 所属视频已被排除（${videoExcludedReason.reason ?? "原因未记录"}），该视频的反馈不得进入正式指标`,
      trainingEligible: false,
    };
  }
  // 算法归属校验优先：缺归属 / 未知状态 / 空壳的反馈直接排除，无法确认对应哪个模型版本。
  const validation = validateAlgorithm(snapshot.algorithm);
  if (!validation.valid) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MISSING_PROVENANCE,
      reason: `${id}: ${validation.detail}（${validation.reason}），无法确认该反馈对应哪个模型版本`,
      trainingEligible: false,
    };
  }
  // 以下校验要求有视频上下文：compareRuns 必须传入 matchedVideo，
  // 直接调用时若视频缺失也不得放行（无匹配视频的反馈不能混入本集统计）。
  if (!video || typeof video !== "object") {
    return { included: false, category: EXCLUSION_CATEGORY.FEEDBACK_NO_VIDEO, reason: `${id}: 反馈未关联到本评估集内任何视频，不得纳入该集指标`, trainingEligible: false };
  }
  const videoIdentity = normalizeIdentity(video.videoIdentity);
  const snapshotIdentity = normalizeIdentity(snapshot.videoFingerprintV2) ?? normalizeIdentity(snapshot.videoFingerprint);
  if (!videoIdentity) {
    return { included: false, category: EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH, reason: `${id}: 所属视频缺少 videoIdentity，无法建立关联`, trainingEligible: false };
  }
  if (!snapshotIdentity) {
    return { included: false, category: EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH, reason: `${id}: 反馈缺少视频身份（videoFingerprintV2 / videoFingerprint），无法建立关联`, trainingEligible: false };
  }
  if (videoIdentity !== snapshotIdentity) {
    return { included: false, category: EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH, reason: `${id}: 反馈所属视频与评估集条目不一致，不得纳入该集指标`, trainingEligible: false };
  }
  // 显式评估授权：共用 manifest 既定规则（status + scope + 追溯字段 + test/training 冲突）。
  // 视频授权不能被扩张解释为「任意反馈均已获授权」——每条反馈都必须核验其所属视频的授权。
  const auth = evaluateAuthorization(video);
  if (!auth.ok) {
    return { included: false, category: EXCLUSION_CATEGORY.NOT_AUTHORIZED, reason: `${id}: 所属视频${auth.detail}`, trainingEligible: false };
  }
  // 即便通过全部校验，也不自动获得训练资格 —— 这条永远返回 false，直到有显式批次授权机制。
  return { included: true, category: null, reason: `${id}: 可进入候选级指标`, trainingEligible: false };
}

/**
 * 汇总一份可审计的排除报告。
 * 被排除的数据仍要出现在报告里并写明条数与原因，否则读者无法判断主指标覆盖率。
 */
function buildExclusionReport({ included = [], excluded = [], sideChannel = [] } = {}) {
  const byCategory = {};
  for (const item of excluded) {
    const key = item.category ?? "unspecified";
    byCategory[key] = (byCategory[key] ?? 0) + 1;
  }
  return {
    includedCount: included.length,
    excludedCount: excluded.length,
    sideChannelCount: sideChannel.length,
    byCategory,
    excluded,
    sideChannel,
    // 覆盖率提示：主指标只建立在 included 上，报告里必须写明，避免把局部指标读成全局结论。
    note:
      excluded.length > 0
        ? `主指标仅覆盖通过校验的 ${included.length} 项；另有 ${excluded.length} 项被排除（原因见 byCategory），${sideChannel.length} 项单列且不计召回。`
        : `主指标覆盖全部 ${included.length} 项，无排除。`,
  };
}

module.exports = {
  EXCLUSION_CATEGORY,
  SIDE_CHANNEL,
  classifyVideo,
  classifyFeedback,
  validateAlgorithm,
  buildExclusionReport,
};
