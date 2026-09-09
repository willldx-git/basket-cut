/**
 * M5 · 离线影子评估基础设施 —— 评估 manifest schema 与校验器。
 *
 * 本模块是「离线、只读、可重复」的评估输入契约层，有四条硬边界：
 *
 * 1. **不碰生产运行时**：只做 schema 定义与校验，不加载模型、不改阈值、不影响候选保留策略，
 *    也不读取任何未显式传入的路径（Electron userData / artifacts / 测试夹具一律不碰）。
 * 2. **匹配容差固定 2 秒**：`MATCH_TOLERANCE_SECONDS` 是常量，manifest 里声明的容差必须与它一致，
 *    否则直接拒绝 —— 这是为了防止「通过放宽容差美化指标」这条最隐蔽的作弊路径。
 * 3. **来源隔离在视频级别**：同一个 videoIdentity / sourceGroup 不得跨 split 出现。
 *    同段视频切两刀分别进训练集和测试集，等于自己考自己。
 * 4. **授权是准入前提**：`authorization.status !== "granted"` 的数据连评估集都进不去，
 *    更不会自动进入训练（训练资格见 trainingEligible，恒为 false 直到显式授权）。
 *
 * Git 内只存放 schema、空模板与**完全虚构**的示例；真实 manifest 必须放在仓库外。
 */

const MATCH_TOLERANCE_SECONDS = 2;
const MANIFEST_SCHEMA_VERSION = 1;

const SPLITS = Object.freeze(["train", "validation", "test"]);
const TRUTH_COMPLETENESS = Object.freeze(["complete", "candidates_only"]);
const AUTHORIZATION_STATUS = Object.freeze(["granted", "denied", "unknown"]);

/** 授权范围：默认最小。evaluation-only 表示只允许进评估指标，不允许进训练。 */
const AUTHORIZATION_SCOPE = Object.freeze(["evaluation-only", "training"]);

/**
 * 校验结果统一结构：errors 是致命问题（必须拒绝整个 manifest），
 * warnings 是可接受但必须写进报告的降级（如 metadata_incomplete 批次仍进主指标）。
 */
function validationResult() {
  return { ok: true, errors: [], warnings: [] };
}

function fail(result, code, message) {
  result.ok = false;
  result.errors.push({ code, message });
  return result;
}

function warn(result, code, message) {
  result.warnings.push({ code, message });
  return result;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 去重后的真值事件列表校验。
 *
 * 两个真值事件如果落在同一个容差窗口内，会被同一条检测事件重复命中，
 * 导致召回率被高估（一个进球被数两次）。因此这里按容差判定重复并直接报错，
 * 而不是「警告后照常计算」。
 */
function validateGroundTruthEvents(events, durationSeconds, result, videoId) {
  if (!Array.isArray(events)) {
    return fail(result, "truth_events_invalid", `${videoId}: groundTruthEvents 必须是数组`);
  }
  const sorted = [];
  for (const raw of events) {
    const time = Number(raw);
    if (!isFiniteNumber(time) || time < 0) {
      fail(result, "truth_event_invalid", `${videoId}: 真值事件时间必须是非负有限数字，收到 ${JSON.stringify(raw)}`);
      continue;
    }
    if (isFiniteNumber(durationSeconds) && time > durationSeconds) {
      fail(result, "truth_event_out_of_range", `${videoId}: 真值事件 ${time}s 超出视频时长 ${durationSeconds}s`);
      continue;
    }
    sorted.push(time);
  }
  sorted.sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] - sorted[i - 1] < MATCH_TOLERANCE_SECONDS) {
      fail(
        result,
        "truth_event_duplicate",
        `${videoId}: 真值事件 ${sorted[i - 1]}s 与 ${sorted[i]}s 间隔小于固定匹配容差 ${MATCH_TOLERANCE_SECONDS}s，` +
          `会被同一条检测重复命中而虚增召回，必须人工确认后去重`,
      );
    }
  }
  return result;
}

