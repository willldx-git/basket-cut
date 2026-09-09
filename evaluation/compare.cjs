const { MATCH_TOLERANCE_SECONDS, canReportRecall, validateManifest } = require("./manifest.cjs");
const { buildReportIdentity } = require('./report-identity.cjs');
const { classifyVideo, classifyFeedback, buildExclusionReport, SIDE_CHANNEL, EXCLUSION_CATEGORY } = require("./exclusions.cjs");

/**
 * M5 · 离线比较器与准入判定（只读、可重复、不启用任何模型）。
 *
 * 本模块只做三件事，且都不接触生产运行时：
 * 1. 在同一份固定 manifest、同一个 2 秒容差、同一套匹配规则下，分别算 baseline 与 candidate 的指标。
 * 2. 按固定门槛给出准入结论（offline_pass / offline_fail / insufficient_evidence）。
 * 3. 把来源、授权、真值完整性导致的排除如实写进报告。
 *
 * **本模块绝不启用模型**：verdict 只是评估结论，`modelEnabled` 恒为 false。
 * 启用需要主 Agent 显式授权，且要过 model-version.cjs 的完整性校验。
 */

/**
 * 准入门槛（任务书已确认规则）：
 * - 核心真值集（固定 66）：候选方案不得损失任何一个 TP。
 * - 更大且来源隔离的评估集：召回率绝对下降 ≤ 1pp，且精确率提升 ≥ 5pp。
 * 这两个门槛是产品决策的量化结果，不是可调参数：改它们等于改产品标准。
 */
const THRESHOLDS = Object.freeze({
  CORE_MAX_TP_LOSS: 0,
  BROAD_MAX_RECALL_DROP_PP: 1,
  BROAD_MIN_PRECISION_GAIN_PP: 5,
});

const VERDICT = Object.freeze({
  PASS: "offline_pass",
  FAIL: "offline_fail",
  INSUFFICIENT: "insufficient_evidence",
});

function toFiniteNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function normalizeIdentity(value) {
  return typeof value === "string" && value ? value : null;
}

/** 检测事件时间列表：从不可变检测记录的候选里取，非法条目直接丢弃而不是补 0 冒充。 */
function candidateTimes(record) {
  const candidates = Array.isArray(record?.candidates) ? record.candidates : [];
  return candidates
    .map((item, index) => {
      const time = toFiniteNumber(item?.eventTime);
      return time === null ? null : { time, index, candidateStableId: item?.candidateStableId ?? null };
    })
    .filter(Boolean)
    .sort((a, b) => a.time - b.time || a.index - b.index);
}

/**
 * 一对一贪心匹配：真值与候选各最多被匹配一次。
 *
 * 确定性保证：所有 (真值, 候选) 组合先按「时间距离 → 真值下标 → 候选下标」全序排序再依次配对。
 * 这样同样的输入必然得到同样的匹配结果，不会因为数组顺序或对象遍历顺序而漂移 ——
 * 可复现是评估结论能被信任的前提。
 */
function matchEvents(truthTimes, candidates, toleranceSeconds = MATCH_TOLERANCE_SECONDS) {
  const pairs = [];
  truthTimes.forEach((truth, truthIndex) => {
    candidates.forEach((candidate, candidateIndex) => {
      const distance = Math.abs(candidate.time - truth);
      if (distance <= toleranceSeconds) pairs.push({ truthIndex, candidateIndex, distance });
    });
  });
  pairs.sort((a, b) => a.distance - b.distance || a.truthIndex - b.truthIndex || a.candidateIndex - b.candidateIndex);

  const usedTruth = new Set();
  const usedCandidate = new Set();
  const matched = [];
  for (const pair of pairs) {
    if (usedTruth.has(pair.truthIndex) || usedCandidate.has(pair.candidateIndex)) continue;
    usedTruth.add(pair.truthIndex);
    usedCandidate.add(pair.candidateIndex);
    matched.push({
      truthTime: truthTimes[pair.truthIndex],
      candidateTime: candidates[pair.candidateIndex].time,
      distanceSeconds: Number(pair.distance.toFixed(6)),
      candidateStableId: candidates[pair.candidateIndex].candidateStableId,
    });
  }
  matched.sort((a, b) => a.truthTime - b.truthTime);
  return { matched, usedCandidate };
}

