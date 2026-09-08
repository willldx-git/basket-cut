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