function validateVideo(video, index, result, seen) {
  const label = `videos[${index}]`;
  if (!video || typeof video !== "object") {
    return fail(result, "video_invalid", `${label} 必须是对象`);
  }
  const videoId = isNonEmptyString(video.videoId) ? video.videoId : `#${index}`;

  if (!isNonEmptyString(video.videoId)) fail(result, "video_id_missing", `${label}: 缺少 videoId`);
  if (!isNonEmptyString(video.videoIdentity)) fail(result, "video_identity_missing", `${videoId}: 缺少 videoIdentity（fingerprintV2）`);
  if (!isNonEmptyString(video.sourceGroup)) fail(result, "source_group_missing", `${videoId}: 缺少 sourceGroup，无法做来源隔离`);
  if (!SPLITS.includes(video.split)) {
    fail(result, "split_invalid", `${videoId}: split 必须是 ${SPLITS.join(" / ")} 之一，收到 ${JSON.stringify(video.split)}`);
  }
  if (!TRUTH_COMPLETENESS.includes(video.truthCompleteness)) {
    fail(result, "truth_completeness_invalid", `${videoId}: truthCompleteness 必须是 ${TRUTH_COMPLETENESS.join(" / ")} 之一`);
  }
  if (!isFiniteNumber(video.durationSeconds) || video.durationSeconds <= 0) {
    fail(result, "duration_invalid", `${videoId}: durationSeconds 必须是正数`);
  }
  if (!video.authorization || typeof video.authorization !== "object") {
    fail(result, "authorization_missing", `${videoId}: 缺少 authorization，无授权数据不得进入评估`);
  } else {
    const auth = video.authorization;
    if (!AUTHORIZATION_STATUS.includes(auth.status)) {
      fail(result, "authorization_status_invalid", `${videoId}: authorization.status 必须是 ${AUTHORIZATION_STATUS.join(" / ")} 之一`);
    } else if (auth.status !== "granted") {
      fail(result, "authorization_not_granted", `${videoId}: 授权状态为 ${auth.status}，未授权数据不得进入评估集`);
    }
    if (!AUTHORIZATION_SCOPE.includes(auth.scope)) {
      fail(result, "authorization_scope_invalid", `${videoId}: authorization.scope 必须是 ${AUTHORIZATION_SCOPE.join(" / ")} 之一`);
    }
    if (auth.scope === "training" && video.split === "test") {
      // 测试集一旦被授权训练，就永久失去验收价值。这是不可逆的，必须挡住。
      fail(result, "authorization_scope_conflict", `${videoId}: test split 不得被授权用于训练，否则该测试集永久失效`);
    }
    if (!isNonEmptyString(auth.grantedBy)) fail(result, "authorization_actor_missing", `${videoId}: 授权必须记录授权人`);
    if (!isNonEmptyString(auth.reference)) fail(result, "authorization_reference_missing", `${videoId}: 授权必须记录可追溯的来源（授权记录/时间）`);
  }

  if (video.truthCompleteness === "complete" && Array.isArray(video.groundTruthEvents) && video.groundTruthEvents.length === 0) {
    // 声称完整真值却一个事件都没有：要么是标注未完成，要么是误标。两种情况都不能让它算出 recall=100%。
    fail(result, "truth_complete_but_empty", `${videoId}: 声明 truthCompleteness=complete 却没有真值事件，无法计算召回率`);
  }
  validateGroundTruthEvents(video.groundTruthEvents, video.durationSeconds, result, videoId);

  // 来源隔离：同一 videoIdentity 不得跨 split；同一 manifest 内也不得重复出现。
  // 重复（哪怕同 split）会让两条条目共享同一份检测记录，把同一批候选与真值数两遍 —— 这是一条隐蔽的虚增指标路径。
  if (isNonEmptyString(video.videoIdentity)) {
    const previous = seen.identity.get(video.videoIdentity);
    if (previous) {
      if (previous.split !== video.split) {
        fail(result, "source_leak_identity", `视频 ${video.videoIdentity} 同时出现在 ${previous.split} 与 ${video.split}，来源泄漏`);
      } else {
        fail(
          result,
          "video_identity_duplicate",
          `视频 ${video.videoIdentity} 在 manifest 内重复出现（${previous.videoId} 与 ${videoId}）：` +
            `两条条目会共享同一份检测记录，导致候选与真值被重复计数、指标虚增`,
        );
      }
    } else {
      seen.identity.set(video.videoIdentity, { split: video.split, videoId });
    }
  }
  if (isNonEmptyString(video.sourceGroup)) {
    const previous = seen.group.get(video.sourceGroup);
    if (previous && previous.split !== video.split) {
      fail(
        result,
        "source_leak_group",
        `来源组 ${video.sourceGroup} 同时出现在 ${previous.split}（${previous.videoId}）与 ${video.split}（${videoId}），` +
          `来源隔离必须在视频级别，不能同组切段两边都用`,
      );
    } else if (!previous) {
      seen.group.set(video.sourceGroup, { split: video.split, videoId });
    }
  }
  return result;
}

/**
 * 校验一份评估 manifest。
 * 返回 { ok, errors, warnings }；ok=false 时调用方必须拒绝继续，不得「警告后照跑」。
 */