/**
 * 单视频指标。
 *
 * recall 只在 truthCompleteness === "complete" 时才有值：
 * 候选级标签的分母是「检测器已检出的东西」，用它算 recall 会系统性高估（漏得越狠数字越漂亮），
 * 因此这里直接返回 null 而不是降级计算 —— 调用方必须显式处理 null，不能当成 0 或 100%。
 */
function videoMetrics({ video, record }) {
  const truthTimes = (Array.isArray(video?.groundTruthEvents) ? video.groundTruthEvents : [])
    .map(toFiniteNumber)
    .filter((value) => value !== null)
    .sort((a, b) => a - b);
  const candidates = candidateTimes(record);
  const { matched, usedCandidate } = matchEvents(truthTimes, candidates);

  const tp = matched.length;
  const fp = candidates.length - usedCandidate.size;
  const truthComplete = canReportRecall(video);
  const fn = truthComplete ? truthTimes.length - tp : null;

  const precision = candidates.length > 0 ? tp / candidates.length : null;
  const recall = truthComplete && truthTimes.length > 0 ? tp / truthTimes.length : null;

  return {
    videoId: video?.videoId ?? null,
    videoIdentity: video?.videoIdentity ?? null,
    sourceGroup: video?.sourceGroup ?? null,
    truthCompleteness: video?.truthCompleteness ?? null,
    candidateCount: candidates.length,
    truthCount: truthTimes.length,
    // 分子/分母一起给：只报百分比会掩盖「1/1 = 100%」这种无统计意义的结论。
    tp: { value: tp, numerator: tp, denominator: truthTimes.length },
    fp: { value: fp, numerator: fp, denominator: candidates.length },
    fn: truthComplete ? { value: fn, numerator: fn, denominator: truthTimes.length } : null,
    precision: precision === null ? null : { value: precision, numerator: tp, denominator: candidates.length },
    recall: recall === null ? null : { value: recall, numerator: tp, denominator: truthTimes.length },
    recallReportable: truthComplete,
    matched,
  };
}

/** 汇总多视频指标。任一项不可报召回时，整体 recall 也不可报 —— 不能拿部分视频冒充整段结论。 */
function aggregateMetrics(perVideo) {
  const tp = perVideo.reduce((sum, item) => sum + item.tp.value, 0);
  const fp = perVideo.reduce((sum, item) => sum + item.fp.value, 0);
  const truthTotal = perVideo.reduce((sum, item) => sum + item.tp.denominator, 0);
  const candidateTotal = perVideo.reduce((sum, item) => sum + item.fp.denominator, 0);
  const allRecallReportable = perVideo.length > 0 && perVideo.every((item) => item.recallReportable);
  const fn = allRecallReportable ? truthTotal - tp : null;
  return {
    videoCount: perVideo.length,
    tp: { value: tp, numerator: tp, denominator: truthTotal },
    fp: { value: fp, numerator: fp, denominator: candidateTotal },
    fn: fn === null ? null : { value: fn, numerator: fn, denominator: truthTotal },
    precision: candidateTotal > 0 ? { value: tp / candidateTotal, numerator: tp, denominator: candidateTotal } : null,
    recall: allRecallReportable && truthTotal > 0 ? { value: tp / truthTotal, numerator: tp, denominator: truthTotal } : null,
    recallReportable: allRecallReportable,
  };
}

function percentage(metric) {
  return metric && metric.value !== null ? Number((metric.value * 100).toFixed(2)) : null;
}

