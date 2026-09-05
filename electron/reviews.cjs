const fs = require("node:fs");
const path = require("node:path");

const allowedStatuses = new Set(["confirmed_goal", "false_positive"]);
const allowedSources = new Set(["automatic", "manual-ball"]);

function normalizeRegion(region) {
  if (!region || [region.x, region.y, region.width, region.height].some((value) => !Number.isFinite(value))) throw new Error("无效的篮球修正区域");
  if (region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0 || region.x + region.width > 1 || region.y + region.height > 1) throw new Error("篮球修正区域越界");
  return { x: region.x, y: region.y, width: region.width, height: region.height };
}

function normalizeBallCorrection(correction) {
  if (correction === undefined || correction === null) return undefined;
  if (!Number.isFinite(correction.time) || correction.time < 0 || !["correct_ball", "wrong_candidate"].includes(correction.kind)) throw new Error("无效的篮球位置修正");
  return { time: Number(correction.time.toFixed(3)), kind: correction.kind, region: normalizeRegion(correction.region) };
}

function readCandidateReviews(storagePath) {
  try {
    const reviews = JSON.parse(fs.readFileSync(storagePath, "utf8"));
    return Array.isArray(reviews) ? reviews : [];
  } catch {
    return [];
  }
}

function saveCandidateReview(storagePath, review) {
  if (!review || typeof review.videoPath !== "string" || !path.isAbsolute(review.videoPath)) throw new Error("无效的视频路径");
  if (!Number.isFinite(review.eventTime) || review.eventTime < 0) throw new Error("无效的候选时间");
  if (!allowedStatuses.has(review.status) || !allowedSources.has(review.source)) throw new Error("无效的复核结果");
  if (review.status === "false_positive" && (typeof review.reason !== "string" || !review.reason)) throw new Error("误报需要选择原因");
  const ballCorrection = normalizeBallCorrection(review.ballCorrection);
  const normalized = {
    videoPath: review.videoPath,
    eventTime: Number(review.eventTime.toFixed(3)),
    source: review.source,
    status: review.status,
    reason: review.status === "false_positive" ? review.reason : undefined,
    ...(typeof review.candidateId === "string" && review.candidateId ? { candidateId: review.candidateId } : {}),
    ...(typeof review.projectId === "string" && review.projectId ? { projectId: review.projectId } : {}),
    ...(ballCorrection ? { ballCorrection } : {}),
    updatedAt: new Date().toISOString(),
  };
  const reviews = readCandidateReviews(storagePath);
  const index = reviews.findIndex((item) => item.videoPath === normalized.videoPath && item.source === normalized.source && Math.abs(item.eventTime - normalized.eventTime) < 0.001);
  if (index >= 0) reviews[index] = normalized;
  else reviews.push(normalized);
  fs.mkdirSync(path.dirname(storagePath), { recursive: true });
  fs.writeFileSync(storagePath, JSON.stringify(reviews, null, 2), "utf8");
  return normalized;
}

function readRegressionReviews(storagePath) {
  return readCandidateReviews(storagePath);
}

function saveRegressionReview(storagePath, review) {
  if (!review || typeof review.itemId !== "string" || !review.itemId) throw new Error("无效的复核条目");
  if (typeof review.reportKey !== "string" || !review.reportKey) throw new Error("无效的回归报告");
  if (!allowedStatuses.has(review.status)) throw new Error("无效的复核结果");
  if (review.status === "false_positive" && (typeof review.reason !== "string" || !review.reason)) throw new Error("误报需要选择原因");
  const ballCorrection = normalizeBallCorrection(review.ballCorrection);
  const normalized = {
    reportKey: review.reportKey,
    itemId: review.itemId,
    status: review.status,
    reason: review.status === "false_positive" ? review.reason : undefined,
    ...(ballCorrection ? { ballCorrection } : {}),
    updatedAt: new Date().toISOString(),
  };
  const reviews = readRegressionReviews(storagePath);
  const index = reviews.findIndex((item) => item.reportKey === normalized.reportKey && item.itemId === normalized.itemId);
  if (index >= 0) reviews[index] = normalized;
  else reviews.push(normalized);
  fs.mkdirSync(path.dirname(storagePath), { recursive: true });
  fs.writeFileSync(storagePath, JSON.stringify(reviews, null, 2), "utf8");
  return normalized;
}

module.exports = { readCandidateReviews, saveCandidateReview, readRegressionReviews, saveRegressionReview };