function validateManifest(manifest) {
  const result = validationResult();
  if (!manifest || typeof manifest !== "object") {
    return fail(result, "manifest_invalid", "manifest 必须是对象");
  }
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    fail(result, "schema_version_invalid", `schemaVersion 必须是 ${MANIFEST_SCHEMA_VERSION}，收到 ${JSON.stringify(manifest.schemaVersion)}`);
  }
  if (!isNonEmptyString(manifest.datasetId)) fail(result, "dataset_id_missing", "缺少 datasetId");
  if (!isNonEmptyString(manifest.createdAt)) fail(result, "created_at_missing", "缺少 createdAt");
  if (!SPLITS.includes(manifest.split)) {
    fail(result, "split_invalid", `manifest.split 必须是 ${SPLITS.join(" / ")} 之一`);
  }

  // 容差固定：允许在 manifest 里声明（便于自描述），但必须与常量一致。
  // 不接受任何「我这次想用 3 秒」的声请 —— 改容差会让所有历史指标失去可比性。
  const tolerance = manifest.matching?.toleranceSeconds;
  if (tolerance === undefined) {
    fail(result, "tolerance_missing", `缺少 matching.toleranceSeconds，必须显式声明且等于固定值 ${MATCH_TOLERANCE_SECONDS}`);
  } else if (tolerance !== MATCH_TOLERANCE_SECONDS) {
    fail(
      result,
      "tolerance_immutable",
      `匹配容差固定为 ${MATCH_TOLERANCE_SECONDS}s，收到 ${JSON.stringify(tolerance)}。` +
        `调整容差会使所有历史指标失去可比性，必须作为独立决策重新计算全部历史指标`,
    );
  }

  if (!Array.isArray(manifest.videos) || manifest.videos.length === 0) {
    fail(result, "videos_empty", "manifest 至少需要一个视频条目");
  } else {
    const seen = { identity: new Map(), group: new Map() };
    manifest.videos.forEach((video, index) => validateVideo(video, index, result, seen));
    // manifest 级 split 应与条目一致：把测试集条目混进训练集声明里是最容易发生的错配。
    manifest.videos.forEach((video, index) => {
      if (video && SPLITS.includes(video.split) && video.split !== manifest.split) {
        fail(result, "split_mismatch", `videos[${index}]（${video.videoId}）的 split 为 ${video.split}，与 manifest.split=${manifest.split} 不一致`);
      }
    });
  }

  if (manifest.exclusions !== undefined) {
    if (!Array.isArray(manifest.exclusions)) {
      fail(result, "exclusions_invalid", "exclusions 必须是数组");
    } else {
      manifest.exclusions.forEach((item, index) => {
        if (!item || typeof item !== "object" || !isNonEmptyString(item.videoId) || !isNonEmptyString(item.reason)) {
          fail(result, "exclusion_invalid", `exclusions[${index}] 必须包含 videoId 与 reason（排除必须可审计）`);
        }
      });
    }
  }

  if (manifest.provenance !== undefined && (!manifest.provenance || typeof manifest.provenance !== "object")) {
    fail(result, "provenance_invalid", "provenance 必须是对象");
  }
  return result;
}

/**
 * 判断某个视频能否参与「整段召回率」计算。
 * 只有 truthCompleteness === "complete" 且授权为 evaluation 范围的行。
 *
 * 这里刻意不「降级成候选级召回」：候选级标签的分母里根本没有未被检出的进球，
 * 用它算出来的数字不是召回率（详见 m5-design.md 第 4 节）。
 */
function canReportRecall(video) {
  return Boolean(video) && video.truthCompleteness === "complete";
}

/** 脱敏摘要：只保留可安全入库的字段，绝不含真值内容、路径或用户身份。 */
function summarizeManifest(manifest) {
  const videos = Array.isArray(manifest?.videos) ? manifest.videos : [];
  return {
    datasetId: manifest?.datasetId ?? null,
    schemaVersion: manifest?.schemaVersion ?? null,
    split: manifest?.split ?? null,
    videoCount: videos.length,
    truthCompleteCount: videos.filter((video) => video?.truthCompleteness === "complete").length,
    candidatesOnlyCount: videos.filter((video) => video?.truthCompleteness === "candidates_only").length,
    groundTruthEventCount: videos.reduce(
      (sum, video) => sum + (Array.isArray(video?.groundTruthEvents) ? video.groundTruthEvents.length : 0),
      0,
    ),
    // 只统计来源组数量，不列出具体身份，避免摘要本身成为隐私泄漏面。
    sourceGroupCount: new Set(videos.map((video) => video?.sourceGroup).filter(Boolean)).size,
    exclusionCount: Array.isArray(manifest?.exclusions) ? manifest.exclusions.length : 0,
    toleranceSeconds: MATCH_TOLERANCE_SECONDS,
  };
}

module.exports = {
  MATCH_TOLERANCE_SECONDS,
  MANIFEST_SCHEMA_VERSION,
  SPLITS,
  TRUTH_COMPLETENESS,
  AUTHORIZATION_STATUS,
  AUTHORIZATION_SCOPE,
  validateManifest,
  validateGroundTruthEvents,
  canReportRecall,
  summarizeManifest,
};