/** 百分点差：用基点整数比较，避免浮点误差把 -1.0000000001pp 判成超限。 */
function percentagePointDelta(before, after) {
  if (!before || !after || before.value === null || after.value === null) return null;
  return Number(((after.value - before.value) * 100).toFixed(4));
}

/**
 * 准入判定。
 *
 * 三种结论，不存在第四种「看起来差不多就过」：
 * - offline_pass：满足门槛，但**不启用模型**（启用是独立授权动作）。
 * - offline_fail：明确不满足门槛。
 * - insufficient_evidence：无法下结论（数据被排除完、recall 不可报、真值缺失等）。
 *   这种情况绝不能因为「没发现坏事」就判 pass —— 证据不足本身就是一个结论。
 */
function decideVerdict({ manifest, baselineTotals, candidateTotals, includedCount, excludedCount, sideChannelCount, truthCompleteCount, admissionWarningsCount = 0, lostHits = [] }) {
  const reasons = [];

  // 「可评估」= 通过来源与授权校验的视频，包含被单列的真值不完整视频。
  // 只看 includedCount 会把「全都因真值不完整被单列」误判成「全都被排除」，
  // 从而在报告里给出「没有任何视频通过校验」这个错误归因。
  const evaluableCount = includedCount + sideChannelCount;
  if (evaluableCount === 0) {
    return {
      verdict: VERDICT.INSUFFICIENT,
      reasons: [`没有任何视频通过来源与授权校验（排除 ${excludedCount} 项），无法得出评估结论`],
      modelEnabled: false,
    };
  }

  const datasetId = manifest?.datasetId ?? null;
  // 优先用 manifest 显式声明的 profile；未声明时才回退到 datasetId 启发式。
  // 靠数据集名字里有没有 "66" 来判断是脆弱的（"broad-66-clips" 会被误判成核心集），
  // 所以调用方应当显式声明，启发式只是兼容兜底。
  const isCoreSet =
    manifest?.evaluationProfile === "core-66"
      ? true
      : manifest?.evaluationProfile === "broad"
        ? false
        : typeof datasetId === "string" && /core|66/i.test(datasetId);

  if (isCoreSet) {
    // 核心真值集是固定清单（66 段）：任何排除或真值不完整都意味着「没有评估完整核心集」。
    // 剩余子集通过 ≠ 核心集通过 —— 绝不能因为子集里没坏事就判 pass，那是拿局部冒充全局。
    if (excludedCount > 0) {
      return {
        verdict: VERDICT.INSUFFICIENT,
        reasons: [`核心真值集是固定清单，排除 ${excludedCount} 项后剩余子集不代表完整核心集，无法验证「零 TP 损失」门槛`],
        modelEnabled: false,
      };
    }
    if (truthCompleteCount < evaluableCount) {
      return {
        verdict: VERDICT.INSUFFICIENT,
        reasons: [
          `核心真值集要求完整真值才能验证「零 TP 损失」，但有 ${evaluableCount - truthCompleteCount} 个视频真值不完整（candidates_only）；` +
            `不完整真值下 TP 参考不可信，禁止据此下「无损失」结论`,
        ],
        modelEnabled: false,
      };
    }
    // 核心真值集：零 TP 损失是硬门槛，不看精确率 —— 先保住「别漏」，再谈「少误报」。
    const tpLoss = baselineTotals.tp.value - candidateTotals.tp.value;
    if (lostHits.length > THRESHOLDS.CORE_MAX_TP_LOSS) {
      reasons.push(
        `核心真值集丢失 ${lostHits.length} 个原有真实进球命中，新增命中不能抵消（门槛：损失 ≤ ${THRESHOLDS.CORE_MAX_TP_LOSS}）`,
      );
      return { verdict: VERDICT.FAIL, reasons, modelEnabled: false };
    }
    if (tpLoss < 0) reasons.push(`核心真值集 TP 增加 ${-tpLoss} 个（${baselineTotals.tp.value} → ${candidateTotals.tp.value}）`);
    else reasons.push(`核心真值集 TP 保持 ${candidateTotals.tp.value}，无损失`);
  } else {
    // 更大数据集：双门槛。recall 不可报时无法验证第一条 → 证据不足，不是 pass。
    if (!baselineTotals.recallReportable || !candidateTotals.recallReportable || !baselineTotals.recall || !candidateTotals.recall) {
      return {
        verdict: VERDICT.INSUFFICIENT,
        reasons: [
          `真值不完整（完整真值视频 ${truthCompleteCount} 个 / 可评估 ${evaluableCount} 个），无法计算整段召回率；` +
            `只有候选真假标签时禁止计算或宣称召回率`,
        ],
        modelEnabled: false,
      };
    }
    const recallDelta = percentagePointDelta(baselineTotals.recall, candidateTotals.recall);
    const precisionDelta =
      baselineTotals.precision && candidateTotals.precision
        ? percentagePointDelta(baselineTotals.precision, candidateTotals.precision)
        : null;

    if (recallDelta !== null && recallDelta < -THRESHOLDS.BROAD_MAX_RECALL_DROP_PP) {
      reasons.push(
        `召回率绝对下降 ${Math.abs(recallDelta)}pp（${percentage(baselineTotals.recall)}% → ${percentage(candidateTotals.recall)}%），` +
          `超过门槛 ${THRESHOLDS.BROAD_MAX_RECALL_DROP_PP}pp`,
      );
      return { verdict: VERDICT.FAIL, reasons, modelEnabled: false };
    }
    if (precisionDelta === null) {
      return { verdict: VERDICT.INSUFFICIENT, reasons: ["精确率不可计算（无候选产出），无法完成双门槛判定"], modelEnabled: false };
    }
    if (precisionDelta < THRESHOLDS.BROAD_MIN_PRECISION_GAIN_PP) {
      reasons.push(
        `精确率提升 ${precisionDelta}pp（${percentage(baselineTotals.precision)}% → ${percentage(candidateTotals.precision)}%），` +
          `未达门槛 ${THRESHOLDS.BROAD_MIN_PRECISION_GAIN_PP}pp`,
      );
      return { verdict: VERDICT.FAIL, reasons, modelEnabled: false };
    }
    reasons.push(
      `召回率变化 ${recallDelta}pp（门槛 ≥ -${THRESHOLDS.BROAD_MAX_RECALL_DROP_PP}pp）、` +
        `精确率提升 ${precisionDelta}pp（门槛 ≥ ${THRESHOLDS.BROAD_MIN_PRECISION_GAIN_PP}pp），双门槛均满足`,
    );
  }

  return {
    verdict: VERDICT.PASS,
    reasons: [
      ...reasons,
      "⚠️ offline_pass 仅表示离线评估达标，不等于模型已启用；启用需要独立授权与完整性校验",
      // 当存在 metadata_incomplete 警告时，明确区分两种含义：
      // ① 检测结果评估通过（精确率 + 召回率在完整真值上达标）；
      // ② 模型版本比较通过 —— **本结论不构成后者**，因为版本字段未知。
      // 报告不得把两者混为一谈，下游也不得引用此结论宣称「模型版本已通过离线比较」。
      ...(admissionWarningsCount > 0
        ? [`⚠️ 本结论仅指检测结果评估通过；存在 ${admissionWarningsCount} 条版本/模型元信息不完整的入场警告（admissionWarnings），不构成「模型版本比较通过」。详见 admissionWarnings 段。`]
        : []),
    ],
    modelEnabled: false,
  };
}

