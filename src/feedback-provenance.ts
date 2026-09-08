import type { BallTrackingResult, DetectionResult, FeedbackSnapshot, ProjectClip } from "./types";

export type ProvenanceResult = DetectionResult | BallTrackingResult;
export type FeedbackBatchRelation = "current" | "historical" | "legacy" | "unknown";

/** 手动篮球候选必须使用局部篮球跟踪批次；其它候选与漏检使用整段识别批次。 */
export function provenanceResultForClip(
  clip: ProjectClip | null,
  detectionResult: DetectionResult | null,
  ballTrackingResult: BallTrackingResult | null,
): ProvenanceResult | null {
  return clip?.source === "manual-ball" ? ballTrackingResult : detectionResult;
}

/** 明确区分本批次、历史批次和 M4 前无 runId 的旧快照，避免 UI 静默混同。 */
export function feedbackBatchRelation(snapshot: FeedbackSnapshot | undefined, currentRunId?: string): FeedbackBatchRelation {
  if (!snapshot) return "unknown";
  if (!snapshot.runId) return "legacy";
  if (!currentRunId) return "historical";
  return snapshot.runId === currentRunId ? "current" : "historical";
}

/**
 * 该快照是否属于指定批次 —— 与后端 `buildSnapshotId` 必须同口径，否则前端会拿错快照、
 * 表现为「明明没提交却显示已提交」或「撤销删掉了别的批次的快照」。
 *
 * 两种快照**不带批次维度**，只按稳定标识匹配：
 * 1. 无 runId 的旧快照（M4 之前，legacy，不允许静默迁移）
 * 2. 手动漏检且未关联检测批次（attribution.linked === false）—— 没有可归因批次时按批次拆分会裂成多份
 */
export function snapshotBelongsToBatch(snapshot: FeedbackSnapshot, currentRunId?: string): boolean {
  // 无 runId 的旧快照不属于任何批次。当前有批次时它**不能**被当成「本批次已提交」——
  // 否则重新识别后旧快照会把新批次的提交入口锁死，而后端其实允许新批次另存一份（id 不同）。
  if (!snapshot.runId) return !currentRunId;
  if (snapshot.source === "manual" && snapshot.attribution?.linked === false) return true;
  return Boolean(currentRunId) && snapshot.runId === currentRunId;
}
