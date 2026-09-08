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
});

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
function classifyVideo({ video, record, expectedSplit = null }) {
  if (!video || typeof video !== "object") {
    return { included: false, category: EXCLUSION_CATEGORY.MANIFEST_INVALID, reason: "视频条目缺失" };
  }
  const videoId = video.videoId ?? "(未命名视频)";

  const auth = video.authorization ?? {};
  if (auth.status !== "granted") {
    return { included: false, category: EXCLUSION_CATEGORY.NOT_AUTHORIZED, reason: `${videoId}: 授权状态为 ${auth.status ?? "未知"}，未授权数据不得进入评估` };
  }
  if (auth.scope === "training" && (video.split ?? expectedSplit) === "test") {
    return { included: false, category: EXCLUSION_CATEGORY.NOT_AUTHORIZED, reason: `${videoId}: test 数据被授权训练，该测试集已永久失效` };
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
  return { included: true, category: null, reason: `${videoId}: 通过来源与授权校验` };
}

/**
 * 判断一条反馈快照能否进入正式指标 / 未来训练。
 *
 * 用户反馈默认 `trainingEligible: false`；只有显式、可审计、可撤销的批次授权才能改变这一点，
 * 而本轮（M5 基础设施）**不提供任何自动提升资格的路径**，只负责如实标注与排除。
 */
function classifyFeedback({ snapshot, video = null }) {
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
  if (!snapshot.algorithm) {
    return {
      included: false,
      category: EXCLUSION_CATEGORY.MISSING_PROVENANCE,
      reason: `${id}: 缺少算法归属，无法确认该反馈对应哪个模型版本`,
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
  if (video) {
    const videoIdentity = normalizeIdentity(video.videoIdentity);
    const snapshotIdentity = normalizeIdentity(snapshot.videoFingerprintV2) ?? normalizeIdentity(snapshot.videoFingerprint);
    if (videoIdentity && snapshotIdentity && videoIdentity !== snapshotIdentity) {
      return {
        included: false,
        category: EXCLUSION_CATEGORY.VIDEO_IDENTITY_MISMATCH,
        reason: `${id}: 反馈所属视频与评估集条目不一致，不得纳入该集指标`,
        trainingEligible: false,
      };
    }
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
  buildExclusionReport,
};