/**
 * 在一份固定 manifest 上比较 baseline 与 candidate 两套不可变检测记录。
 *
 * @param {object} args
 * @param {object} args.manifest 已通过 validateManifest 的评估 manifest
 * @param {Map<string, object>|object} args.baselineRecords videoIdentity → 检测记录
 * @param {Map<string, object>|object} args.candidateRecords videoIdentity → 检测记录
 * @param {Array} [args.feedbackSnapshots] 可选：反馈快照，仅用于候选级一致性与排除统计
 */
function compareRuns({ manifest, baselineRecords, candidateRecords, feedbackSnapshots = [] } = {}) {
  // 防御：本函数是导出的公共入口，调用方可能没先跑 validateManifest。
  // 未通过校验的 manifest 一律拒绝产出指标 —— 宁可报「证据不足」，也不能让非法输入算出可被引用的数字。
  const validation = validateManifest(manifest);
  if (!validation.ok) {
    return {
      schemaVersion: 1,
      datasetId: manifest?.datasetId ?? null,
      split: manifest?.split ?? null,
      toleranceSeconds: MATCH_TOLERANCE_SECONDS,
      verdict: VERDICT.INSUFFICIENT,
      reasons: [`manifest 未通过校验，拒绝产出任何指标：${validation.errors.map((error) => error.code).join(", ")}`],
      modelEnabled: false,
      trainingExecuted: false,
      summary: null,
      perVideo: [],
      exclusions: buildExclusionReport({
        excluded: [{ videoId: null, category: "manifest_invalid", reason: "manifest 校验失败" }],
      }),
      feedback: { total: 0, includedCount: 0, excludedCount: 0, trainingEligibleCount: 0, details: [] },
    };
  }
  const videos = Array.isArray(manifest?.videos) ? manifest.videos : [];
  const baselineLookup = baselineRecords instanceof Map ? baselineRecords : new Map(Object.entries(baselineRecords ?? {}));
  const candidateLookup = candidateRecords instanceof Map ? candidateRecords : new Map(Object.entries(candidateRecords ?? {}));

  // manifest.exclusions 里显式声明的排除（按 videoId 索引）。用户在建立评估集时主动标记
  // 「这段标注未完成 / 数据不可用」，必须真正生效，否则人工排除等于摆设。
  const explicitExclusions = new Map();
  for (const item of Array.isArray(manifest?.exclusions) ? manifest.exclusions : []) {
    if (item && typeof item === "object" && typeof item.videoId === "string" && item.videoId) {
      explicitExclusions.set(item.videoId, item);
    }
  }

  const included = [];
  const excluded = [];
  const sideChannel = [];
  const perVideo = [];
  // 每个视频的「视频级排除原因」：视频因来源/授权/身份校验失败被排除时，
  // 它附属的反馈也必须同步排除，不得反称可进入正式指标。
  const videoExclusionReasons = new Map();
  // 准入警告：明确记录 metadata_incomplete 的视频允许进指标，但必须在报告里单列注明。
  const admissionWarnings = [];

  videos.forEach((video) => {
    const identity = video?.videoIdentity;
    const explicitExclusion = explicitExclusions.get(video?.videoId) ?? null;
    const baselineRecord = baselineLookup.get(identity) ?? null;
    const candidateRecord = candidateLookup.get(identity) ?? null;

    // 两边都要有完整记录：只有一边有的比较没有意义，会把「记录缺失」误读成「模型差异」。
    const baselineCheck = classifyVideo({ video, record: baselineRecord, expectedSplit: manifest?.split, explicitExclusion });
    const candidateCheck = classifyVideo({ video, record: candidateRecord, expectedSplit: manifest?.split, explicitExclusion });
    if (!baselineCheck.included) {
      excluded.push({ videoId: video?.videoId ?? null, category: baselineCheck.category, reason: `baseline: ${baselineCheck.reason}` });
      videoExclusionReasons.set(video?.videoId ?? null, { category: baselineCheck.category, reason: baselineCheck.reason });
      return;
    }
    if (!candidateCheck.included) {
      excluded.push({ videoId: video?.videoId ?? null, category: candidateCheck.category, reason: `candidate: ${candidateCheck.reason}` });
      videoExclusionReasons.set(video?.videoId ?? null, { category: candidateCheck.category, reason: candidateCheck.reason });
      return;
    }

    // 明确记录 metadata_incomplete 的视频：允许进指标（数据具备完整真值 + 检测来源有效），
    // 但单列注明版本未知（baseline / candidate 分别标注）。
    // 注意：allowedFor 必须与实际计算口径一致——召回率在完整真值下仍可计算；
    // 限制仅在于「不构成模型/版本比较通过」（因为版本字段未知）。
    if (Array.isArray(baselineCheck.algorithmIncomplete) && baselineCheck.algorithmIncomplete.length > 0) {
      for (const sourceKey of baselineCheck.algorithmIncomplete) {
        admissionWarnings.push({
          videoId: video?.videoId ?? null,
          side: "baseline",
          source: sourceKey,
          detail: baselineCheck.algorithmDetail,
          allowedFor: "可参与精确率与召回率计算（完整真值 + 检测来源有效）；该来源版本/模型元信息不完整，不构成模型版本比较通过",
        });
      }
    }
    if (Array.isArray(candidateCheck.algorithmIncomplete) && candidateCheck.algorithmIncomplete.length > 0) {
      for (const sourceKey of candidateCheck.algorithmIncomplete) {
        admissionWarnings.push({
          videoId: video?.videoId ?? null,
          side: "candidate",
          source: sourceKey,
          detail: candidateCheck.algorithmDetail,
          allowedFor: "可参与精确率与召回率计算（完整真值 + 检测来源有效）；该来源版本/模型元信息不完整，不构成模型版本比较通过",
        });
      }
    }

    const baselineMetrics = videoMetrics({ video, record: baselineRecord });
    const candidateMetrics = videoMetrics({ video, record: candidateRecord });

    // 真值不完整：不排除，单列，且禁止参与召回率。
    if (!baselineMetrics.recallReportable || !candidateMetrics.recallReportable) {
      sideChannel.push({
        videoId: video?.videoId ?? null,
        category: SIDE_CHANNEL,
        reason: `真值不完整（${video?.truthCompleteness}），仅可报候选级精确率，禁止计算整段召回率`,
      });
    } else {
      included.push({ videoId: video?.videoId ?? null });
    }

    perVideo.push({
      videoId: video?.videoId ?? null,
      videoIdentity: identity ?? null,
      truthCompleteness: video?.truthCompleteness ?? null,
      baseline: baselineMetrics,
      candidate: candidateMetrics,
      tpDelta: candidateMetrics.tp.value - baselineMetrics.tp.value,
      fpDelta: candidateMetrics.fp.value - baselineMetrics.fp.value,
    });
  });

  const baselineTotals = aggregateMetrics(perVideo.map((item) => item.baseline));
  const candidateTotals = aggregateMetrics(perVideo.map((item) => item.candidate));
  const truthCompleteCount = perVideo.filter((item) => item.baseline.recallReportable && item.candidate.recallReportable).length;
  const hitChanges = { lost: [], gained: [] };
  for (const row of perVideo) {
    for (const [side, other, key] of [['baseline','candidate','lost'], ['candidate','baseline','gained']]) {
      const otherHits = new Set(row[other].matched.map(hit => hit.truthTime));
      for (const hit of row[side].matched) if (!otherHits.has(hit.truthTime)) hitChanges[key].push({videoId:row.videoId,videoIdentity:row.videoIdentity,truthTime:hit.truthTime});
    }
  }

  const feedbackReport = (Array.isArray(feedbackSnapshots) ? feedbackSnapshots : []).map((snapshot) => {
    const snapshotIdentity = normalizeIdentity(snapshot?.videoFingerprintV2) ?? normalizeIdentity(snapshot?.videoFingerprint);
    const matchedVideo = videos.find((video) => normalizeIdentity(video?.videoIdentity) === snapshotIdentity) ?? null;
    const explicitExclusion = matchedVideo ? explicitExclusions.get(matchedVideo.videoId) ?? null : null;
    const videoExcludedReason = matchedVideo ? videoExclusionReasons.get(matchedVideo.videoId) ?? null : null;
    // 反馈所属视频不在本评估集内：它可能属于另一份 manifest 或另一批数据，
    // 绝不能让「别处」的反馈混进本集的反馈统计，否则反馈纳入数会被无关数据污染。
    // classifyFeedback 自身也会对「无匹配视频 / 身份不一致 / 未授权」做拒绝；这里只负责把
    // 显式排除与视频级排除原因透传进去（compareRuns 外层保护与函数内校验双重生效）。
    return classifyFeedback({ snapshot, video: matchedVideo, explicitExclusion, videoExcludedReason });
  });

  const decision = decideVerdict({
    manifest,
    baselineTotals,
    candidateTotals,
    includedCount: included.length,
    excludedCount: excluded.length,
    sideChannelCount: sideChannel.length,
    truthCompleteCount,
    admissionWarningsCount: admissionWarnings.length,
    lostHits: hitChanges.lost,
  });

  return {
    schemaVersion: 1,
    datasetId: manifest?.datasetId ?? null,
    split: manifest?.split ?? null,
    toleranceSeconds: MATCH_TOLERANCE_SECONDS,
    verdict: decision.verdict,
    evaluationIdentity: buildReportIdentity(manifest, baselineLookup, candidateLookup),
    hitChanges,
    reasons: decision.reasons,
    // 恒定 false：本模块没有启用模型的能力，启用是 model-version.cjs + 主 Agent 授权的事。
    modelEnabled: false,
    trainingExecuted: false,
    summary: {
      baseline: {
        tp: baselineTotals.tp,
        fp: baselineTotals.fp,
        fn: baselineTotals.fn,
        precisionPercent: percentage(baselineTotals.precision),
        recallPercent: percentage(baselineTotals.recall),
        recallReportable: baselineTotals.recallReportable,
      },
      candidate: {
        tp: candidateTotals.tp,
        fp: candidateTotals.fp,
        fn: candidateTotals.fn,
        precisionPercent: percentage(candidateTotals.precision),
        recallPercent: percentage(candidateTotals.recall),
        recallReportable: candidateTotals.recallReportable,
      },
      delta: {
        tpDelta: candidateTotals.tp.value - baselineTotals.tp.value,
        fpDelta: candidateTotals.fp.value - baselineTotals.fp.value,
        recallDeltaPp: baselineTotals.recall && candidateTotals.recall ? percentagePointDelta(baselineTotals.recall, candidateTotals.recall) : null,
        precisionDeltaPp:
          baselineTotals.precision && candidateTotals.precision
            ? percentagePointDelta(baselineTotals.precision, candidateTotals.precision)
            : null,
      },
    },
    perVideo,
    exclusions: buildExclusionReport({ included, excluded, sideChannel }),
    // 被排除（exclusions）与被允许但带警告（admissionWarnings）必须分开表达：
    // 前者不进指标，后者进指标但版本信息不全、需在报告里单列。
    admissionWarnings,
    feedback: {
      total: feedbackReport.length,
      includedCount: feedbackReport.filter((item) => item.included).length,
      excludedCount: feedbackReport.filter((item) => !item.included).length,
      // 永远为 0：用户反馈不自动取得训练资格。
      trainingEligibleCount: feedbackReport.filter((item) => item.trainingEligible).length,
      details: feedbackReport,
    },
  };
}

module.exports = {
  THRESHOLDS,
  VERDICT,
  matchEvents,
  videoMetrics,
  aggregateMetrics,
  percentagePointDelta,
  compareRuns,
};
