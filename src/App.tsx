import { Fragment, useEffect, useRef, useState } from "react";
import { resolveTrimPlayhead } from "./timeline-playhead";
import { fittedClipViewport, visibleEdgePosition } from "./timeline-layout";
import { buildSourceBlocks, occupyingSourceClips, visibleSourceBlocks, clampVisibleSeconds, clampScrollLeft, zoomViewport, defaultSourceViewport, timeToX, xToTime, MIN_VISIBLE_SECONDS, MAX_VISIBLE_SECONDS } from "./timeline-source-layout";
import { beginManualAdd, snapManualStart, resolveManualEnd, adjustManualStartEdge, adjustManualEndEdge, manualAddRange, computeManualConflicts, type ManualAddState } from "./manual-add-state";
import { resolveGoalMarker } from "./goal-interval-display";
import { contentBoxFor, rectToBoxPercent, pointToBoxPercent, rotatePoint, trackSegments, groupTrackSegments } from "./debug-overlay-geometry";
import { randomUUID } from "./feedback-identity";
import { feedbackBatchRelation, provenanceResultForClip, snapshotBelongsToBatch } from "./feedback-provenance";
import { debugModeToggleState, debugPanelLayout } from "./debug-panel-layout";
import { appRuntimeClient, taskSnapshotBelongsToProject, terminalSnapshotIsCurrent, type WebClipRangeIntent, type WebDebugCandidate } from "./app-runtime-client";
import { getLocalRuntimeState, subscribeLocalRuntime, type LocalRuntimeState } from "./local-web-runtime";
import type { DragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import type { AnalysisState, BallMark, BallTrackingResult, BallValidationResult, CandidateReview, CandidateReviewStatus, DetectionFrame, DetectionResult, ExportPreflight, ExportRequest, FeedbackSnapshot, HoopCandidate, HoopRegion, PerformanceMode, ProjectClip, ProjectLoadResult, ProjectSourceStatus, ProjectState, RegressionReviewQueue, ReplacementChoice, SetupPanel, VideoFile } from "./types";

type Clip = ProjectClip;

const MIN_SOURCE_CLIP_PX = 40;
// 0102：撤销 / 回退历史栈上限，超出后丢弃最旧的一步。
const CLIP_HISTORY_LIMIT = 50;

type TimelineDrag = {
  kind: "playhead" | "move" | "trim-start" | "trim-end" | "source-trim-start" | "source-trim-end";
  pointerId: number;
  startX: number;
  clipId?: Clip["id"];
  initialStart?: number;
  initialDuration?: number;
  returnPlayhead?: number;
  lastTime?: number;
  beforeClips?: Clip[];
  proposedStart?: number;
  proposedDuration?: number;
};

type PendingClipChange = { before: Clip[]; after: Clip[]; affected: Clip[]; label: string; seekTo?: number; cancelSeekTo?: number; fitClipId?: Clip["id"]; web?: { confirmationToken: string; intent: WebClipRangeIntent } };
type TrimTooltip = { side: "left" | "right"; time: number; trimmed: number; duration: number; position: number };
type TimelineDraft = {
  clipId: Clip["id"];
  start: number;
  duration: number;
  visualStart: number;
  visualDuration: number;
};
type TimelineTick = { time: number; major: boolean };

type ManualAddDrag = { edge: "start" | "end"; pointerId: number };

function TrimBubbleContent({ seconds }: { seconds: number }) {
  return <>
    <svg className="trim-pin" viewBox="0 0 28 36" aria-hidden="true"><path d="M14 1C6.8 1 1 6.8 1 14c0 7 5.5 11.7 13 21 7.5-9.3 13-14 13-21C27 6.8 21.2 1 14 1Z" /></svg>
    <span className="trim-bubble-content"><small>{Number(seconds.toFixed(1))}s</small><svg viewBox="0 0 20 16" aria-hidden="true"><circle cx="4" cy="4" r="2.5" /><circle cx="4" cy="12" r="2.5" /><path d="m6 5 12 8M6 11 18 3" /></svg></span>
  </>;
}

type RegionDrag = { pointerId: number; startX: number; startY: number };
type BallMarkDrag = { pointerId: number; startX: number; startY: number; currentX: number; currentY: number };
type VideoContentBox = { left: number; top: number; width: number; height: number };

const falsePositiveReasons = [
  { id: "missed_shot", label: "投篮未进" },
  { id: "ball_bounce", label: "篮球落地或反弹" },
  { id: "net_motion", label: "篮网或篮筐晃动" },
  { id: "player_motion", label: "篮筐附近球员移动" },
  { id: "background_motion", label: "背景或光影变化" },
  { id: "wrong_track", label: "篮球轨迹关联错误" },
  { id: "not_ball", label: "识别到的不是篮球" },
  { id: "other", label: "其他原因" },
] as const;

function reviewReasonLabel(reason?: string) {
  return falsePositiveReasons.find((item) => item.id === reason)?.label ?? "未填写原因";
}

const idleAnalysis: AnalysisState = {
  status: "idle",
  progress: 0,
  stepIndex: 0,
  foundClips: 0,
  elapsedSeconds: 0,
  message: "等待开始分析",
  step: { id: "idle", label: "暂无进行中的任务", detail: "导入视频后，分析步骤会显示在这里" },
  steps: [],
};

function formatSize(bytes: number) {
  if (!bytes) return "0 MB";
  const gb = bytes / 1024 / 1024 / 1024;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 / 1024)} MB`;
}

function formatTime(seconds: number) {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  const remaining = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remaining.toFixed(1).padStart(4, "0")}`;
}

function formatTimelineTick(seconds: number) {
  const safe = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(safe / 60);
  const remaining = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
}

function formatEventConfidence(score?: number) {
  if (score === undefined) return "待确认";
  const percent = Math.max(0, Math.min(100, Math.round(score * 100)));
  const label = percent >= 60 ? "高" : percent >= 30 ? "中" : "低";
  return `${label} ${percent}%`;
}

function confidenceLevel(score?: number): "high" | "medium" | "low" {
  if (score === undefined) return "low";
  const percent = Math.max(0, Math.min(100, Math.round(score * 100)));
  return percent >= 60 ? "high" : percent >= 30 ? "medium" : "low";
}

function sortClips(items: Clip[]) {
  return [...items].sort((a, b) => a.start - b.start || String(a.id).localeCompare(String(b.id)));
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.max(minimum, Math.min(maximum, value));
}

function buildTimelineTicks(start: number, duration: number): TimelineTick[] {
  const majorStep = duration <= 3 ? 0.5
    : duration <= 8 ? 1
    : duration <= 20 ? 2
    : duration <= 45 ? 5
    : duration <= 90 ? 10
    : duration <= 240 ? 30
    : 60;
  const minorStep = majorStep / 4;
  const end = start + duration;
  const first = Math.ceil((start - 0.0001) / minorStep) * minorStep;
  const ticks: TimelineTick[] = [];
  for (let time = first; time <= end + 0.0001; time += minorStep) {
    const normalized = Number(time.toFixed(3));
    const major = Math.abs((normalized / majorStep) - Math.round(normalized / majorStep)) < 0.001;
    ticks.push({ time: normalized, major });
  }
  return ticks;
}

function App() {
  const [localRuntime, setLocalRuntime] = useState<LocalRuntimeState | null>(() => getLocalRuntimeState());
  const [project, setProject] = useState<ProjectState | null>(null);
  const [sourceStatus, setSourceStatus] = useState<ProjectSourceStatus>("empty");
  const [replacementChoice, setReplacementChoice] = useState<ReplacementChoice | null>(null);
  const [reimportConfirmOpen, setReimportConfirmOpen] = useState(false);
  const [pendingReimportVideo, setPendingReimportVideo] = useState<VideoFile | null>(null);
  const [video, setVideo] = useState<VideoFile | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisState>(idleAnalysis);
  const [clips, setClips] = useState<Clip[]>([]);
  const [clipThumbnails, setClipThumbnails] = useState<Record<string, string>>({});
  const [activeClipId, setActiveClipId] = useState<Clip["id"] | null>(null);
  const [performanceMode, setPerformanceMode] = useState<PerformanceMode>("均衡");
  const [exportQuality, setExportQuality] = useState("720p");
  const [exportDirectory, setExportDirectory] = useState<string | null>(null);
  const [exportMode, setExportMode] = useState<"combined" | "individual">("combined");
  const [exportIncludeAudio, setExportIncludeAudio] = useState(true);
  const [exportConflictPolicy, setExportConflictPolicy] = useState<"rename" | "overwrite">("rename");
  const [exportPreflight, setExportPreflight] = useState<ExportPreflight | null>(null);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [exportPreparing, setExportPreparing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(false);
  const [sourceDetailsExpanded, setSourceDetailsExpanded] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [playheadSeconds, setPlayheadSeconds] = useState(0);
  const [hoverPreviewTime, setHoverPreviewTime] = useState<number | null>(null);
  const [goalMarkerHover, setGoalMarkerHover] = useState(false);
  const [trimTooltip, setTrimTooltip] = useState<TrimTooltip | null>(null);
  const [timelineDraft, setTimelineDraft] = useState<TimelineDraft | null>(null);
  const [sourceTrimDraft, setSourceTrimDraft] = useState<{ clipId: number | string; start: number; duration: number } | null>(null);
  const [timelineVisibleSeconds, setTimelineVisibleSeconds] = useState(6);
  const [timelineViewportStart, setTimelineViewportStart] = useState<number | null>(null);
  const [sourceTimelineVisibleSeconds, setSourceTimelineVisibleSeconds] = useState(300);
  const [sourceTimelineScrollLeft, setSourceTimelineScrollLeft] = useState(0);
  const [manualAdd, setManualAdd] = useState<ManualAddState | null>(null);
  const [manualAddPointerTime, setManualAddPointerTime] = useState<number | null>(null);
  const [videoMuted, setVideoMuted] = useState(false);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [timelineDragging, setTimelineDragging] = useState(false);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [cancelDetectOpen, setCancelDetectOpen] = useState(false);
  const [pendingClipChange, setPendingClipChange] = useState<PendingClipChange | null>(null);
  // 0102：片段编辑历史 —— 撤销 / 回退。只保存 clips 快照。
  const [clipHistoryPast, setClipHistoryPast] = useState<Clip[][]>([]);
  const [clipHistoryFuture, setClipHistoryFuture] = useState<Clip[][]>([]);
  const [filenameTooltip, setFilenameTooltip] = useState<{ text: string; left: number; top: number } | null>(null);
  const [hoopRegion, setHoopRegion] = useState<HoopRegion | null>(null);
  const [hoopCandidates, setHoopCandidates] = useState<HoopCandidate[]>([]);
  const [regionEditing, setRegionEditing] = useState(false);
  const [regionConfirmed, setRegionConfirmed] = useState(false);
  const [videoContentBox, setVideoContentBox] = useState<VideoContentBox | null>(null);
  const [detectionResult, setDetectionResult] = useState<DetectionResult | null>(null);
  const [debugModeEnabled, setDebugModeEnabled] = useState(false);
  const [trajectoryScope, setTrajectoryScope] = useState<"current" | "all">("current");
  const [webDebugCandidate, setWebDebugCandidate] = useState<WebDebugCandidate | null>(null);
  const [webDebugFrames, setWebDebugFrames] = useState<DetectionFrame[]>([]);
  const [webDebugError, setWebDebugError] = useState<string | null>(null);
  const [webDebugKey, setWebDebugKey] = useState<string | null>(null);
  const [feedbackSnapshots, setFeedbackSnapshots] = useState<FeedbackSnapshot[]>([]);
  const [feedbackVersion, setFeedbackVersion] = useState(0);
  const [ballMark, setBallMark] = useState<BallMark | null>(null);
  const [ballMarkEditing, setBallMarkEditing] = useState(false);
  const [ballTrackingResult, setBallTrackingResult] = useState<BallTrackingResult | null>(null);
  const [ballValidation, setBallValidation] = useState<BallValidationResult | null>(null);
  const [activePanel, setActivePanel] = useState<SetupPanel>("source-preview");
  const [resultsStale, setResultsStale] = useState(false);
  const [ballCursor, setBallCursor] = useState<{ x: number; y: number } | null>(null);
  const [candidateReviews, setCandidateReviews] = useState<CandidateReview[]>([]);
  const [falsePositiveClipId, setFalsePositiveClipId] = useState<Clip["id"] | null>(null);
  const [regressionReviewQueue, setRegressionReviewQueue] = useState<RegressionReviewQueue | null>(null);
  const [regressionReviewOpen, setRegressionReviewOpen] = useState(false);
  const [regressionReviewIndex, setRegressionReviewIndex] = useState(0);
  const [includeBallCorrection, setIncludeBallCorrection] = useState(false);
  const [regressionCorrectionMode, setRegressionCorrectionMode] = useState(false);
  const [regressionCorrection, setRegressionCorrection] = useState<{ time: number; kind: "correct_ball"; region: HoopRegion } | null>(null);
  const dragDepth = useRef(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const timelineSurfaceRef = useRef<HTMLDivElement>(null);
  const timelineDragRef = useRef<TimelineDrag | null>(null);
  const manualAddDragRef = useRef<ManualAddDrag | null>(null);
  const clipRefs = useRef<Map<number | string, HTMLDivElement>>(new Map());
  const sourceScrollDraggedRef = useRef(false);
  const videoViewerRef = useRef<HTMLDivElement>(null);
  const regionSurfaceRef = useRef<HTMLDivElement>(null);
  const regionDragRef = useRef<RegionDrag | null>(null);
  const regionBeforeEditRef = useRef<HoopRegion | null>(null);
  const ballMarkBeforeEditRef = useRef<BallMark | null>(null);
  const detectionBeforeRef = useRef<DetectionResult | null>(null);
  const detectionCancelledRef = useRef(false);
  const ballMarkDragRef = useRef<BallMarkDrag | null>(null);
  const magnifierCanvasRef = useRef<HTMLCanvasElement>(null);
  const projectReadyRef = useRef(false);
  const projectRef = useRef<ProjectState | null>(null);
  const restoreStartedRef = useRef(false);
  const lastWebTerminalRevisionRef = useRef<string | null>(null);
  const latestWebTaskSnapshotRef = useRef<import("./local-web-api").LocalTaskSnapshot | null>(null);
  const hoverSeekFrameRef = useRef<number | null>(null);
  const hoverSeekTargetRef = useRef<number | null>(null);

  useEffect(() => subscribeLocalRuntime(setLocalRuntime), []);

  useEffect(() => {
    const bridge = window.basketCut;
    if (!bridge) return;
    bridge.getAnalysisState().then(setAnalysis);
    bridge.getRegressionReviewQueue?.().then(setRegressionReviewQueue).catch(() => setRegressionReviewQueue(null));
    const unsubscribe = bridge.onAnalysisProgress(setAnalysis);
    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const runtime = appRuntimeClient(localRuntime);
    if (!runtime || restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    runtime.loadCurrentProject().then((result) => {
      applyProjectResult(result, true);
    }).catch((error: Error) => {
      projectReadyRef.current = true;
      setToast(`当前项目恢复失败：${error.message}`);
    });
  }, [localRuntime]);

  useEffect(() => {
    const runtime = appRuntimeClient(localRuntime);
    if (!runtime?.web) return;
    return runtime.web.subscribeTasks((snapshot, next) => {
      if (!taskSnapshotBelongsToProject(snapshot, projectRef.current?.id)) return;
      latestWebTaskSnapshotRef.current = snapshot;
      setAnalysis(next);
      if (next.status === "running" && next.taskType === "detection") setActivePanel("analysis-progress");
      if (!["completed", "cancelled", "failed"].includes(next.status) || lastWebTerminalRevisionRef.current === snapshot.revision) return;
      lastWebTerminalRevisionRef.current = snapshot.revision;
      void runtime.loadCurrentProject().then((result) => {
        if (!terminalSnapshotIsCurrent(snapshot, latestWebTaskSnapshotRef.current, projectRef.current?.id)) return;
        applyProjectResult(result, true, true);
        setAnalysis(next);
        if (next.status === "failed") setToast(next.message);
        else if (next.status === "cancelled") setToast(next.taskType === "preview" ? "已取消预览准备" : next.taskType === "detection" ? "已取消识别" : next.taskType === "export" ? "已取消导出" : next.taskType === "hoop-location" ? "已取消篮筐定位" : "已取消局部校验");
        else if (next.taskType === "preview") setToast("兼容预览和素材缩略图已经准备完成");
        else if (next.taskType === "detection") setToast(`已生成 ${result.project?.clips.filter((clip) => clip.source === "automatic").length ?? 0} 个待确认进球片段`);
        else if (next.taskType === "export") setToast("导出完成，视频已保存到所选目录");
        else if (next.taskType === "ball-tracking") {
          const validation = result.project?.setup.ballValidation;
          setToast(validation?.status === "valid" ? `篮球基准已通过 2.5 秒局部检查，共跟踪 ${validation.trackedFrames} 帧；现在可以开始识别` : "局部检查没有形成有效篮球轨迹，请选择更清晰的一帧重新标记");
        }
      }).catch((error: Error) => setToast(`任务完成，但项目刷新失败：${error.message}`));
    }, () => setToast("任务进度连接中断，正在自动重连"));
  }, [localRuntime]);

  useEffect(() => {
    if (!project || !projectReadyRef.current || timelineDragging || pendingClipChange) return;
    const timer = window.setTimeout(() => void persistProject(), 350);
    return () => window.clearTimeout(timer);
  }, [project?.id, clips, activeClipId, performanceMode, exportQuality, exportDirectory, exportMode, exportIncludeAudio, rightPanelCollapsed, videoMuted, hoopRegion, hoopCandidates, regionConfirmed, ballMark, detectionResult, ballTrackingResult, ballValidation, activePanel, resultsStale, candidateReviews, timelineDragging, pendingClipChange]);

  useEffect(() => {
    if (!project?.id || !video || !clips.length) {
      setClipThumbnails({});
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      const request = web ? web.getClipThumbnails(project) : window.basketCut?.getClipThumbnails(project.id);
      if (!request) return;
      request.then((items) => {
        if (cancelled) return;
        setClipThumbnails(Object.fromEntries(items.filter((item) => item.thumbnailUrl).map((item) => [String(item.clipId), item.thumbnailUrl as string])));
      }).catch(() => { if (!cancelled) setClipThumbnails({}); });
    }, 800);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [project?.id, video?.path, clips.map((clip) => `${String(clip.id)}:${clip.thumbnailTime ?? clip.eventTime ?? clip.start}`).join("|")]);

  useEffect(() => {
    if (!project || !projectReadyRef.current) return;
    const timer = window.setTimeout(() => void persistProject(), 1500);
    return () => window.clearTimeout(timer);
  }, [project?.id, playheadSeconds, timelineVisibleSeconds, videoMuted]);

  useEffect(() => () => {
    if (hoverSeekFrameRef.current !== null) cancelAnimationFrame(hoverSeekFrameRef.current);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const viewer = videoViewerRef.current;
    if (!viewer || !video) {
      setVideoContentBox(null);
      return;
    }
    const update = () => {
      const bounds = viewer.getBoundingClientRect();
      // 用真实显示几何（rotation/SAR/DAR）计算内容框，保证叠加层落在视频实际画面区域，不落到 letterbox 黑边。
      const box = contentBoxFor({
        containerWidth: bounds.width,
        containerHeight: bounds.height,
        videoWidth: video.width,
        videoHeight: video.height,
        rotation: video.rotation,
        sampleAspectRatio: video.sampleAspectRatio,
        displayAspectRatio: video.displayAspectRatio,
      });
      setVideoContentBox(box);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewer);
    return () => observer.disconnect();
  }, [video]);

  const activeClip = clips.find((clip) => clip.id === activeClipId) ?? null;
  const previewClip = activeClip;
  const previewPlaybackStart = previewClip?.start ?? 0;
  const previewPlaybackDuration = previewClip?.duration ?? video?.duration ?? 0;
  const previewPlaybackEnd = previewPlaybackStart + previewPlaybackDuration;
  // The edit axis always reflects the committed range. AI range remains only as a restore reference.
  const previewRangeStart = previewPlaybackStart;
  const previewRangeDuration = previewPlaybackDuration;
  const previewRangeEnd = previewPlaybackEnd;
  const aiRangeStart = previewClip?.aiStart ?? previewPlaybackStart;
  const aiRangeDuration = previewClip?.aiDuration ?? previewPlaybackDuration;
  const aiRangeEnd = aiRangeStart + aiRangeDuration;
  const previewSourceUrl = video?.previewUrl;
  const activeGoalRawPosition = previewClip?.eventTime === undefined ? null : ((previewClip.eventTime - previewRangeStart) / Math.max(previewRangeDuration, 0.001)) * 100;
  const activeGoalExcluded = activeGoalRawPosition !== null && (activeGoalRawPosition < 0 || activeGoalRawPosition > 100);
  const leftTrimSeconds = previewClip ? Math.max(0, previewPlaybackStart - aiRangeStart) : 0;
  const rightTrimSeconds = previewClip ? Math.max(0, aiRangeEnd - previewPlaybackEnd) : 0;
  const activeClipTrimmed = leftTrimSeconds > 0.001 || rightTrimSeconds > 0.001;
  const candidateMaximumVisibleSeconds = previewClip ? Math.max(2, Math.min(6, previewRangeDuration)) : 6;
  const timelineViewportDuration = previewClip ? Math.min(previewRangeDuration, clamp(timelineVisibleSeconds, 2, candidateMaximumVisibleSeconds)) : previewRangeDuration;
  const timelineViewportMaximumStart = Math.max(previewRangeStart, previewRangeEnd - timelineViewportDuration);
  const effectiveTimelineViewportStart = previewClip
    ? clamp(timelineViewportStart ?? previewRangeStart, previewRangeStart, timelineViewportMaximumStart)
    : previewRangeStart;
  const effectiveTimelineViewportEnd = effectiveTimelineViewportStart + timelineViewportDuration;
  const leftBubblePosition = previewClip ? visibleEdgePosition(previewClip.start, effectiveTimelineViewportStart, timelineViewportDuration) : null;
  const rightBubblePosition = previewClip ? visibleEdgePosition(previewClip.start + previewClip.duration, effectiveTimelineViewportStart, timelineViewportDuration) : null;
  const hoopStepComplete = Boolean(video && regionConfirmed && hoopRegion);
  const canEnableDebugMode = Boolean(video && hoopStepComplete && analysis.status !== "running" && analysis.status !== "paused");
  const debugLayout = debugPanelLayout(debugModeEnabled, rightPanelCollapsed);
  const webRuntimeActive = getLocalRuntimeState()?.mode === "web";
  const expectedWebDebugKey = project && activeClip ? `${project.id}:${String(activeClip.id)}:${trajectoryScope}:${project.revision ?? ""}` : null;
  const activeWebDebugCandidate = webDebugKey === expectedWebDebugKey ? webDebugCandidate : null;
  const activeWebDebugFrames = webDebugKey === expectedWebDebugKey ? webDebugFrames : [];
  const activeProvenanceResult = provenanceResultForClip(activeClip, detectionResult, ballTrackingResult);
  const activeTrackId = webRuntimeActive
    ? activeWebDebugCandidate?.candidate?.trackId ?? undefined
    : activeClip?.eventTime !== undefined ? activeProvenanceResult?.goalCandidates?.find((candidate) => Math.abs(candidate.eventTime - (activeClip.eventTime ?? 0)) < 0.15)?.trackId : undefined;
  const activeDebugRunId = webRuntimeActive ? activeWebDebugCandidate?.runId ?? undefined : activeProvenanceResult?.runId;
  const debugOverlayFrames = webRuntimeActive ? activeWebDebugFrames : activeProvenanceResult?.frames ?? [];
  // 证据面板受轨迹范围开关控制：「当前候选」只取该候选所属轨道的球检测帧，匹配不到轨道就返回空，
  // 不拿全片帧冒充当前候选的证据；「全部候选」取所有含球检测结果的帧。
  const evidenceFrames = activeClip && (webRuntimeActive ? activeWebDebugCandidate : activeProvenanceResult)
    ? (webRuntimeActive
      ? activeWebDebugFrames.filter((frame) => frame.detections.some((item) => item.classKey === "sports_ball"))
      : trajectoryScope === "all"
      ? (activeProvenanceResult?.frames ?? []).filter((frame) => frame.detections.some((item) => item.classKey === "sports_ball"))
      : activeTrackId === undefined
        ? []
        : (activeProvenanceResult?.frames ?? []).filter((frame) => frame.detections.some((item) => item.classKey === "sports_ball" && item.trackId === activeTrackId))).slice(0, 40)
    : [];
  const activeDebugFeedback = debugModeEnabled ? currentFeedbackFor(activeClip, activeDebugRunId) : undefined;
  const activeFeedbackBatchRelation = feedbackBatchRelation(activeDebugFeedback, activeDebugRunId);
  const ballStepComplete = Boolean(hoopStepComplete && ballMark && ballValidation?.status === "valid");
  const setupReady = Boolean(video && hoopStepComplete && ballStepComplete);
  // 调试模式门控（D-4）：前置条件失效（如开始跑分析、篮筐被重置）时自动退出，
  // 否则 disabled 的开关不会自动取消勾选，门控形同虚设。
  useEffect(() => {
    if (debugModeEnabled && !canEnableDebugMode) setDebugModeEnabled(false);
  }, [debugModeEnabled, canEnableDebugMode]);
  // 反馈快照列表仅在调试模式下拉取，用于面板显示「已提交 / 可撤销」；提交或撤销后靠 feedbackVersion 刷新。
  useEffect(() => {
    if (!debugModeEnabled || !project?.id) { setFeedbackSnapshots([]); return; }
    let cancelled = false;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    const request = web ? web.listFeedback(project) : window.basketCut?.listFeedback(project.id);
    if (!request) return;
    void request
      .then((items) => { if (!cancelled) setFeedbackSnapshots(Array.isArray(items) ? items : []); })
      .catch(() => { if (!cancelled) setFeedbackSnapshots([]); });
    return () => { cancelled = true; };
  }, [debugModeEnabled, project?.id, feedbackVersion]);
  // Web 页面只读取后端白名单化的候选调试 DTO；不把完整 detectionResult、模型路径或本地文件路径送进浏览器。
  useEffect(() => {
    if (!webRuntimeActive || !debugModeEnabled || !project || !activeClip || (activeClip.source !== "automatic" && activeClip.source !== "manual-ball")) {
      setWebDebugCandidate(null);
      setWebDebugFrames([]);
      setWebDebugError(null);
      setWebDebugKey(null);
      return;
    }
    let cancelled = false;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (!web) return;
    setWebDebugCandidate(null);
    setWebDebugFrames([]);
    setWebDebugError(null);
    setWebDebugKey(null);
    void (async () => {
      try {
        const metadata = await web.getDebugCandidate(project, activeClip.id);
        const frames: DetectionFrame[] = [];
        let offset = 0;
        // 单页由服务端限制为 200 帧；顺序拉取并设置硬上限，避免损坏项目造成无限分页或浏览器内存失控。
        while (!cancelled && frames.length < 5000) {
          const page = await web.getDebugFrames(project, activeClip.id, trajectoryScope, offset);
          frames.push(...page.frames.map((frame) => ({
            time: frame.time,
            detections: frame.detections.flatMap((item) => item.classKey === "person" || item.classKey === "sports_ball" ? [{
              classId: item.classKey === "sports_ball" ? 32 : 0,
              classKey: item.classKey,
              label: item.label ?? (item.classKey === "sports_ball" ? "篮球" : "人物"),
              confidence: item.confidence ?? 0,
              x: item.x, y: item.y, width: item.width, height: item.height,
              ...(item.trackId !== null ? { trackId: item.trackId } : {}),
              trackStable: item.trackStable,
              trackMoving: item.trackMoving,
            }] : []),
          })));
          if (page.nextOffset === null || page.nextOffset <= offset) break;
          offset = page.nextOffset;
        }
        if (!cancelled) {
          setWebDebugCandidate(metadata);
          setWebDebugFrames(frames.slice(0, 5000));
          setWebDebugKey(expectedWebDebugKey);
          if (frames.length >= 5000) setWebDebugError("证据帧较多，当前仅显示前 5000 帧");
        }
      } catch {
        if (!cancelled) {
          setWebDebugCandidate(null);
          setWebDebugFrames([]);
          setWebDebugKey(expectedWebDebugKey);
          setWebDebugError("暂时无法读取该候选的调试证据");
        }
      }
    })();
    return () => { cancelled = true; };
  }, [webRuntimeActive, debugModeEnabled, project?.id, project?.revision, activeClip?.id, activeClip?.source, trajectoryScope, expectedWebDebugKey]);
  const hasAutomaticResults = clips.some((clip) => clip.source === "automatic");
  const detectHighlighted = resultsStale || (!hasAutomaticResults && setupReady);
  const showCandidateResults = hasAutomaticResults;
  const selectedClips = clips.filter((clip) => clip.selected && !clip.needsReconfirmation && !clip.isDeleted).sort((a, b) => a.start - b.start);
  const selectedDuration = selectedClips.reduce((sum, clip) => sum + clip.duration, 0);
  const falsePositiveClip = clips.find((clip) => clip.id === falsePositiveClipId);
  const visibleClips = sortClips(clips);
  const regressionReviewItem = regressionReviewQueue?.items[regressionReviewIndex];
  const regressionConfirmedCount = regressionReviewQueue?.items.filter((item) => item.reviewStatus === "confirmed_goal").length ?? 0;
  const regressionFalsePositiveCount = regressionReviewQueue?.items.filter((item) => item.reviewStatus === "false_positive").length ?? 0;
  const nearestCoarseFrame = detectionResult?.frames?.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, detectionResult.frames[0]);
  const nearestDenseFrame = detectionResult?.dense?.frames?.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, detectionResult.dense?.frames[0]);
  const goalTrackIds = new Set(detectionResult?.goalCandidates?.map((candidate) => candidate.trackId) ?? []);
  const visualScores = new Map([
    ...(detectionResult?.goalCandidates ?? []),
    ...(ballTrackingResult?.goalCandidates ?? []),
  ].map((candidate) => [Number(candidate.eventTime).toFixed(3), candidate.visualVerifier]));
  const nearestDetectionFrame = nearestCoarseFrame ? {
    time: goalTrackIds.size > 0 && nearestDenseFrame ? nearestDenseFrame.time : nearestCoarseFrame.time,
    detections: [
      ...nearestCoarseFrame.detections.filter((item) => item.classKey === "person"),
      ...(goalTrackIds.size > 0 && nearestDenseFrame
        ? nearestDenseFrame.detections.filter((item) => item.classKey === "sports_ball" && item.trackId !== undefined && goalTrackIds.has(item.trackId))
        : nearestCoarseFrame.detections.filter((item) => item.classKey === "sports_ball")),
    ],
  } : undefined;
  const nearestManualTrackFrame = ballTrackingResult?.frames?.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, ballTrackingResult.frames[0]);

  const timelineTicks = video
    ? previewClip
      ? buildTimelineTicks(effectiveTimelineViewportStart, timelineViewportDuration)
      : buildTimelineTicks(sourceTimelineScrollLeft, sourceTimelineVisibleSeconds)
    : [];
  const timelineClips = previewClip ? [previewClip] : clips;
  const displayedTimelineClips = timelineClips.map((clip) => timelineDraft?.clipId === clip.id
    ? { ...clip, start: timelineDraft.visualStart, duration: timelineDraft.visualDuration }
    : clip);
  // 0102 补充：拖动中被拖片段的边界实时变化，但 buildSourceBlocks 若仍基于原始 clips 计算，
  // gap 块会停在旧位置，缩短处露出父容器背景（表现为「空白」）。改为把 sourceTrimDraft
  // 应用到对应 clip 后再算分块，gap 块实时重算、始终贴合被拖片段右缘，铺满整条轨道。
  const sourceBlocks = video
    ? buildSourceBlocks(
        sourceTrimDraft
          ? clips.map((clip) => (clip.id === sourceTrimDraft.clipId ? { ...clip, start: sourceTrimDraft.start, duration: sourceTrimDraft.duration } : clip))
          : clips,
        video.duration,
      )
    : [];
  const displayedSourceBlocks = video ? visibleSourceBlocks(sourceBlocks, sourceTimelineScrollLeft, sourceTimelineVisibleSeconds) : [];
  const timelinePosition = (time: number) => previewClip
    ? ((time - effectiveTimelineViewportStart) / Math.max(timelineViewportDuration, 0.001)) * 100
    : ((time - sourceTimelineScrollLeft) / Math.max(sourceTimelineVisibleSeconds, 0.001)) * 100;
  const manualDraftRange = manualAdd ? manualAddRange(manualAdd) : null;
  const manualDraftStart = manualAdd?.start ?? null;
  const manualDraftEnd = manualAdd?.end ?? (manualAdd?.phase === "waiting-end" ? manualAddPointerTime : null);
  const manualDraftLeft = manualDraftStart === null ? 0 : timelinePosition(manualDraftStart);
  const manualDraftWidth = manualDraftStart === null || manualDraftEnd === null || manualDraftEnd <= manualDraftStart ? 0 : Math.max(0, timelinePosition(manualDraftEnd) - manualDraftLeft);
  const pendingManualConflicts = video ? computeManualConflicts(clips, video.duration) : [];
  const conflictedManualClipIds = new Set(pendingManualConflicts.map((conflict) => String(conflict.manualClipId)));
  const manualDraftOverlap = manualDraftStart !== null && manualDraftEnd !== null && manualDraftEnd > manualDraftStart && video
    ? clips.some((clip) => !clip.isDeleted && clip.start < manualDraftEnd && clip.start + clip.duration > manualDraftStart)
    : false;
  const activeGoalViewportPosition = previewClip?.eventTime === undefined ? null : timelinePosition(previewClip.eventTime);
  const activeGoalPosition = activeGoalViewportPosition === null ? null : clamp(activeGoalViewportPosition, 0, 100);
  const activeGoalOutsideViewport = activeGoalViewportPosition !== null && (activeGoalViewportPosition < 0 || activeGoalViewportPosition > 100);
  const activeGoalLabelAlignment = activeGoalPosition === null ? "" : activeGoalPosition < 13 ? "start" : activeGoalPosition > 87 ? "end" : "center";
  const goalMarker = previewClip ? resolveGoalMarker(previewClip) : null;
  const goalIntervalRawLeft = goalMarker?.mode === "interval" && goalMarker.interval ? timelinePosition(goalMarker.interval.start) : null;
  const goalIntervalRawRight = goalMarker?.mode === "interval" && goalMarker.interval ? timelinePosition(goalMarker.interval.end) : null;
  const goalIntervalLeft = goalIntervalRawLeft === null ? null : clamp(goalIntervalRawLeft, 0, 100);
  const goalIntervalRight = goalIntervalRawRight === null ? null : clamp(goalIntervalRawRight, 0, 100);
  // 视窗裁切仅影响绘制位置，不改变区间真实长度，也不取消“区间未完整保留”警告。
  const goalIntervalVisible = goalIntervalLeft !== null && goalIntervalRight !== null && goalIntervalRight > goalIntervalLeft;

  useEffect(() => {
    const player = videoRef.current;
    if (!player || !video) return;
    player.pause();
    setPreviewPlaying(false);
    const next = previewClip ? previewPlaybackStart : Math.max(0, Math.min(video.duration, playheadSeconds));
    player.currentTime = next;
    setPlayheadSeconds(next);
  }, [video?.previewUrl, previewClip?.id]);

  useEffect(() => {
    if (!previewClip) {
      setTimelineViewportStart(null);
      setTimelineDraft(null);
      return;
    }
    setTimelineViewportStart((current) => current === null ? previewClip.start : current);
  }, [previewClip?.id]);

  useEffect(() => {
    if (!previewClip) return;
    const visible = Math.min(previewClip.duration, clamp(timelineVisibleSeconds, 2, Math.max(2, Math.min(6, previewClip.duration))));
    setTimelineViewportStart((current) => clamp(current ?? previewClip.start, previewClip.start, Math.max(previewClip.start, previewClip.start + previewClip.duration - visible)));
  }, [previewClip?.start, previewClip?.duration, timelineVisibleSeconds]);

  function resetVideoState() {
    setVideo(null);
    setClips([]);
    setClipThumbnails({});
    setActiveClipId(null);
    setAnalysis(idleAnalysis);
    setPlayheadSeconds(0);
    setTimelineVisibleSeconds(6);
    setSourceTimelineVisibleSeconds(300);
    setSourceTimelineScrollLeft(0);
    setTimelineViewportStart(null);
    setTimelineDraft(null);
    setVideoMuted(false);
    setHoopRegion(null);
    setHoopCandidates([]);
    setRegionEditing(false);
    setRegionConfirmed(false);
    setDetectionResult(null);
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallValidation(null);
    setActivePanel("source-preview");
    setResultsStale(false);
    setBallCursor(null);
    setCandidateReviews([]);
    setFalsePositiveClipId(null);
    setExportDialogOpen(false);
    setExportPreflight(null);
    setExportPreparing(false);
  }

function withDisplayTime(items: Clip[]) {
  return items.map((clip) => ({ ...clip, time: formatTime(clip.start) }));
}

  function applyProjectResult(result: ProjectLoadResult, restored = false, quiet = false) {
    projectReadyRef.current = false;
    if (!result.project) {
      projectRef.current = null;
      setProject(null);
      setSourceStatus(result.sourceStatus ?? "empty");
      resetVideoState();
      projectReadyRef.current = true;
      return;
    }
    const restoredProject = result.project;
    projectRef.current = restoredProject;
    setProject(restoredProject);
    setSourceStatus(result.sourceStatus);
    setVideo(result.video);
    setClips(restoredProject.clips);
    setActiveClipId(restoredProject.activeClipId);
    setPlayheadSeconds(restoredProject.view.committedPlaybackTime ?? restoredProject.view.playheadSeconds);
    setTimelineVisibleSeconds(restoredProject.view.timelineVisibleSeconds ?? 6);
    const sourceViewport = defaultSourceViewport(result.video?.duration ?? restoredProject.sourceVideo?.duration ?? 0);
    setSourceTimelineVisibleSeconds(sourceViewport.visibleSeconds);
    setSourceTimelineScrollLeft(sourceViewport.scrollLeft);
    setTimelineViewportStart(null);
    setTimelineDraft(null);
    setHoverPreviewTime(null);
    setVideoMuted(restoredProject.view.muted);
    setRightPanelCollapsed(restoredProject.view.rightPanelCollapsed);
    setSourceDetailsExpanded(false);
    setHoopRegion(restoredProject.hoopRegion);
    setHoopCandidates(restoredProject.regionConfirmed ? [] : restoredProject.hoopCandidates ?? []);
    setRegionConfirmed(restoredProject.regionConfirmed);
    setRegionEditing(false);
    setDetectionResult(restoredProject.detectionResult);
    setBallMark(restoredProject.ballMark);
    setBallMarkEditing(false);
    setBallTrackingResult(restoredProject.ballTrackingResult);
    setBallValidation(restoredProject.setup.ballValidation);
    setActivePanel(restoredProject.setup.activePanel);
    setResultsStale(restoredProject.setup.resultsStale);
    setCandidateReviews(restoredProject.candidateReviews);
    setPerformanceMode(restoredProject.settings.performanceMode as PerformanceMode);
    setExportDirectory(restoredProject.export.directory);
    setExportQuality(restoredProject.export.quality);
    setExportMode(restoredProject.export.mode ?? "combined");
    setExportIncludeAudio((restoredProject.export.includeAudio ?? true) && Boolean(result.video?.audioCodec ?? restoredProject.sourceVideo?.audioCodec));
    setFalsePositiveClipId(null);
    setAnalysis(idleAnalysis);
    projectReadyRef.current = true;
    if (result.video) {
      const selected = result.video;
      if (!quiet) setToast(restored ? `已恢复项目：${restoredProject.name}` : `已创建项目：${restoredProject.name}`);
      if (!quiet) {
        appRuntimeClient(getLocalRuntimeState())?.prepareVideoPreview(selected, restoredProject).then((prepared) => {
          setVideo((current) => current?.path === prepared.path ? prepared : current);
          if (!restored) setToast(prepared.previewReady ? (prepared.previewPath === prepared.path ? "视频可以直接预览" : "兼容预览已经准备完成") : "正在准备兼容预览");
        }).catch((error: Error) => setToast(`预览准备失败：${error.message}`));
      }
    } else if (restoredProject.sourceVideo) {
      setToast(result.sourceStatus === "missing" ? "项目已恢复，但原视频已移动，请重新定位视频" : "项目已恢复，但原视频暂时无法读取");
    } else if (result.error) {
      setToast(result.error);
    }
  }

  async function persistProject(overrides: Partial<ProjectState> = {}) {
    const base = projectRef.current;
    if (!base || !projectReadyRef.current) return true;
    const snapshot: ProjectState = {
      ...base,
      ...overrides,
      clips: overrides.clips ?? clips,
      deletedClips: overrides.deletedClips ?? [],
      pendingManualConflicts: overrides.pendingManualConflicts ?? pendingManualConflicts,
      activeClipId: overrides.activeClipId === undefined ? activeClipId : overrides.activeClipId,
      hoopRegion: overrides.hoopRegion === undefined ? (regionEditing ? base.hoopRegion : hoopRegion) : overrides.hoopRegion,
      hoopCandidates: overrides.hoopCandidates ?? hoopCandidates,
      regionConfirmed: overrides.regionConfirmed ?? (regionEditing ? base.regionConfirmed : regionConfirmed),
      ballMark: overrides.ballMark === undefined ? (ballMarkEditing ? base.ballMark : ballMark) : overrides.ballMark,
      detectionResult: overrides.detectionResult === undefined ? detectionResult : overrides.detectionResult,
      ballTrackingResult: overrides.ballTrackingResult === undefined ? ballTrackingResult : overrides.ballTrackingResult,
      candidateReviews: overrides.candidateReviews ?? candidateReviews,
      setup: overrides.setup ?? { activePanel, ballValidation, resultsStale },
      view: { playheadSeconds, committedPlaybackTime: playheadSeconds, timelineZoom: 1, timelineScrollLeft: 0, showFullTimeline: true, timelineVisibleSeconds, rightPanelCollapsed, muted: videoMuted },
      export: { directory: exportDirectory, quality: exportQuality, mode: exportMode, includeAudio: exportIncludeAudio },
      settings: { performanceMode },
    };
    try {
      const runtime = appRuntimeClient(getLocalRuntimeState());
      if (!runtime) return false;
      const saved = await runtime.saveProject(snapshot);
      projectRef.current = saved;
      setProject(saved);
      return true;
    } catch (error) {
      setToast(`项目自动保存失败：${(error as Error).message}`);
      return false;
    }
  }

  async function createProjectForVideo(selected: VideoFile) {
    try {
      if (projectRef.current && projectReadyRef.current && !await persistProject()) return;
      const result = await appRuntimeClient(getLocalRuntimeState())?.createProjectFromVideo(selected, projectRef.current);
      if (!result?.project) return;
      applyProjectResult(result);
    } catch (error) {
      setToast(`无法创建项目：${(error as Error).message}`);
    }
  }

  async function selectVideoAndCreate() {
    try {
      const result = await appRuntimeClient(getLocalRuntimeState())?.selectAndCreateProject(
        projectRef.current && projectReadyRef.current ? () => persistProject() : undefined,
        projectRef.current,
      );
      if (result?.project) applyProjectResult(result);
    } catch (error) {
      setToast(`无法读取视频：${(error as Error).message}`);
    }
  }

  function chooseVideo() {
    if (video || project?.sourceVideo) {
      setPendingReimportVideo(null);
      setReimportConfirmOpen(true);
      return;
    }
    void selectVideoAndCreate();
  }

  async function confirmReimport() {
    setReimportConfirmOpen(false);
    const selected = pendingReimportVideo;
    setPendingReimportVideo(null);
    if (selected) await createProjectForVideo(selected);
    else await selectVideoAndCreate();
  }

  async function chooseReplacementVideo() {
    if (!project) return;
    try {
      const selected = await appRuntimeClient(getLocalRuntimeState())?.chooseReplacementVideo(project);
      if (!selected) return;
      if (selected.choice) {
        setReplacementChoice(selected.choice);
        return;
      }
      if (selected.result) applyProjectResult(selected.result, true);
      setToast("原视频已重新定位，项目编辑状态已恢复");
    } catch (error) {
      setToast(`重新定位失败：${(error as Error).message}`);
    }
  }

  async function confirmMismatchedReplacement() {
    if (!project || !replacementChoice) return;
    try {
      const result = await appRuntimeClient(getLocalRuntimeState())?.confirmReplacementVideo(project, replacementChoice);
      setReplacementChoice(null);
      if (result) applyProjectResult(result, true);
      setToast("已使用新视频：旧检测框已清除，片段已限制在新时长内");
    } catch (error) {
      setToast(`替换视频失败：${(error as Error).message}`);
    }
  }

  async function removeVideo() {
    videoRef.current?.pause();
    const runtime = appRuntimeClient(getLocalRuntimeState());
    if (runtime?.mode === "electron" && (analysis.status === "running" || analysis.status === "paused")) {
      detectionCancelledRef.current = true;
      void window.basketCut?.cancelAnalysis();
    }
    setRemoveConfirmOpen(false);
    setFilenameTooltip(null);
    try {
      if (project) {
        const result = await runtime?.clearCurrentProjectVideo(project);
        if (result) applyProjectResult(result);
      } else {
        resetVideoState();
      }
      setToast("视频已从当前项目移除，电脑里的原文件没有被删除");
    } catch (error) {
      setToast(`移除失败：${(error as Error).message}`);
    }
  }

  function showFilenameTooltip(event: ReactMouseEvent<HTMLDivElement>) {
    if (!video) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    setFilenameTooltip({
      text: video.name,
      left: Math.max(16, Math.min(bounds.left, window.innerWidth - 560)),
      top: bounds.bottom + 8,
    });
  }

  function beginRegionEdit() {
    if (!video) return;
    videoRef.current?.pause();
    setActivePanel("hoop-marking");
    setActiveClipId(null);
    setHoopCandidates([]);
    setBallMarkEditing(false);
    regionBeforeEditRef.current = hoopRegion;
    setRegionEditing(true);
    setRegionConfirmed(false);
    setToast(hoopRegion ? "拖动选框可重新设置篮筐区域" : "请在视频画面中拖动框选篮筐区域");
  }

  async function openHoopMarking() {
    if (!video || !project) return;
    videoRef.current?.pause();
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web) applyProjectResult(await web.setup(project, "open-hoop"), true, true);
      setActivePanel("hoop-marking");
      setActiveClipId(null);
      setRegionEditing(false);
      setBallMarkEditing(false);
      if (hoopRegion?.time !== undefined) seekVideo(hoopRegion.time, false, true);
    } catch (error) {
      setToast(`无法进入篮筐标记：${(error as Error).message}`);
    }
  }

  function cancelRegionEdit() {
    const previous = regionBeforeEditRef.current;
    setHoopRegion(previous);
    setRegionConfirmed(Boolean(previous));
    setRegionEditing(false);
    setBallMarkEditing(false);
    regionDragRef.current = null;
  }

  async function confirmRegion() {
    if (!hoopRegion || hoopRegion.width < 0.02 || hoopRegion.height < 0.02) {
      setToast("请先拖动框选一个有效的篮筐区域");
      return;
    }
    const confirmedRegion: HoopRegion = { ...hoopRegion, time: playheadSeconds };
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try {
        const result = await web.setup(project, "confirm-hoop", confirmedRegion);
        applyProjectResult(result, true, true);
        regionBeforeEditRef.current = result.project?.hoopRegion ?? confirmedRegion;
        setToast("篮筐区域已确认，篮球标记步骤已解锁");
      } catch (error) {
        setToast(`篮筐确认失败：${(error as Error).message}`);
      }
      return;
    }
    setHoopRegion(confirmedRegion);
    setRegionEditing(false);
    setBallMarkEditing(false);
    setHoopCandidates([]);
    setRegionConfirmed(true);
    setActivePanel("source-preview");
    setActiveClipId(null);
    const stale = Boolean(detectionResult || clips.some((clip) => clip.source === "automatic"));
    if (stale) setResultsStale(true);
    regionBeforeEditRef.current = confirmedRegion;
    void persistProject({ hoopRegion: confirmedRegion, hoopCandidates: [], regionConfirmed: true, setup: { activePanel: "source-preview", ballValidation, resultsStale: stale || resultsStale } });
    setToast("篮筐区域已确认，篮球标记步骤已解锁");
  }

  async function clearRegion() {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try {
        applyProjectResult(await web.setup(project, "clear-hoop"), true, true);
        regionBeforeEditRef.current = null;
        setToast("已清除篮筐区域");
      } catch (error) {
        setToast(`清除篮筐失败：${(error as Error).message}`);
      }
      return;
    }
    setHoopRegion(null);
    setHoopCandidates([]);
    setRegionEditing(false);
    setRegionConfirmed(false);
    setBallMark(null);
    setBallTrackingResult(null);
    setBallValidation(null);
    setActivePanel("source-preview");
    if (detectionResult) setResultsStale(true);
    regionBeforeEditRef.current = null;
    void persistProject({ hoopRegion: null, hoopCandidates: [], regionConfirmed: false, ballMark: null, ballTrackingResult: null, setup: { activePanel: "source-preview", ballValidation: null, resultsStale: Boolean(detectionResult) } });
    setToast("已清除篮筐区域");
  }

  function selectHoopCandidate(candidate: HoopCandidate) {
    regionBeforeEditRef.current = null;
    setHoopRegion(candidate.region);
    setRegionConfirmed(false);
    setRegionEditing(true);
    setToast(`已选择篮筐候选，置信度 ${Math.round(candidate.confidence * 100)}%；可直接确认或拖动重新框选`);
  }

  async function startAutoHoopLocation() {
    if (!video || regionConfirmed) return;
    videoRef.current?.pause();
    setHoopCandidates([]);
    setToast("正在从代表画面中自动定位篮筐");
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      const webResult = web && project ? await web.locateHoops(project) : null;
      if (webResult) applyProjectResult(webResult.project, true, true);
      const result = web ? webResult : await window.basketCut?.locateHoops(video, project?.id);
      if (!result) return;
      seekVideo(result.representativeTime);
      if (!result.candidates.length) {
        setToast("没有找到稳定篮筐候选，请使用手动框选");
        return;
      }
      if (result.candidates.length === 1) {
        setHoopCandidates(result.candidates);
        selectHoopCandidate(result.candidates[0]);
        return;
      }
      setHoopCandidates(result.candidates);
      setHoopRegion(null);
      setRegionConfirmed(false);
      setRegionEditing(false);
      setToast(`找到 ${result.candidates.length} 个篮筐候选，请在画面中选择一个`);
    } catch (error) {
      setToast(`自动定位失败：${(error as Error).message}；仍可使用手动框选`);
    }
  }

  function beginBallMarkEdit() {
    if (!video) return;
    if (!regionConfirmed) {
      setToast("请先确认篮筐区域，再标记篮球");
      return;
    }
    videoRef.current?.pause();
    if (ballMark?.time !== undefined) seekVideo(ballMark.time, false, true);
    setActivePanel("ball-marking");
    setActiveClipId(null);
    regionBeforeEditRef.current = hoopRegion;
    setRegionEditing(false);
    ballMarkBeforeEditRef.current = ballMark;
    setBallMarkEditing(true);
    setToast("请点击篮球中心，或拖动框选篮球；放大镜会帮助定位");
  }

  async function openBallMarking() {
    if (!video || !project || !regionConfirmed) return;
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web) applyProjectResult(await web.setup(project, "open-ball"), true, true);
      setActivePanel("ball-marking");
      setActiveClipId(null);
      beginBallMarkEdit();
    } catch (error) {
      setToast(`无法进入篮球标记：${(error as Error).message}`);
    }
  }

  function cancelBallMarkEdit() {
    setBallMark(ballMarkBeforeEditRef.current);
    setBallMarkEditing(false);
    setBallCursor(null);
    ballMarkDragRef.current = null;
  }

  async function confirmBallMark() {
    if (!video || !hoopRegion || !ballMark) return;
    setBallMarkEditing(false);
    setBallCursor(null);
    ballMarkBeforeEditRef.current = ballMark;
    setToast("篮球已标记，正在分析前后轨迹");
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web && project) {
        setAnalysis(await web.startBallValidation(project, ballMark));
        return;
      }
      const result = await window.basketCut?.trackMarkedBall(video, hoopRegion, ballMark, project?.id);
      if (!result) return;
      setBallTrackingResult(result);
      const validation: BallValidationResult = {
        status: result.summary.trackedFrames > 0 ? "valid" : "invalid",
        start: result.start,
        end: result.end,
        trackedFrames: result.summary.trackedFrames,
        checkedAt: new Date().toISOString(),
      };
      setBallValidation(validation);
      if (validation.status === "valid") {
        setActivePanel("source-preview");
        setActiveClipId(null);
        const stale = Boolean(detectionResult || clips.some((clip) => clip.source === "automatic"));
        if (stale) setResultsStale(true);
        void persistProject({ ballMark, ballTrackingResult: result, activeClipId: null, setup: { activePanel: "source-preview", ballValidation: validation, resultsStale: stale || resultsStale } });
        setToast(`篮球基准已通过 2.5 秒局部检查，共跟踪 ${result.summary.trackedFrames} 帧；现在可以开始识别`);
      } else {
        setActivePanel("ball-marking");
        void persistProject({ ballMark, ballTrackingResult: result, setup: { activePanel: "ball-marking", ballValidation: validation, resultsStale } });
        setToast("局部检查没有形成有效篮球轨迹，请选择更清晰的一帧重新标记");
      }
    } catch (error) {
      setToast(`篮球跟踪失败：${(error as Error).message}`);
    }
  }

  async function clearBallMark() {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try {
        applyProjectResult(await web.setup(project, "clear-ball"), true, true);
        ballMarkBeforeEditRef.current = null;
        setToast("已清除篮球基准和局部检查结果");
      } catch (error) {
        setToast(`清除篮球基准失败：${(error as Error).message}`);
      }
      return;
    }
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallValidation(null);
    setBallCursor(null);
    ballMarkBeforeEditRef.current = null;
    if (detectionResult) setResultsStale(true);
    void persistProject({ ballMark: null, ballTrackingResult: null, setup: { activePanel: "source-preview", ballValidation: null, resultsStale: Boolean(detectionResult) } });
    setToast("已清除篮球基准和局部检查结果");
  }

  async function startLocalDetection() {
    if (!video || !regionConfirmed || !ballMark || ballValidation?.status !== "valid") {
      setToast("请先依次完成导入视频、标记篮筐和标记篮球三步准备");
      return;
    }
    setActivePanel("analysis-progress");
    setActiveClipId(null);
    detectionCancelledRef.current = false;
    detectionBeforeRef.current = detectionResult;
    setDetectionResult(null);
    try {
      if (!hoopRegion) return;
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web && project) {
        setAnalysis(await web.startDetection(project));
        return;
      }
      const result = await window.basketCut?.runLocalDetection(video, hoopRegion, project?.id, performanceMode);
      if (!result) return;
      setDetectionResult(result);
      // 稳定候选 ID 必须在 renderer 的最终项目写回中一并生成；否则主进程虽然已保存正确 ID，
      // 这里随后用无 videoIdentity 的候选覆盖项目，会导致重开后 candidateStableId 静默消失。
      const automaticClips = await window.basketCut?.normalizeAutomaticClips(
        result.goalCandidates ?? [], video.duration, "automatic", candidateReviews, video.fingerprintV2 || video.fingerprint,
      ) ?? [];
      const nextClips = sortClips([...clips.filter((clip) => clip.source !== "automatic"), ...automaticClips]);
      const nextActiveClipId = null;
      setClips(nextClips);
      setActiveClipId(nextActiveClipId);
      setResultsStale(false);
      setActivePanel("results");
      void persistProject({ detectionResult: result, clips: nextClips, activeClipId: nextActiveClipId, setup: { activePanel: "results", ballValidation, resultsStale: false } });
      const firstBallFrame = result.frames.find((frame) => frame.detections.some((item) => item.classKey === "sports_ball"));
      const previewTime = result.goalCandidates?.[0]?.eventTime ?? firstBallFrame?.time ?? result.frames.find((frame) => frame.detections.length > 0)?.time ?? result.frames[0]?.time;
      if (previewTime !== undefined) seekVideo(previewTime, false, true);
      const denseSummary = result.dense?.summary;
      setToast(result.summary.ballDetections > 0
        ? (result.goalCandidates?.length ?? 0) > 0 ? `已生成 ${result.goalCandidates?.length} 个待确认进球片段` : denseSummary ? `密集分析 ${denseSummary.sampledFrames} 帧，本轮没有满足穿筐顺序的轨迹` : `检测到 ${result.summary.trackCount} 条篮球候选轨迹`
        : `已完成 ${result.summary.sampledFrames} 帧真实检测，本轮未发现篮球候选`);
    } catch (error) {
      if (detectionCancelledRef.current) {
        detectionCancelledRef.current = false;
        return;
      }
      setActivePanel("source-preview");
      setToast(`本地检测失败：${(error as Error).message}`);
    }
  }

  async function resumeLocalDetection() {
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web && project) {
        setAnalysis(await web.resumeTask(project, analysis));
        return;
      }
      const next = await window.basketCut?.resumeAnalysis();
      if (next) setAnalysis(next);
    } catch (error) {
      setToast(`继续检测失败：${(error as Error).message}`);
    }
  }

  async function cancelDetection() {
    setCancelDetectOpen(false);
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try { setAnalysis(await web.cancelTask(project, analysis)); }
      catch (error) { setToast(`取消${analysis.taskType === "preview" ? "预览准备" : analysis.taskType === "export" ? "导出" : analysis.taskType === "ball-tracking" ? "校验" : analysis.taskType === "hoop-location" ? "定位" : "识别"}失败：${(error as Error).message}`); }
      return;
    }
    detectionCancelledRef.current = true;
    const hadPrevious = Boolean(detectionBeforeRef.current);
    try {
      const next = await window.basketCut?.cancelAnalysis();
      if (next) setAnalysis(next);
      if (hadPrevious) {
        setDetectionResult(detectionBeforeRef.current);
        detectionBeforeRef.current = null;
        setActivePanel("results");
      } else {
        setActivePanel("source-preview");
      }
      setToast(hadPrevious ? "已取消识别，之前识别出的候选片段已保留" : "已取消识别");
    } catch (error) {
      // The in-flight detection may also reject; if so the startLocalDetection
      // catch already restored the previous result via detectionCancelledRef,
      // but make sure the UI is never left pointing at an empty results panel.
      if (hadPrevious) {
        setDetectionResult(detectionBeforeRef.current);
        setActivePanel("results");
      } else {
        setActivePanel("source-preview");
      }
      detectionBeforeRef.current = null;
      setToast(`取消识别失败：${(error as Error).message}`);
    }
  }

  function regionPoint(event: ReactPointerEvent<HTMLDivElement>) {
    const bounds = regionSurfaceRef.current?.getBoundingClientRect();
    if (!bounds) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
    };
  }

  function startRegionDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!regionEditing || !regionSurfaceRef.current) return;
    event.preventDefault();
    const point = regionPoint(event);
    regionSurfaceRef.current.setPointerCapture(event.pointerId);
    regionDragRef.current = { pointerId: event.pointerId, startX: point.x, startY: point.y };
    setHoopRegion({ x: point.x, y: point.y, width: 0, height: 0 });
  }

  function moveRegionDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = regionDragRef.current;
    if (!drag || !regionEditing) return;
    const point = regionPoint(event);
    setHoopRegion({
      x: Math.min(drag.startX, point.x),
      y: Math.min(drag.startY, point.y),
      width: Math.abs(point.x - drag.startX),
      height: Math.abs(point.y - drag.startY),
    });
  }

  function finishRegionDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (regionSurfaceRef.current?.hasPointerCapture(event.pointerId)) regionSurfaceRef.current.releasePointerCapture(event.pointerId);
    regionDragRef.current = null;
  }

  function drawBallMagnifier(point: { x: number; y: number }) {
    const canvas = magnifierCanvasRef.current;
    const player = videoRef.current;
    if (!canvas || !player || !player.videoWidth || !player.videoHeight) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const sourceSize = Math.max(36, Math.round(Math.min(player.videoWidth, player.videoHeight) * 0.075));
    const sourceX = Math.max(0, Math.min(player.videoWidth - sourceSize, point.x * player.videoWidth - sourceSize / 2));
    const sourceY = Math.max(0, Math.min(player.videoHeight - sourceSize, point.y * player.videoHeight - sourceSize / 2));
    context.imageSmoothingEnabled = false;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(player, sourceX, sourceY, sourceSize, sourceSize, 0, 0, canvas.width, canvas.height);
    // 中心准星（弱化版）：单细圈 + 四段短刻度，线减细半透明（白/暗背景下都清晰），中心即取点位置
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    context.lineCap = "round";
    // 深色细衬底（保证亮背景下可见）
    context.strokeStyle = "rgba(10, 12, 16, 0.45)";
    context.lineWidth = 2.2;
    context.beginPath();
    context.arc(cx, cy, 9, 0, Math.PI * 2);
    context.stroke();
    context.beginPath();
    context.moveTo(cx, cy - 12); context.lineTo(cx, cy - 17);
    context.moveTo(cx, cy + 12); context.lineTo(cx, cy + 17);
    context.moveTo(cx - 12, cy); context.lineTo(cx - 17, cy);
    context.moveTo(cx + 12, cy); context.lineTo(cx + 17, cy);
    context.stroke();
    // 浅橘半透明主层
    context.strokeStyle = "rgba(255, 155, 54, 0.8)";
    context.lineWidth = 1.1;
    context.beginPath();
    context.arc(cx, cy, 9, 0, Math.PI * 2);
    context.stroke();
    context.beginPath();
    context.moveTo(cx, cy - 12); context.lineTo(cx, cy - 17);
    context.moveTo(cx, cy + 12); context.lineTo(cx, cy + 17);
    context.moveTo(cx - 12, cy); context.lineTo(cx - 17, cy);
    context.moveTo(cx + 12, cy); context.lineTo(cx + 17, cy);
    context.stroke();
    context.beginPath();
    context.arc(cx, cy, 1.4, 0, Math.PI * 2);
    context.fillStyle = "rgba(255, 155, 54, 0.85)";
    context.fill();
  }

  function startBallMarkDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!ballMarkEditing || !regionSurfaceRef.current) return;
    event.preventDefault();
    const point = regionPoint(event);
    regionSurfaceRef.current.setPointerCapture(event.pointerId);
    ballMarkDragRef.current = { pointerId: event.pointerId, startX: point.x, startY: point.y, currentX: point.x, currentY: point.y };
    setBallCursor(point);
    drawBallMagnifier(point);
    setBallMark({ time: playheadSeconds, x: point.x, y: point.y, width: 0, height: 0 });
  }

  function moveBallMarkDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!ballMarkEditing) return;
    const point = regionPoint(event);
    setBallCursor(point);
    drawBallMagnifier(point);
    const drag = ballMarkDragRef.current;
    if (!drag) return;
    drag.currentX = point.x;
    drag.currentY = point.y;
    setBallMark({ time: playheadSeconds, x: Math.min(drag.startX, point.x), y: Math.min(drag.startY, point.y), width: Math.abs(point.x - drag.startX), height: Math.abs(point.y - drag.startY) });
  }

  function finishBallMarkDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = ballMarkDragRef.current;
    if (regionSurfaceRef.current?.hasPointerCapture(event.pointerId)) regionSurfaceRef.current.releasePointerCapture(event.pointerId);
    ballMarkDragRef.current = null;
    if (!drag || !video) return;
    const width = Math.abs(drag.currentX - drag.startX);
    const height = Math.abs(drag.currentY - drag.startY);
    if (width < 0.008 || height < 0.008) {
      const defaultWidth = Math.max(0.012, 32 / Math.max(1, video.width));
      const defaultHeight = Math.max(0.018, 32 / Math.max(1, video.height));
      setBallMark({
        time: playheadSeconds,
        x: Math.max(0, Math.min(1 - defaultWidth, drag.currentX - defaultWidth / 2)),
        y: Math.max(0, Math.min(1 - defaultHeight, drag.currentY - defaultHeight / 2)),
        width: defaultWidth,
        height: defaultHeight,
      });
    }
  }

  function startOverlayDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (ballMarkEditing) startBallMarkDrag(event);
    else startRegionDrag(event);
  }

  function moveOverlayDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (ballMarkEditing) moveBallMarkDrag(event);
    else moveRegionDrag(event);
  }

  function finishOverlayDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (ballMarkEditing) finishBallMarkDrag(event);
    else finishRegionDrag(event);
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current += 1;
    if (event.dataTransfer.types.includes("Files")) setDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }

  async function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    const file = event.dataTransfer.files[0];
    if (!file) return;
    if (!/\.(mp4|mov|m4v|avi|mkv|webm)$/i.test(file.name)) {
      setToast("暂不支持该文件格式，请拖入 MP4、MOV、M4V、AVI、MKV 或 WebM 视频");
      return;
    }
    try {
      const selected = await appRuntimeClient(getLocalRuntimeState())?.resolveDroppedVideo(file);
      if (selected && (video || project?.sourceVideo)) {
        setPendingReimportVideo(selected);
        setReimportConfirmOpen(true);
      } else if (selected) await createProjectForVideo(selected);
      else setToast("无法读取该视频，请确认文件仍在本地且有访问权限");
    } catch (error) {
      setToast(`无法读取视频：${(error as Error).message}`);
    }
  }

  function explainAnalysisStatus() {
    setToast(video ? "真实识别引擎尚未接入，当前不会生成模拟结果" : "请先导入篮球比赛视频");
  }

  async function toggleClip(id: Clip["id"]) {
    const target = clips.find((clip) => clip.id === id);
    if (!target) return;
    const selected = target.isDeleted || target.reviewStatus === "false_positive" ? false : !target.selected;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try { applyProjectResult(await web.updateSelections(project, [{ clipId: id, selected }]), true, true); }
      catch (error) { setToast(`保存片段选择失败：${(error as Error).message}`); }
      return;
    }
    setClips((items) => items.map((clip) => (clip.id === id ? { ...clip, selected } : clip)));
  }

  // 0102：编辑页时间轴视口按片段「当前」范围重算。
  // 源视频时间轴 trim 改完长度后必须同步调用，否则编辑页仍停留在旧长度算出来的
  // 缩放与起点 —— 表现为源视频轴与编辑页「视频长度不一致、不联动」。
  function applyClipViewport(clip: Clip) {
    setTimelineVisibleSeconds(Math.max(2, Math.min(6, clip.duration)));
    setTimelineViewportStart(clip.start);
    setTimelineDraft(null);
  }

  function focusClip(clip: Clip) {
    setActivePanel("results");
    setActiveClipId(clip.id);
    applyClipViewport(clip);
    setManualAdd(null);
    setManualAddPointerTime(null);
    seekVideo(clip.eventTime ?? clip.start);
    const card = clipRefs.current.get(clip.id);
    if (card) card.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function reviewFields(reviews: CandidateReview[], source: "automatic" | "manual-ball", eventTime: number) {
    const review = reviews.find((item) => item.source === source && Math.abs(item.eventTime - eventTime) < 0.15);
    return review ? { reviewStatus: review.status, reviewReason: review.reason } : {};
  }

  /**
   * 候选稳定标识（D-1）：与数组下标解耦，重新识别后只要视频身份、来源、事件时间与轨道不变即可复现。
   * 后端已为检测候选生成并落盘，手动添加片段只能现场拼；两条命名空间不交叉。
   */
  function resolveStableId(clip: Clip) {
    if (clip.candidateStableId) return clip.candidateStableId;
    // 手动添加片段用创建时生成的独立反馈身份：它不依赖 start/duration，调整范围后仍对应同一反馈快照。
    if (clip.feedbackIdentity) return clip.feedbackIdentity;
    const trackId = clip.eventTime !== undefined
      ? detectionResult?.goalCandidates?.find((candidate) => Math.abs(candidate.eventTime - (clip.eventTime ?? 0)) < 0.15)?.trackId
      : undefined;
    const source = clip.source === "manual-ball" ? "manual-ball" : clip.source === "manual" ? "manual" : "automatic";
    // 手动添加片段没有检测事件时间，退回片段起点，否则漏检反馈永远拼不出标识、落不了地。
    const anchorTime = clip.eventTime ?? clip.start;
    // 用 || 而非 ??，与后端 `fingerprintV2 || fingerprint` 的回退口径保持一致，避免空串时两边算出不同 ID。
    const videoIdentity = video?.fingerprintV2 || video?.fingerprint || "unknown";
    // 与后端 formatTrack 同口径：非有限数一律落 "na"，否则两边会拼出不同的稳定 ID。
    return `${videoIdentity}.${source}.${Math.round(anchorTime * 1000)}.${trackId !== undefined && Number.isFinite(Number(trackId)) ? Math.round(trackId) : "na"}`;
  }

  /**
   * 当前片段在**指定批次**上已存在的反馈快照（用于显示「已提交 / 可撤销」）。
   *
   * M5 起同一候选在不同检测批次可以各有一份快照：用户看到的是那一次检测给出的证据，
   * 因此「本批次是否已提交」必须按批次判定，不能只看稳定标识 ——
   * 否则重新识别后会拿旧批次的快照把新批次的提交入口锁死。
   */
  function currentFeedbackFor(clip: Clip | null, runId?: string) {
    if (!clip) return undefined;
    const byPublicClipId = feedbackSnapshots.find((snapshot) => snapshot.clipId === clip.id);
    if (byPublicClipId) return byPublicClipId;
    const stableId = resolveStableId(clip);
    return feedbackSnapshots.find((snapshot) => snapshot.candidateStableId === stableId && snapshotBelongsToBatch(snapshot, runId));
  }

  async function saveClipReview(clip: Clip, status: CandidateReviewStatus, reason?: string) {
    if (!video || (clip.source !== "automatic" && clip.source !== "manual-ball") || clip.eventTime === undefined) return;
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web && project) {
        const result = await web.submitFeedback(project, clip.id, status, reason);
        applyProjectResult(result.project, true, true);
        setFalsePositiveClipId(null);
        setFeedbackVersion((version) => version + 1);
        setToast(status === "confirmed_goal" ? `${clip.name} 已确认为进球` : `${clip.name} 已记录为误报：${reviewReasonLabel(reason)}`);
        return;
      }
      const useCorrection = includeBallCorrection && ballMark && Math.abs(ballMark.time - clip.eventTime) <= 2;
      const review = await window.basketCut?.saveCandidateReview({
        videoPath: video.path, eventTime: clip.eventTime, source: clip.source, status, reason,
        // 关联反馈时必须用稳定标识，clip.id 含数组下标、重新识别即漂移。
        projectId: project?.id, candidateId: resolveStableId(clip),
        ballCorrection: useCorrection ? { time: ballMark.time, kind: "correct_ball", region: ballMark } : undefined,
      });
      if (!review) return;
      const nextReviews = [...candidateReviews.filter((item) => !(item.source === review.source && Math.abs(item.eventTime - review.eventTime) < 0.001)), review];
      const nextClips: Clip[] = clips.map((item) => item.id === clip.id ? {
        ...item,
        reviewStatus: review.status,
        reviewReason: review.reason,
        confidence: review.status === "confirmed_goal" ? "高可信进球" : "等待确认",
        selected: review.status === "confirmed_goal",
      } : item);
      setCandidateReviews(nextReviews);
      setClips(nextClips);
      if (debugModeEnabled) void submitDebugFeedback(clip, status, { reason });
      void persistProject({ candidateReviews: nextReviews, clips: nextClips });
      setFalsePositiveClipId(null);
      setIncludeBallCorrection(false);
      setToast(status === "confirmed_goal" ? `${clip.name} 已确认为进球` : `${clip.name} 已记录为误报：${reviewReasonLabel(reason)}`);
    } catch (error) {
      setToast(`保存复核结果失败：${(error as Error).message}`);
    }
  }

  async function submitDebugFeedback(clip: Clip, status: CandidateReviewStatus, options?: { reason?: string; missedGoal?: boolean }) {
    if (!video || !project?.id) return;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try {
        const result = await web.submitFeedback(project, clip.id, status, status === "false_positive" ? options?.reason : undefined);
        applyProjectResult(result.project, true, true);
        setToast(`反馈已生成本地快照：${clip.name}`);
        setFeedbackVersion((version) => version + 1);
      } catch (error) {
        setToast(`提交调试反馈失败：${(error as Error).message}`);
      }
      return;
    }
    const sourceResult = provenanceResultForClip(clip, detectionResult, ballTrackingResult);
    const trackId = clip.eventTime !== undefined
      ? sourceResult?.goalCandidates?.find((candidate) => Math.abs(candidate.eventTime - (clip.eventTime ?? 0)) < 0.15)?.trackId
      : undefined;
    const source = clip.source === "manual-ball" ? "manual-ball" : clip.source === "manual" ? "manual" : "automatic";
    // 匹配不到轨道就留空，绝不把全片逐帧当成该候选的证据——宁可缺证据，不可伪造证据。
    const algorithmTrack = trackId === undefined ? [] : (sourceResult?.frames ?? [])
      .filter((frame) => frame.detections.some((item) => item.classKey === "sports_ball" && item.trackId === trackId))
      .map((frame) => ({ time: frame.time, detections: frame.detections.map((item) => ({ classKey: item.classKey, confidence: item.confidence, x: item.x, y: item.y, width: item.width, height: item.height, ...(item.trackId !== undefined ? { trackId: item.trackId } : {}) })) }));
    try {
      await window.basketCut?.submitFeedback({
        projectId: project.id,
        candidateStableId: resolveStableId(clip),
        videoFingerprint: video.fingerprint,
        videoFingerprintV2: video.fingerprintV2,
        source,
        // 手动添加片段没有检测事件时间：绝不伪造 eventTime（漏检位置由下方 clipRange 表达，D-9）。
        // 只有自动/手动篮球候选才带事件时间。
        ...(source === "manual" ? {} : { eventTime: clip.eventTime ?? clip.start }),
        // M4 归属：批次身份与算法归属都取自当前检测结果里「检测执行时冻结」的值，
        // 绝不在提交反馈时回读当前模型文件冒充历史检测模型。
        runId: sourceResult?.runId,
        algorithm: sourceResult?.model?.algorithm ?? null,
        // 手动漏检需要区间供后端判定能否归因到该批次；自动候选不需要。
        ...(source === "manual" ? { clipRange: { start: clip.start, end: clip.start + clip.duration } } : {}),
        status,
        // 误报原因必须由结构化选择流程确认后透传，绝不写死兜底文案（阻塞项 4）。
        reason: status === "false_positive" ? (options?.reason ?? undefined) : undefined,
        missedGoal: Boolean(options?.missedGoal || clip.missedGoal),
        hoopRegion: hoopRegion ?? undefined,
        algorithmTrack,
      });
      setToast(`反馈已生成本地快照：${clip.name}`);
      setFeedbackVersion((version) => version + 1);
    } catch (error) {
      setToast(`提交调试反馈失败：${(error as Error).message}`);
    }
  }

  /** 撤销已提交的反馈快照：快照不可原地改写，改主意的唯一路径是先删再重新提交（D-6）。 */
  async function revokeDebugFeedback(clip: Clip) {
    if (!project?.id) return;
    // 只撤销「当前批次」的这一份快照：跨批次快照各自独立，撤销不得误删其它批次的历史反馈。
    const snapshot = currentFeedbackFor(clip, activeDebugRunId);
    if (!snapshot) return;
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web && project) {
        const result = await web.deleteFeedback(project, snapshot.id);
        if (!result.deleted) { setToast("撤销失败：未找到对应快照"); return; }
        applyProjectResult(result.project, true, true);
        setToast(`已撤销 ${clip.name} 的反馈快照`);
        setFeedbackVersion((version) => version + 1);
        return;
      }
      const removed = await window.basketCut?.deleteFeedback(project.id, snapshot.id);
      if (!removed) { setToast("撤销失败：未找到对应快照"); return; }
      setToast(`已撤销 ${clip.name} 的反馈快照`);
      setFeedbackVersion((version) => version + 1);
    } catch (error) {
      setToast(`撤销反馈失败：${(error as Error).message}`);
    }
  }

  async function markMissedGoal(clip: Clip) {
    if (!project?.id) return;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      await submitDebugFeedback(clip, "confirmed_goal", { missedGoal: true });
      return;
    }
    // 只标记漏检语义：绝不伪造「高可信进球」置信度，也不得擅自改变导出勾选状态（export selection 仍由用户控制）。
    const nextClips = clips.map((item) => item.id === clip.id ? { ...item, missedGoal: true } : item);
    setClips(nextClips);
    void persistProject({ clips: nextClips });
    if (debugModeEnabled) void submitDebugFeedback(clip, "confirmed_goal", { missedGoal: true });
  }

  async function saveRegressionItemReview(status: CandidateReviewStatus, reason?: string) {
    if (!regressionReviewQueue?.reportKey || !regressionReviewItem) return;
    try {
      const review = await window.basketCut?.saveRegressionReview({ reportKey: regressionReviewQueue.reportKey, itemId: regressionReviewItem.id, status, reason, ballCorrection: regressionCorrection ?? undefined });
      if (!review) return;
      setRegressionReviewQueue((queue) => {
        if (!queue) return queue;
        const items = queue.items.map((item) => item.id === review.itemId ? { ...item, reviewStatus: review.status, reviewReason: review.reason, ballCorrection: review.ballCorrection, reviewedAt: review.updatedAt } : item);
        return { ...queue, items, reviewed: items.filter((item) => item.reviewStatus).length };
      });
      const nextUnreviewed = regressionReviewQueue.items.findIndex((item, index) => index > regressionReviewIndex && !item.reviewStatus);
      if (nextUnreviewed >= 0) setRegressionReviewIndex(nextUnreviewed);
      else if (regressionReviewIndex < regressionReviewQueue.items.length - 1) setRegressionReviewIndex((index) => index + 1);
      setRegressionCorrection(null);
      setRegressionCorrectionMode(false);
      setToast(status === "confirmed_goal" ? "已记录为标注遗漏或真实进球" : `已归类：${reviewReasonLabel(reason)}`);
    } catch (error) {
      setToast(`保存批量复核失败：${(error as Error).message}`);
    }
  }

  function markRegressionBall(event: ReactMouseEvent<HTMLVideoElement>) {
    if (!regressionCorrectionMode || !regressionReviewItem) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const centerX = Math.max(0.015, Math.min(0.985, (event.clientX - rect.left) / rect.width));
    const centerY = Math.max(0.02, Math.min(0.98, (event.clientY - rect.top) / rect.height));
    setRegressionCorrection({ time: regressionReviewItem.eventTime, kind: "correct_ball", region: { x: centerX - 0.015, y: centerY - 0.02, width: 0.03, height: 0.04 } });
    setRegressionCorrectionMode(false);
  }

  async function removeActiveClip() {
    if (!activeClip) return;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try { applyProjectResult(await web.changeClipState(project, activeClip.id, "delete"), true, true); setToast(`${activeClip.name} 已删除，可在该条目中取消删除`); }
      catch (error) { setToast(`删除片段失败：${(error as Error).message}`); }
      return;
    }
    pushClipHistory();
    setClips((items) => items.map((clip) => clip.id === activeClip.id ? { ...clip, isDeleted: true, selected: false } : clip));
    setToast(`${activeClip.name} 已删除，可在该条目中取消删除`);
  }

  async function removeClipById(id: Clip["id"]) {
    const target = clips.find((clip) => clip.id === id);
    if (!target) return;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try { applyProjectResult(await web.changeClipState(project, id, "delete"), true, true); setToast(`${target.name} 已删除，可在该条目中取消删除`); }
      catch (error) { setToast(`删除片段失败：${(error as Error).message}`); }
      return;
    }
    pushClipHistory();
    setClips((items) => items.map((clip) => clip.id === id ? { ...clip, isDeleted: true, selected: false } : clip));
    setToast(`${target.name} 已删除，可在该条目中取消删除`);
  }

  async function restoreDeletedClip(clipId: Clip["id"]) {
    const clip = clips.find((item) => item.id === clipId);
    if (!clip?.isDeleted) return;
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try { applyProjectResult(await web.changeClipState(project, clipId, "restore"), true, true); setToast(`${clip.name} 已恢复`); }
      catch (error) { setToast(`恢复片段失败：${(error as Error).message}`); }
      return;
    }
    pushClipHistory();
    setClips((items) => items.map((item) => item.id === clipId ? { ...item, isDeleted: false } : item));
    setToast(`${clip.name} 已恢复`);
  }

  async function updateVisibleSelection(mode: "all" | "invert") {
    const ids = new Set(visibleClips.map((clip) => clip.id));
    const next = clips.map((clip) => ids.has(clip.id)
      ? { ...clip, selected: clip.isDeleted || clip.reviewStatus === "false_positive" ? false : mode === "all" ? true : !clip.selected }
      : clip);
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try {
        const selections = next.filter((clip) => ids.has(clip.id)).map((clip) => ({ clipId: clip.id, selected: clip.selected }));
        applyProjectResult(await web.updateSelections(project, selections), true, true);
      } catch (error) { setToast(`保存片段选择失败：${(error as Error).message}`); }
      return;
    }
    setClips(next);
  }

  async function previewClipRangeChange(before: Clip[], clip: Clip, start: number, duration: number, context: "source" | "clip", action: "resize" | "restore-ai" = "resize") {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      const intent: WebClipRangeIntent = { clipId: clip.id, context, action, ...(action === "resize" ? { start, duration } : {}) };
      const preview = await web.previewClipRange(project, intent);
      const changes = new Map(preview.changes.map((change) => [change.after.id, change.after]));
      const next = before.map((item) => changes.has(item.id) ? { ...item, ...changes.get(item.id) } : item);
      return { status: preview.status, message: "", clips: next, affected: next.filter((item) => item.id !== clip.id && changes.has(item.id)), web: { confirmationToken: preview.confirmationToken, intent } };
    }
    return window.basketCut?.planClipRangeChange(before, clip.id, { start, duration }, video?.duration ?? 0, { allowNeighborShift: context === "clip" });
  }

  async function commitPlannedClipChange(pending: PendingClipChange) {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project && pending.web) {
      const result = await web.commitClipRange(project, pending.web.intent, pending.web.confirmationToken);
      applyProjectResult(result, true, true);
      const restoredClip = result.project?.clips.find((clip) => clip.id === pending.fitClipId);
      if (restoredClip) applyClipViewport(restoredClip);
      return;
    }
    commitClipRanges(pending.before, pending.after, pending.fitClipId);
  }

  async function cancelPendingClipChange() {
    if (!pendingClipChange) return;
    try {
      const web = appRuntimeClient(getLocalRuntimeState())?.web;
      if (web && project && pendingClipChange.web) await web.cancelClipRange(project, pendingClipChange.web.confirmationToken);
      setClips(pendingClipChange.before);
      if (pendingClipChange.cancelSeekTo !== undefined) seekVideo(pendingClipChange.cancelSeekTo, true);
      setPendingClipChange(null);
      setToast("已取消本次片段调整");
    } catch (error) { setToast(`取消片段调整失败：${(error as Error).message}`); }
  }

  async function confirmPendingClipChange() {
    if (!pendingClipChange) return;
    const pending = pendingClipChange;
    try {
      await commitPlannedClipChange(pending);
      if (pending.seekTo !== undefined) seekVideo(pending.seekTo, true);
      setToast(pending.label);
      setPendingClipChange(null);
    } catch (error) { setToast(`确认片段调整失败：${(error as Error).message}`); }
  }

  async function requestClipRangeChange(clip: Clip, start: number, duration: number, label: string, fitTimeline = false, action: "resize" | "restore-ai" = "resize") {
    if (!video) return;
    try {
      const before = clips.map((item) => ({ ...item }));
      const plan = await previewClipRangeChange(before, clip, start, duration, "clip", action);
      if (!plan) return;
      if (plan.status === "blocked") { setToast(plan.message); return; }
      if (plan.status === "needs-confirmation") {
        setPendingClipChange({ before, after: withDisplayTime(plan.clips), affected: withDisplayTime(plan.affected), label, seekTo: start, fitClipId: fitTimeline ? clip.id : undefined, web: "web" in plan ? plan.web : undefined });
        return;
      }
      await commitPlannedClipChange({ before, after: withDisplayTime(plan.clips), affected: withDisplayTime(plan.affected), label, fitClipId: fitTimeline ? clip.id : undefined, web: "web" in plan ? plan.web : undefined });
      seekVideo(start, true);
      setToast(label);
    } catch (error) {
      setToast(`片段调整失败：${(error as Error).message}`);
    }
  }

  function restoreAiRange() {
    if (!activeClip || activeClip.aiStart === undefined || activeClip.aiDuration === undefined) return;
    void requestClipRangeChange(activeClip, activeClip.aiStart, activeClip.aiDuration, `${activeClip.name} 已恢复 AI 推荐范围`, true, "restore-ai");
  }

  function restoreAiSide(side: "left" | "right") {
    if (!activeClip || activeClip.aiStart === undefined || activeClip.aiDuration === undefined) return;
    const aiEnd = activeClip.aiStart + activeClip.aiDuration;
    const currentEnd = activeClip.start + activeClip.duration;
    const nextStart = side === "left" ? activeClip.aiStart : activeClip.start;
    const nextEnd = side === "right" ? aiEnd : currentEnd;
    if (nextEnd - nextStart < 0.2) return;
    void requestClipRangeChange(activeClip, nextStart, nextEnd - nextStart, `已恢复${side === "left" ? "开头" : "结尾"} AI 推荐范围`);
  }

  // 0102：撤销 / 回退。每次改动片段前先把当前快照压入 past，并清空 future
  // （一旦产生新操作，原来的「重做」链就断了，跟主流编辑器的行为一致）。
  function pushClipHistory() {
    setClipHistoryPast((stack) => [...stack, clips.map((item) => ({ ...item }))].slice(-CLIP_HISTORY_LIMIT));
    setClipHistoryFuture([]);
  }

  function undoClipChange() {
    if (!clipHistoryPast.length) return;
    const previous = clipHistoryPast[clipHistoryPast.length - 1];
    setClipHistoryPast((stack) => stack.slice(0, -1));
    setClipHistoryFuture((stack) => [...stack, clips.map((item) => ({ ...item }))]);
    setClips(previous);
    setToast("已撤销上一步调整");
  }

  function redoClipChange() {
    if (!clipHistoryFuture.length) return;
    const next = clipHistoryFuture[clipHistoryFuture.length - 1];
    setClipHistoryFuture((stack) => stack.slice(0, -1));
    setClipHistoryPast((stack) => [...stack, clips.map((item) => ({ ...item }))]);
    setClips(next);
    setToast("已恢复下一步调整");
  }

  function commitClipRanges(before: Clip[], after: Clip[], fitClipId?: Clip["id"]) {
    pushClipHistory();
    setClips(after);
    const restoredClip = after.find((clip) => clip.id === fitClipId);
    if (restoredClip) {
      const viewport = fittedClipViewport(restoredClip);
      setTimelineVisibleSeconds(viewport.visibleSeconds);
      setTimelineViewportStart(viewport.start);
    }
  }

  function startManualAdd() {
    if (!video) return;
    videoRef.current?.pause();
    setPreviewPlaying(false);
    clearHoverPreview();
    setActiveClipId(null);
    setManualAdd(beginManualAdd());
    setManualAddPointerTime(null);
  }

  function cancelManualAdd() {
    manualAddDragRef.current = null;
    setManualAdd(null);
    setManualAddPointerTime(null);
  }

  async function confirmManualAdd() {
    if (!video || !manualAdd) return;
    const range = manualAddRange(manualAdd);
    if (!range) { setToast("手动片段范围无效"); return; }
    if (manualDraftOverlap) { setToast("范围内存在其他片段，请调整范围"); return; }
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      try {
        const name = `手动片段 ${clips.length + 1}`;
        applyProjectResult(await web.addManualClip(project, { start: range.start, duration: range.duration, name }), true, true);
        setActiveClipId(null);
        setToast(`已添加 ${formatTime(range.start)} 开始的手动片段`);
        cancelManualAdd();
      } catch (error) { setToast(`添加手动片段失败：${(error as Error).message}`); }
      return;
    }
    const clip: Clip = {
      id: Date.now(),
      name: `手动片段 ${clips.length + 1}`,
      start: range.start,
      time: formatTime(range.start),
      duration: range.duration,
      selected: true,
      source: "manual",
      // 调试模式漏检闭环（D-9）：创建时即生成稳定反馈身份，不随 start/duration 调整变化，
      // 据此生成唯一反馈快照 id，避免调整范围后重复提交或丢失关联。
      feedbackIdentity: randomUUID(),
    };
    pushClipHistory();
    setClips((items) => sortClips([...items, clip]));
    setActiveClipId(null);
    setToast(`已添加 ${formatTime(range.start)} 开始的手动片段`);
    cancelManualAdd();
  }

  function isTimeInsideExistingClip(time: number): boolean {
    if (!video) return false;
    return clips.some((clip) => !clip.isDeleted && time >= clip.start && time < clip.start + clip.duration);
  }

  function handleManualAddClick(event: ReactPointerEvent<HTMLDivElement>) {
    if (!video || !manualAdd) return;
    const time = timeAtClientX(event.clientX);
    if (isTimeInsideExistingClip(time)) { setToast("此处已有片段，请移到空白区域"); return; }
    if (manualAdd.phase === "waiting-end" && manualAdd.start !== null) {
      const resolved = resolveManualEnd(manualAdd.start, time, clips, video.duration);
      if (!resolved.valid) { setToast(resolved.reason ?? "无法在此处设置终点"); return; }
      setManualAdd({ phase: "confirming", start: manualAdd.start, end: resolved.end });
      setManualAddPointerTime(time);
      return;
    }
    const start = snapManualStart(time, clips, video.duration);
    if (start === null) { setToast("视频中没有可添加片段的空白区域"); return; }
    setManualAdd({ phase: "waiting-end", start, end: null });
    setManualAddPointerTime(time);
  }

  function handleManualAddHover(event: ReactPointerEvent<HTMLDivElement>) {
    if (!video) return;
    const time = timeAtClientX(event.clientX);
    setManualAddPointerTime(time);
    setHoverPreviewTime(time);
    previewVideoTemporarily(time);
  }

  function startManualEdgeDrag(event: ReactPointerEvent, edge: "start" | "end") {
    if (!video || !manualAdd || manualAdd.start === null || manualAdd.end === null || !timelineSurfaceRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    timelineSurfaceRef.current.setPointerCapture(event.pointerId);
    manualAddDragRef.current = { edge, pointerId: event.pointerId };
    const pointerId = event.pointerId;
    const finishAtWindow = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      window.removeEventListener("pointerup", finishAtWindow);
      window.removeEventListener("pointercancel", finishAtWindow);
      if (timelineSurfaceRef.current?.hasPointerCapture(pointerId)) timelineSurfaceRef.current.releasePointerCapture(pointerId);
      manualAddDragRef.current = null;
    };
    window.addEventListener("pointerup", finishAtWindow);
    window.addEventListener("pointercancel", finishAtWindow);
  }

  function handleManualEdgeMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = manualAddDragRef.current;
    if (!drag || !video || !manualAdd || !timelineSurfaceRef.current) return;
    const start = manualAdd.start;
    const end = manualAdd.end;
    if (start === null || end === null) return;
    const time = timeAtClientX(event.clientX);
    if (drag.edge === "start") {
      setManualAdd((state) => state ? { ...state, start: adjustManualStartEdge(start, end, time, clips, video.duration) } : state);
    } else {
      setManualAdd((state) => state ? { ...state, end: adjustManualEndEdge(start, end, time, clips, video.duration) } : state);
    }
    setManualAddPointerTime(time);
    setHoverPreviewTime(time);
    previewVideoTemporarily(time);
    const rect = timelineSurfaceRef.current.getBoundingClientRect();
    const edgeX = event.clientX - rect.left;
    if (drag.edge === "end" && edgeX > rect.width - 26) {
      setSourceTimelineScrollLeft(clampScrollLeft(sourceTimelineScrollLeft + 0.15, sourceTimelineVisibleSeconds, video.duration));
    } else     if (drag.edge === "start" && edgeX < 26) {
      setSourceTimelineScrollLeft(clampScrollLeft(sourceTimelineScrollLeft - 0.15, sourceTimelineVisibleSeconds, video.duration));
    }
  }

  function startSourceScrollDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!video) return;
    event.preventDefault();
    const track = event.currentTarget;
    const rect = track.getBoundingClientRect();
    const startClientX = event.clientX;
    const startScrollLeft = sourceTimelineScrollLeft;
    const maxScroll = Math.max(0, video.duration - sourceTimelineVisibleSeconds);
    const pointerId = event.pointerId;
    track.setPointerCapture(pointerId);
    const onMove = (nativeEvent: PointerEvent) => {
      const deltaRatio = (nativeEvent.clientX - startClientX) / Math.max(rect.width, 1);
      if (Math.abs(nativeEvent.clientX - startClientX) > 2) sourceScrollDraggedRef.current = true;
      setSourceTimelineScrollLeft(clampScrollLeft(startScrollLeft + deltaRatio * maxScroll, sourceTimelineVisibleSeconds, video.duration));
    };
    const onUp = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (track.hasPointerCapture(pointerId)) track.releasePointerCapture(pointerId);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function startSourceTrimDrag(event: ReactPointerEvent, side: "start" | "end", clipId: number | string) {
    if (!video || !timelineSurfaceRef.current || manualAdd) return;
    const clip = clips.find((item) => item.id === clipId);
    if (!clip) return;
    event.preventDefault();
    event.stopPropagation();
    timelineSurfaceRef.current.setPointerCapture(event.pointerId);
    setTimelineDragging(true);
    timelineDragRef.current = {
      kind: side === "start" ? "source-trim-start" : "source-trim-end",
      pointerId: event.pointerId,
      startX: event.clientX,
      clipId: clip.id,
      initialStart: clip.start,
      initialDuration: clip.duration,
      beforeClips: clips.map((item) => ({ ...item })),
      proposedStart: clip.start,
      proposedDuration: clip.duration,
    };
    setSourceTrimDraft({ clipId: clip.id, start: clip.start, duration: clip.duration });
    const pointerId = event.pointerId;
    const finishAtWindow = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      window.removeEventListener("pointerup", finishAtWindow);
      window.removeEventListener("pointercancel", finishAtWindow);
      void finishTimelineDragByPointer(pointerId);
    };
    window.addEventListener("pointerup", finishAtWindow);
    window.addEventListener("pointercancel", finishAtWindow);
  }

  function seekVideo(seconds: number, allowOutsideClip = false, absolute = false) {
    if (!video) return;
    // A queued hover frame must not overwrite a committed playhead seek.
    if (hoverSeekFrameRef.current !== null) cancelAnimationFrame(hoverSeekFrameRef.current);
    hoverSeekFrameRef.current = null;
    hoverSeekTargetRef.current = null;
    setHoverPreviewTime(null);
    // `absolute` ignores the active clip window and seeks against the whole
    // video. Required when locating an absolute marker time (e.g. the frame a
    // hoop/ball was originally marked on) while a clip is still selected.
    const lowerBound = absolute ? 0 : (previewClip ? allowOutsideClip ? 0 : previewPlaybackStart : 0);
    const upperBound = absolute ? video.duration : (previewClip ? allowOutsideClip ? video.duration : previewPlaybackEnd : video.duration);
    const next = Math.max(lowerBound, Math.min(upperBound, seconds));
    setPlayheadSeconds(next);
    if (videoRef.current) videoRef.current.currentTime = next;
  }

  function previewVideoTemporarily(seconds: number) {
    if (!video) return;
    const next = Math.max(previewRangeStart, Math.min(previewRangeEnd, seconds));
    hoverSeekTargetRef.current = next;
    if (hoverSeekFrameRef.current !== null) return;
    hoverSeekFrameRef.current = requestAnimationFrame(() => {
      hoverSeekFrameRef.current = null;
      const target = hoverSeekTargetRef.current;
      if (target === null || !videoRef.current) return;
      videoRef.current.currentTime = target;
    });
  }

  function clearHoverPreview() {
    setGoalMarkerHover(false);
    if (hoverPreviewTime === null && hoverSeekTargetRef.current === null) return;
    hoverSeekTargetRef.current = null;
    setHoverPreviewTime(null);
    if (videoRef.current) videoRef.current.currentTime = playheadSeconds;
  }

  function isGoalMarkerHoverTime(time: number) {
    if (!goalMarker) return false;
    if (goalMarker.mode === "interval" && goalMarker.interval) return time >= goalMarker.interval.start && time <= goalMarker.interval.end;
    if (goalMarker.mode === "point" && goalMarker.uncertain) return Math.abs(time - goalMarker.pointTime) <= 0.15;
    return false;
  }

  function stepFrame(direction: -1 | 1) {
    if (!video) return;
    seekVideo(playheadSeconds + direction / Math.max(1, video.fps || 25));
  }

  async function togglePreviewPlayback() {
    const player = videoRef.current;
    if (!player) return;
    clearHoverPreview();
    if (player.paused) {
      if (previewClip && (player.currentTime < previewPlaybackStart || player.currentTime >= previewPlaybackEnd - 0.01)) {
        player.currentTime = previewPlaybackStart;
        setPlayheadSeconds(previewPlaybackStart);
      }
      await player.play();
    } else {
      player.pause();
    }
  }

  // 「缩到最小」时的可见秒数上限：保证屏幕上最窄的片段块仍不少于 MIN_SOURCE_CLIP_PX 像素。
  // 片段块像素宽 = clip.duration / visibleSeconds * 容器宽度，故
  // visibleSeconds <= shortest * width / MIN_SOURCE_CLIP_PX，缩到这档即到底，不能再缩。
  function sourceMaxVisibleSeconds() {
    const width = Math.max(timelineSurfaceRef.current?.getBoundingClientRect().width ?? 800, 1);
    const active = clips.filter((clip) => !clip.isDeleted && clip.duration > 0);
    if (!active.length) return MAX_VISIBLE_SECONDS;
    const shortest = Math.min(...active.map((clip) => clip.duration));
    return clamp((shortest * width) / MIN_SOURCE_CLIP_PX, MIN_VISIBLE_SECONDS, MAX_VISIBLE_SECONDS);
  }

  // 片段增删或改长短后，若当前可见秒数已越过新的上限，自动收回，保证把手始终放得下。
  useEffect(() => {
    if (!video) return;
    const max = sourceMaxVisibleSeconds();
    setSourceTimelineVisibleSeconds((current) => (current > max ? max : current));
  }, [clips, video]);

  function timeAtClientX(clientX: number) {
    if (!video || !timelineSurfaceRef.current) return 0;
    const rect = timelineSurfaceRef.current.getBoundingClientRect();
    if (previewClip) {
      const relative = ((clientX - rect.left) / rect.width) * timelineViewportDuration;
      return clamp(effectiveTimelineViewportStart + relative, effectiveTimelineViewportStart, effectiveTimelineViewportEnd);
    }
    const relative = ((clientX - rect.left) / rect.width) * sourceTimelineVisibleSeconds;
    return clamp(sourceTimelineScrollLeft + relative, 0, video.duration);
  }

  function snapTimelineTime(time: number, side: "left" | "right", clip?: Clip, disableSnap = false, fine = false) {
    if (!video || disableSnap) return time;
    const threshold = fine ? 0.035 : 0.14;
    const anchors = [0, video.duration];
    if (clip?.eventTime !== undefined) anchors.push(clip.eventTime);
    const sorted = sortClips(clips);
    const index = clip ? sorted.findIndex((item) => item.id === clip.id) : -1;
    if (index > 0) anchors.push(sorted[index - 1].start + sorted[index - 1].duration);
    if (index >= 0 && index < sorted.length - 1) anchors.push(sorted[index + 1].start);
    const nearest = anchors.reduce((best, anchor) => Math.abs(anchor - time) < Math.abs(best - time) ? anchor : best, time);
    return Math.abs(nearest - time) <= threshold ? nearest : time;
  }

  function setCandidateTimelineVisibleSeconds(nextValue: number, anchorTime = playheadSeconds) {
    if (!previewClip) return;
    const maximum = Math.max(2, Math.min(6, previewRangeDuration));
    const visible = clamp(nextValue, 2, maximum);
    const effectiveDuration = Math.min(visible, previewRangeDuration);
    setTimelineVisibleSeconds(visible);
    setTimelineViewportStart(clamp(anchorTime - effectiveDuration / 2, previewRangeStart, Math.max(previewRangeStart, previewRangeEnd - effectiveDuration)));
  }

  function panCandidateTimeline(deltaPixels: number) {
    if (!previewClip || !timelineSurfaceRef.current || timelineViewportDuration >= previewRangeDuration) return;
    const width = Math.max(1, timelineSurfaceRef.current.getBoundingClientRect().width);
    const deltaSeconds = (deltaPixels / width) * timelineViewportDuration;
    setTimelineViewportStart((current) => clamp((current ?? previewRangeStart) + deltaSeconds, previewRangeStart, timelineViewportMaximumStart));
  }

  function startTimelineDrag(event: ReactPointerEvent, kind: TimelineDrag["kind"], clip?: Clip) {
    if (!video || !timelineSurfaceRef.current) return;
    if (manualAdd && !previewClip) return;
    event.preventDefault();
    event.stopPropagation();
    timelineSurfaceRef.current.setPointerCapture(event.pointerId);
    setTimelineDragging(true);
    const pointerTime = timeAtClientX(event.clientX);
    timelineDragRef.current = {
      kind, pointerId: event.pointerId, startX: event.clientX, clipId: clip?.id,
      initialStart: clip?.start, initialDuration: clip?.duration,
      returnPlayhead: playheadSeconds, lastTime: kind === "playhead" ? pointerTime : playheadSeconds,
      beforeClips: clips.map((item) => ({ ...item })), proposedStart: clip?.start, proposedDuration: clip?.duration,
    };
    if (clip) setActiveClipId(clip.id);
    clearHoverPreview();
    if (kind === "playhead") seekVideo(pointerTime, true);
    const pointerId = event.pointerId;
    const finishAtWindow = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      window.removeEventListener("pointerup", finishAtWindow);
      window.removeEventListener("pointercancel", finishAtWindow);
      void finishTimelineDragByPointer(pointerId);
    };
    window.addEventListener("pointerup", finishAtWindow);
    window.addEventListener("pointercancel", finishAtWindow);
  }

  function handleTimelineMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = timelineDragRef.current;
    if (!drag || !video || !timelineSurfaceRef.current) return;
    if (drag.kind === "playhead") {
      const pointerTime = timeAtClientX(event.clientX);
      drag.lastTime = pointerTime;
      seekVideo(pointerTime, true);
      return;
    }
    if (drag.kind === "source-trim-start" || drag.kind === "source-trim-end") {
      const rect = timelineSurfaceRef.current.getBoundingClientRect();
      const sensitivity = event.shiftKey ? 0.15 : 1;
      const delta = ((event.clientX - drag.startX) / Math.max(rect.width, 1)) * sourceTimelineVisibleSeconds * sensitivity;
      const clip = clips.find((item) => item.id === drag.clipId);
      // 拖动中 clip 被删/不在 filtered 列表时，清理 draft 防止 UI 卡在旧值
      if (!clip) { setSourceTrimDraft(null); return; }
      // 邻居边界必须与 buildSourceBlocks（渲染）和后端 occupyingRanges（落盘）同口径：
      // 误报片段不占时间轴，就不能挡住拖动（否则出现「看得见的空白拖不过去」的隐形墙）。
      const sorted = occupyingSourceClips(clips);
      const index = sorted.findIndex((c) => c.id === clip.id);
      const leftBound = index > 0 ? sorted[index - 1].start + sorted[index - 1].duration : 0;
      const rightBound = index >= 0 && index < sorted.length - 1 ? sorted[index + 1].start : video.duration;
      let start = clip.start;
      let duration = clip.duration;
      if (drag.kind === "source-trim-start") {
        // start 合法区间 [leftBound, clip.end - 0.2]。若 leftBound > maxStart（左邻太近），
        // 区间不合法时贴 maxStart（保证 duration 至少 0.2），不强行越过左邻造成重叠。
        const maxStart = clip.start + clip.duration - 0.2;
        start = leftBound > maxStart ? maxStart : clamp(clip.start + delta, leftBound, maxStart);
        duration = clip.start + clip.duration - start;
      } else {
        // end 合法区间 [clip.start + 0.2, rightBound]。若 rightBound < minEnd（右邻太近），
        // 区间不合法时贴 minEnd（保证 duration 至少 0.2）。
        const minEnd = clip.start + 0.2;
        const desiredEnd = clip.start + clip.duration + delta;
        const end = rightBound < minEnd ? minEnd : clamp(desiredEnd, minEnd, rightBound);
        duration = end - clip.start;
      }
      drag.proposedStart = start;
      drag.proposedDuration = duration;
      setSourceTrimDraft({ clipId: clip.id, start, duration });
      seekVideo(drag.kind === "source-trim-start" ? start : clip.start + duration, true, true);
      return;
    }
    const rect = timelineSurfaceRef.current.getBoundingClientRect();
    const sensitivity = event.shiftKey ? 0.15 : 1;
    const delta = ((event.clientX - drag.startX) / rect.width) * previewRangeDuration * sensitivity;
    const initialStart = drag.initialStart ?? previewPlaybackStart;
    const initialDuration = drag.initialDuration ?? previewPlaybackDuration;
    const clip = clips.find((item) => item.id === drag.clipId);
    // 拖动中 clip 被删/不在列表时，清理 draft 防止编辑页时间轴卡在旧值
    if (!clip) { setTimelineDraft(null); return; }
    const aiStart = clip.aiStart ?? initialStart;
    const aiEnd = aiStart + (clip.aiDuration ?? initialDuration);
    let tooltip: TrimTooltip | null = null;
    let start = initialStart;
    let duration = initialDuration;
    let visualStart = initialStart;
    let visualDuration = initialDuration;
    const resistance = (raw: number, bounded: number) => Math.sign(raw - bounded) * Math.min(0.18, Math.abs(raw - bounded) * 0.22);
    if (drag.kind === "move") {
      const rawStart = initialStart + delta;
      start = clamp(rawStart, aiStart, aiEnd - initialDuration);
      visualStart = start + resistance(rawStart, start);
      previewVideoTemporarily(timeAtClientX(event.clientX));
    }
    if (drag.kind === "trim-start") {
      const end = initialStart + initialDuration;
      const rawStart = snapTimelineTime(initialStart + delta, "left", clip, event.altKey, event.shiftKey);
      start = clamp(rawStart, aiStart, end - 0.2);
      duration = end - start;
      // Screen Studio-style left trim: keep the shell's left edge fixed while
      // the draft length and bounded rubber resistance are shown on the right.
      visualStart = initialStart;
      visualDuration = Math.max(0.2, duration - resistance(rawStart, start));
      tooltip = { side: "left", time: start, trimmed: Math.max(0, start - aiStart), duration, position: ((visualStart - effectiveTimelineViewportStart) / Math.max(timelineViewportDuration, 0.001)) * 100 };
      previewVideoTemporarily(start);
    }
    if (drag.kind === "trim-end") {
      const rawEnd = snapTimelineTime(initialStart + initialDuration + delta, "right", clip, event.altKey, event.shiftKey);
      const end = clamp(rawEnd, initialStart + 0.2, aiEnd);
      duration = end - initialStart;
      visualDuration = Math.max(0.2, end + resistance(rawEnd, end) - initialStart);
      tooltip = { side: "right", time: end, trimmed: Math.max(0, aiEnd - end), duration, position: ((end - effectiveTimelineViewportStart) / Math.max(timelineViewportDuration, 0.001)) * 100 };
      previewVideoTemporarily(end);
    }
    drag.proposedStart = Number(start.toFixed(3));
    drag.proposedDuration = Number(duration.toFixed(3));
    setTimelineDraft({ clipId: clip.id, start: drag.proposedStart, duration: drag.proposedDuration, visualStart: Number(visualStart.toFixed(3)), visualDuration: Number(visualDuration.toFixed(3)) });
    setTrimTooltip(tooltip);
    if (drag.kind === "trim-end" && timelineViewportDuration < previewRangeDuration) {
      const edge = event.clientX - rect.left;
      if (edge > rect.width - 26) panCandidateTimeline(18);
    }
  }

  function handleTimelineHover(event: ReactPointerEvent<HTMLDivElement>) {
    if (!video || previewPlaying || timelineDragRef.current || timelineDraft) return;
    const time = timeAtClientX(event.clientX);
    setHoverPreviewTime(time);
    setGoalMarkerHover(isGoalMarkerHoverTime(time));
    previewVideoTemporarily(time);
  }

  function handleTimelineLeave() {
    if (!timelineDragRef.current && !previewPlaying) clearHoverPreview();
  }

  function handleTimelineWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (!previewClip) {
      // 原视频时间轴：Command+滚轮 / 触控板捏合缩放（围绕鼠标时间），横向滚动平移。
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
        const anchor = timeAtClientX(event.clientX);
        const next = zoomViewport({ visibleSeconds: sourceTimelineVisibleSeconds, scrollLeft: sourceTimelineScrollLeft }, video?.duration ?? 0, factor, anchor);
        setSourceTimelineVisibleSeconds(clampVisibleSeconds(next.visibleSeconds, video?.duration ?? 0, undefined, sourceMaxVisibleSeconds()));
        setSourceTimelineScrollLeft(next.scrollLeft);
        return;
      }
      if (Math.abs(event.deltaX) > 0 || Math.abs(event.deltaY) > 0) {
        event.preventDefault();
        const width = Math.max(1, timelineSurfaceRef.current?.getBoundingClientRect().width ?? 1);
        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
        const deltaSeconds = (delta / width) * sourceTimelineVisibleSeconds;
        setSourceTimelineScrollLeft(clampScrollLeft(sourceTimelineScrollLeft + deltaSeconds, sourceTimelineVisibleSeconds, video?.duration ?? 0));
      }
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      setCandidateTimelineVisibleSeconds(timelineVisibleSeconds + (event.deltaY < 0 ? -0.25 : 0.25), timeAtClientX(event.clientX));
      return;
    }
    if (timelineViewportDuration < previewRangeDuration && (Math.abs(event.deltaX) > 0 || Math.abs(event.deltaY) > 0)) {
      event.preventDefault();
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      panCandidateTimeline(delta);
    }
  }

  async function finishTimelineDragByPointer(pointerId: number) {
    const drag = timelineDragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;
    if (timelineSurfaceRef.current?.hasPointerCapture(pointerId)) timelineSurfaceRef.current.releasePointerCapture(pointerId);
    timelineDragRef.current = null;
    setTimelineDragging(false);
    setTrimTooltip(null);
    if (!previewClip && drag.kind !== "source-trim-start" && drag.kind !== "source-trim-end") { setTimelineDraft(null); setSourceTrimDraft(null); return; }
    if (drag.kind === "source-trim-start" || drag.kind === "source-trim-end") {
      const before = drag.beforeClips ?? clips;
      const current = before.find((clip) => clip.id === drag.clipId);
      if (!current || !video) { setSourceTrimDraft(null); seekVideo(drag.returnPlayhead ?? playheadSeconds, true); return; }
      // 0102：源视频时间轴拖动禁止联动相邻片段 —— 越界由后端直接 blocked 并提示已贴齐，
      // 绝不改动其它片段的边界（此前误报片段夹在中间会被缩短成零长，表现为两段被合并）。
      let plan;
      try { plan = await previewClipRangeChange(before, current, drag.proposedStart ?? current.start, drag.proposedDuration ?? current.duration, "source"); }
      catch (error) { setSourceTrimDraft(null); seekVideo(drag.returnPlayhead ?? playheadSeconds, true); setToast(`片段调整失败：${(error as Error).message}`); return; }
      if (!plan || plan.status === "blocked") {
        setSourceTrimDraft(null);
        setToast(plan?.message ?? "片段调整失败");
        // 恢复到拖动开始时的 playhead，避免画面停在拖动结束位置与 toast 提示不匹配
        seekVideo(drag.returnPlayhead ?? playheadSeconds, true);
        return;
      }
      const finalClip = plan.clips.find((clip) => clip.id === current.id);
      if (!finalClip) { setSourceTrimDraft(null); seekVideo(drag.returnPlayhead ?? playheadSeconds, true); return; }
      if (plan.status === "needs-confirmation") {
        setSourceTrimDraft(null);
        // 未落盘前先回到拖动前的位置，取消时用户看到的仍是自己原来的画面
        seekVideo(drag.returnPlayhead ?? playheadSeconds, true);
        setPendingClipChange({ before, after: withDisplayTime(plan.clips), affected: withDisplayTime(plan.affected), label: "已按拖动位置调整片段", seekTo: finalClip.start + finalClip.duration / 2, cancelSeekTo: current.start + current.duration / 2, web: "web" in plan ? plan.web : undefined });
      } else {
        try { await commitPlannedClipChange({ before, after: withDisplayTime(plan.clips), affected: withDisplayTime(plan.affected), label: "已按拖动位置调整片段", web: "web" in plan ? plan.web : undefined }); }
        catch (error) { setSourceTrimDraft(null); seekVideo(drag.returnPlayhead ?? playheadSeconds, true); setToast(`片段调整失败：${(error as Error).message}`); return; }
        // 0102：若编辑页正停留在这个片段，按新长度重算视口，
        // 否则点进编辑页看到的仍是旧长度算出来的缩放与起点（与源视频轴长度不一致）。
        if (finalClip.id === activeClipId) applyClipViewport(finalClip);
        setSourceTrimDraft(null);
        seekVideo(finalClip.start + finalClip.duration / 2, true, true);
      }
      return;
    }
    if (drag.kind === "playhead") {
      setTimelineDraft(null);
      const releasedTime = drag.lastTime ?? playheadSeconds;
      const effectiveTime = Math.max(previewPlaybackStart, Math.min(previewPlaybackEnd, releasedTime));
      seekVideo(effectiveTime);
      return;
    }
    if (drag.kind === "trim-start" || drag.kind === "trim-end" || drag.kind === "move") {
      const before = drag.beforeClips ?? clips;
      const current = before.find((clip) => clip.id === drag.clipId);
      if (!current || !video) { setTimelineDraft(null); seekVideo(drag.returnPlayhead ?? playheadSeconds, true); return; }
      const originalPlayhead = drag.returnPlayhead ?? playheadSeconds;
      let plan;
      try { plan = await previewClipRangeChange(before, current, drag.proposedStart ?? current.start, drag.proposedDuration ?? current.duration, "clip"); }
      catch (error) { setTimelineDraft(null); seekVideo(originalPlayhead, true); setToast(`片段调整失败：${(error as Error).message}`); return; }
      if (!plan || plan.status === "blocked") {
        setTimelineDraft(null);
        seekVideo(originalPlayhead, true);
        setToast(plan?.message ?? "片段调整失败");
        return;
      }
      const finalClip = plan.clips.find((clip) => clip.id === current.id);
      if (!finalClip) { setTimelineDraft(null); seekVideo(originalPlayhead, true); return; }
      const finalPlayhead = resolveTrimPlayhead(originalPlayhead, finalClip);
      if (plan.status === "needs-confirmation") {
        setTimelineDraft(null);
        setPendingClipChange({ before, after: withDisplayTime(plan.clips), affected: withDisplayTime(plan.affected), label: "已按拖动位置调整片段", seekTo: finalPlayhead, cancelSeekTo: originalPlayhead, web: "web" in plan ? plan.web : undefined });
        seekVideo(originalPlayhead, true);
      } else {
        try { await commitPlannedClipChange({ before, after: withDisplayTime(plan.clips), affected: withDisplayTime(plan.affected), label: "已按拖动位置调整片段", web: "web" in plan ? plan.web : undefined }); }
        catch (error) { setTimelineDraft(null); seekVideo(originalPlayhead, true); setToast(`片段调整失败：${(error as Error).message}`); return; }
        setTimelineDraft(null);
        // Explicitly use finalClip: setClips does not update this render's bounds synchronously.
        seekVideo(finalPlayhead, true);
      }
    }
  }

  function finishTimelineDrag(event: ReactPointerEvent<HTMLDivElement>) {
    void finishTimelineDragByPointer(event.pointerId);
  }

  function adjustActiveClip(startDelta: number, endDelta: number) {
    if (!activeClip || !video) return;
    const aiStart = activeClip.aiStart ?? activeClip.start;
    const aiEnd = aiStart + (activeClip.aiDuration ?? activeClip.duration);
    const nextStart = Math.max(aiStart, Math.min(activeClip.start + startDelta, activeClip.start + activeClip.duration - 0.2));
    const currentEnd = activeClip.start + activeClip.duration;
    const nextEnd = Math.min(aiEnd, Math.max(nextStart + 0.2, currentEnd + endDelta));
    void requestClipRangeChange(activeClip, nextStart, Number((nextEnd - nextStart).toFixed(3)), "已调整片段范围");
  }

  async function chooseExport(): Promise<{ directory: string; project: ProjectState } | null> {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      const result = await web.selectOutputDirectory(project, { quality: exportQuality, mode: exportMode, includeAudio: exportIncludeAudio && Boolean(video?.audioCodec) });
      if (!result?.project?.export.directory) return null;
      applyProjectResult(result, true, true);
      setToast(`导出目录：${result.project.export.directory}`);
      return { directory: result.project.export.directory, project: result.project };
    }
    const directory = await window.basketCut?.selectExportDirectory();
    if (directory) {
      setExportDirectory(directory);
      setToast(`导出目录：${directory}`);
    }
    return directory && project ? { directory, project } : null;
  }

  function buildExportRequest(overrides: Partial<Pick<ExportRequest, "quality" | "mode" | "includeAudio">> = {}, directory = exportDirectory): ExportRequest | null {
    if (!video || !project || !directory || !selectedClips.length || resultsStale) return null;
    return {
      projectId: project.id,
      sourcePath: video.path,
      clips: selectedClips.map((clip) => ({ id: clip.id, name: clip.name, start: clip.start, duration: clip.duration })),
      outputDirectory: directory,
      quality: overrides.quality ?? exportQuality,
      mode: overrides.mode ?? exportMode,
      includeAudio: (overrides.includeAudio ?? exportIncludeAudio) && Boolean(video.audioCodec),
      conflictPolicy: exportConflictPolicy,
      baseName: project.name,
    };
  }

  async function prepareExport(overrides: Partial<Pick<ExportRequest, "quality" | "mode" | "includeAudio">> = {}, directory = exportDirectory, currentProject = project) {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && currentProject && directory) {
      setExportPreparing(true);
      setExportPreflight(null);
      try {
        const result = await web.prepareExport(currentProject, { quality: overrides.quality ?? exportQuality, mode: overrides.mode ?? exportMode, includeAudio: (overrides.includeAudio ?? exportIncludeAudio) && Boolean(video?.audioCodec) });
        applyProjectResult(result.project, true, true);
        setExportPreflight(result.preflight);
      } catch (error) { setToast(`导出检查失败：${(error as Error).message}`); }
      finally { setExportPreparing(false); }
      return;
    }
    const request = buildExportRequest(overrides, directory);
    if (!request) return;
    setExportPreparing(true);
    setExportPreflight(null);
    try {
      const preflight = await window.basketCut?.preflightExport(request);
      if (preflight) setExportPreflight(preflight);
    } catch (error) {
      setToast(`导出检查失败：${(error as Error).message}`);
    } finally {
      setExportPreparing(false);
    }
  }

  async function openExportDialog() {
    if (!selectedClips.length) {
      setToast("当前没有可导出的真实片段");
      return;
    }
    const selected = exportDirectory && project ? { directory: exportDirectory, project } : await chooseExport();
    if (!selected || !video) return;
    setExportConflictPolicy("rename");
    setExportDialogOpen(true);
    await prepareExport({}, selected.directory, selected.project);
  }

  async function exportVideo() {
    const web = appRuntimeClient(getLocalRuntimeState())?.web;
    if (web && project) {
      setExportDialogOpen(false);
      try {
        const result = await web.startExport(project, { quality: exportQuality, mode: exportMode, includeAudio: exportIncludeAudio && Boolean(video?.audioCodec) });
        applyProjectResult(result.project, true, true);
        setAnalysis(result.analysis);
      } catch (error) { setToast(`导出失败：${(error as Error).message}`); }
      return;
    }
    const request = buildExportRequest();
    if (!request) return;
    setExportDialogOpen(false);
    try {
      const result = await window.basketCut?.exportClips(request);
      if (result) setToast(result.mode === "combined" ? `导出完成：${result.outputPath}` : `已分别导出 ${result.outputPaths.length} 个进球视频`);
    } catch (error) {
      setToast(`导出失败：${(error as Error).message}`);
    }
  }

  return (
    <div className="app-shell" onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
      {toast && <div className="toast">{toast}</div>}
      {filenameTooltip && <div className="filename-tooltip-layer" role="tooltip" style={{ left: filenameTooltip.left, top: filenameTooltip.top }}>{filenameTooltip.text}</div>}
      {removeConfirmOpen && video && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setRemoveConfirmOpen(false); }}>
        <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="remove-video-title">
          <span className="confirm-icon">!</span>
          <h2 id="remove-video-title">从项目中移除视频？</h2>
          <p>将移除当前素材及其片段编辑状态，但不会删除电脑里的原视频文件。</p>
          <div className="confirm-file-name">{video.name}</div>
          <div className="confirm-actions"><button onClick={() => setRemoveConfirmOpen(false)}>取消</button><button className="danger" onClick={removeVideo}>确认移除</button></div>
        </section>
      </div>}
      {cancelDetectOpen && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setCancelDetectOpen(false); }}>
        <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="cancel-detect-title">
          <span className="confirm-icon">!</span>
          <h2 id="cancel-detect-title">确认取消{analysis.taskType === "preview" ? "预览准备" : analysis.taskType === "export" ? "导出" : analysis.taskType === "ball-tracking" ? "校验" : analysis.taskType === "hoop-location" ? "定位" : "识别"}？</h2>
          <p>{analysis.taskType === "preview" ? "将停止生成兼容预览，原视频和项目内容不会被修改。" : analysis.taskType === "export" ? "将停止当前导出，已完整保存的文件不会被删除。" : analysis.taskType === "ball-tracking" ? "将停止当前篮球局部校验，可以重新选择清晰画面标记。" : analysis.taskType === "hoop-location" ? "将停止当前篮筐自动定位，仍可使用手动框选。" : "中断当前识别任务后，之前识别出的候选片段会保留，可随时重新识别覆盖。"}</p>
          <div className="confirm-actions"><button onClick={() => setCancelDetectOpen(false)}>取消</button><button className="danger" onClick={cancelDetection}>确认取消</button></div>
        </section>
      </div>}
      {pendingClipChange && <div className="confirm-backdrop" role="presentation">
        <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="clip-range-change-title">
          <span className="confirm-icon">!</span>
          <h2 id="clip-range-change-title">此调整会影响相邻片段</h2>
          <p>将按你的拖动位置修改当前片段，并联动收缩以下片段以消除重叠。AI 推荐范围不会被改动。</p>
          <div className="replacement-differences">{pendingClipChange.affected.map((clip) => <div key={clip.id}><strong>{clip.name}</strong><span>{formatTime(clip.start)} - {formatTime(clip.start + clip.duration)}</span></div>)}</div>
          <div className="confirm-actions"><button onClick={() => void cancelPendingClipChange()}>取消</button><button className="primary" onClick={() => void confirmPendingClipChange()}>确认调整</button></div>
        </section>
      </div>}
      {falsePositiveClip && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setFalsePositiveClipId(null); }}>
        <section className="confirm-dialog review-dialog" role="dialog" aria-modal="true" aria-labelledby="false-positive-title">
          <span className="confirm-icon review">?</span>
          <h2 id="false-positive-title">这条候选为什么是误报？</h2>
          <p>{falsePositiveClip.name} · {formatTime(falsePositiveClip.eventTime ?? falsePositiveClip.start)}。选择原因后会取消导出勾选，并保存在本机。</p>
          <div className="optional-correction">
            <strong>篮球位置修正（可选）</strong>
            {ballMark && Math.abs(ballMark.time - (falsePositiveClip.eventTime ?? falsePositiveClip.start)) <= 2
              ? <label><input type="checkbox" checked={includeBallCorrection} onChange={(event) => setIncludeBallCorrection(event.target.checked)} />把 {formatTime(ballMark.time)} 的手动篮球框随反馈保存</label>
              : <button onClick={() => { seekVideo(falsePositiveClip.eventTime ?? falsePositiveClip.start); setFalsePositiveClipId(null); beginBallMarkEdit(); }}>先到候选画面标记正确篮球</button>}
            <small>普通复核不要求修正；保存后可作为后续离线模型优化证据。</small>
          </div>
          <div className="review-reasons">{falsePositiveReasons.map((reason) => <button key={reason.id} onClick={() => saveClipReview(falsePositiveClip, "false_positive", reason.id)}>{reason.label}</button>)}</div>
          <div className="confirm-actions"><button onClick={() => setFalsePositiveClipId(null)}>取消</button></div>
        </section>
      </div>}
      {regressionReviewOpen && regressionReviewQueue && regressionReviewItem && <div className="regression-review-backdrop" role="presentation">
        <section className="regression-review-dialog" role="dialog" aria-modal="true" aria-labelledby="regression-review-title">
          <header><div><span>{regressionReviewQueue.title ?? "真实回归误报复核"}</span><h2 id="regression-review-title">{regressionReviewItem.displayName ?? `${regressionReviewItem.videoId}.mp4`} · {formatTime(regressionReviewItem.eventTime)}</h2></div><button aria-label="关闭误报复核" onClick={() => setRegressionReviewOpen(false)}>×</button></header>
          <div className="regression-review-progress"><div><i style={{ width: `${(regressionReviewQueue.reviewed / Math.max(1, regressionReviewQueue.total)) * 100}%` }} /></div><span>已复核 {regressionReviewQueue.reviewed}/{regressionReviewQueue.total} · 实际进球 {regressionConfirmedCount} · 误报 {regressionFalsePositiveCount}</span></div>
          <div className="regression-review-body">
            <div className={`regression-evidence ${regressionCorrectionMode ? "marking-correction" : ""}`}><div className="regression-video-wrap">{regressionReviewItem.clipUrl ? <video key={regressionReviewItem.clipUrl} src={regressionReviewItem.clipUrl} controls={!regressionCorrectionMode} autoPlay muted loop onClick={markRegressionBall} /> : <div>证据片段尚未生成，请运行对应复核准备命令</div>}{regressionCorrection && <i className="regression-ball-correction" style={{ left: `${regressionCorrection.region.x * 100}%`, top: `${regressionCorrection.region.y * 100}%`, width: `${regressionCorrection.region.width * 100}%`, height: `${regressionCorrection.region.height * 100}%` }} />}{regressionCorrectionMode && <span className="regression-correction-tip">点击画面中的正确篮球</span>}</div><p>红框是本次判断使用的目标篮筐；青色点是算法关联的候选轨迹，黄色框是当前篮球运动候选，绿色框是算法判定的穿框时刻。它们都只是算法证据，不代表已经确认是真实篮球或进球。{regressionReviewItem.occludedAtRim && " 本条因篮球连续下落进入篮圈后在篮网区域消失而保留。"}{regressionReviewItem.visualScore !== undefined && ` 当前视觉影子分 ${Math.round((regressionReviewItem.visualScore ?? 0) * 100)}%，不会替代人工结论。`}</p></div>
            <div className="regression-classify"><strong>这条结果是什么？</strong><button className={`actual-goal ${regressionReviewItem.reviewStatus === "confirmed_goal" ? "selected" : ""}`} onClick={() => void saveRegressionItemReview("confirmed_goal")}>✓ 实际是进球 / 标注遗漏</button><button className={regressionCorrection ? "correction-ready" : ""} onClick={() => setRegressionCorrectionMode((value) => !value)}>{regressionCorrection ? "✓ 已修正篮球位置" : "修正篮球位置（可选）"}</button><span>如果确实是误报，请选择主要原因：</span><div>{falsePositiveReasons.map((reason) => <button className={regressionReviewItem.reviewStatus === "false_positive" && regressionReviewItem.reviewReason === reason.id ? "selected" : ""} key={reason.id} onClick={() => void saveRegressionItemReview("false_positive", reason.id)}>{reason.label}</button>)}</div></div>
          </div>
          <footer><button disabled={regressionReviewIndex === 0} onClick={() => { setRegressionCorrection(null); setRegressionCorrectionMode(false); setRegressionReviewIndex((index) => Math.max(0, index - 1)); }}>← 上一条</button><span>第 {regressionReviewIndex + 1} / {regressionReviewQueue.total} 条</span><button disabled={regressionReviewIndex >= regressionReviewQueue.total - 1} onClick={() => { setRegressionCorrection(null); setRegressionCorrectionMode(false); setRegressionReviewIndex((index) => Math.min(regressionReviewQueue.total - 1, index + 1)); }}>下一条 →</button></footer>
        </section>
      </div>}
      {replacementChoice && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setReplacementChoice(null); }}>
        <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="replacement-title">
          <span className="confirm-icon">!</span>
          <h2 id="replacement-title">替代视频与原视频不完全一致</h2>
          <p>继续后会保留篮筐区域并限制片段时间，但会清除旧检测结果和篮球跟踪框。</p>
          <div className="replacement-differences">{replacementChoice.comparison.differences.map((difference) => <div key={difference.field}><strong>{difference.field === "duration" ? "视频时长" : difference.field === "resolution" ? "分辨率" : "文件大小"}</strong><span>{difference.field === "size" ? `${formatSize(Number(difference.before))} → ${formatSize(Number(difference.after))}` : `${difference.before} → ${difference.after}`}</span></div>)}</div>
          <div className="confirm-actions"><button onClick={() => setReplacementChoice(null)}>取消</button><button className="danger" onClick={confirmMismatchedReplacement}>仍然使用这个视频</button></div>
        </section>
      </div>}
      {reimportConfirmOpen && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) { setReimportConfirmOpen(false); setPendingReimportVideo(null); } }}>
        <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="reimport-title">
          <span className="confirm-icon">!</span>
          <h2 id="reimport-title">重新导入视频？</h2>
          <p>旧的候选片段（含手动添加的片段）、复核记录和片段调整都会被清除。</p>
          {video && <div className="confirm-file-name">当前视频：{video.name}</div>}
          {pendingReimportVideo && <div className="confirm-file-name">新视频：{pendingReimportVideo.name}</div>}
          <div className="confirm-actions"><button onClick={() => { setReimportConfirmOpen(false); setPendingReimportVideo(null); }}>取消</button><button className="danger" onClick={() => void confirmReimport()}>确认并重新导入</button></div>
        </section>
      </div>}
      {exportDialogOpen && <div className="confirm-backdrop export-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target && !exportPreparing) setExportDialogOpen(false); }}>
        <section className="export-dialog" role="dialog" aria-modal="true" aria-labelledby="export-title">
          <header><div><span>导出前检查</span><h2 id="export-title">确认导出设置</h2></div><button disabled={exportPreparing} onClick={() => setExportDialogOpen(false)}>×</button></header>
          <div className="export-dialog-body">
            <div className="export-preview"><strong>低清预览</strong>{exportPreflight?.previewUrl ? <video key={exportPreflight.previewUrl} src={exportPreflight.previewUrl} controls muted preload="metadata" /> : <div className="export-preview-loading">{exportPreparing ? "正在生成预览…" : "暂时无法生成预览"}</div>}<p>预览仅取第一个片段前 3 秒并静音，不影响最终导出质量和声音。</p></div>
            <div className="export-options">
              <label><span>导出方式</span><select disabled={exportPreparing} value={exportMode} onChange={(event) => { const value = event.target.value as "combined" | "individual"; setExportMode(value); void prepareExport({ mode: value }); }}><option value="combined">合并为一个成片</option><option value="individual">每个进球分别导出</option></select></label>
              <label><span>清晰度</span><select disabled={exportPreparing} value={exportQuality} onChange={(event) => { const value = event.target.value; setExportQuality(value); void prepareExport({ quality: value }); }}><option value="original">原画</option><option value="1080p">1080p</option><option value="720p">720p</option><option value="540p">540p 小文件</option></select></label>
              <label className="export-audio-choice"><input type="checkbox" checked={exportIncludeAudio && Boolean(video?.audioCodec)} disabled={exportPreparing || !video?.audioCodec} onChange={(event) => { const value = event.target.checked; setExportIncludeAudio(value); void prepareExport({ includeAudio: value }); }} /><span>{video?.audioCodec ? "保留原视频声音" : "原视频没有音轨"}</span></label>
              <div className="export-summary-grid"><div><span>片段数量</span><strong>{exportPreflight?.clipCount ?? selectedClips.length} 个</strong></div><div><span>预计时长</span><strong>{formatTime(exportPreflight?.totalDuration ?? selectedDuration)}</strong></div><div><span>预计大小</span><strong>{exportPreflight ? `约 ${formatSize(exportPreflight.estimatedBytes)}` : "计算中"}</strong></div><div><span>文件数量</span><strong>{exportMode === "combined" ? 1 : selectedClips.length} 个</strong></div></div>
              <div className="export-destination"><span>导出目录</span><strong>{exportDirectory}</strong><button disabled={exportPreparing} onClick={async () => { const selected = await chooseExport(); if (selected) void prepareExport({}, selected.directory, selected.project); }}>更换</button></div>
              {exportPreflight && <div className="export-file-plan"><span>输出文件</span><strong>{exportPreflight.proposedPaths[0]?.split("/").pop()}</strong>{exportPreflight.proposedPaths.length > 1 && <small>以及另外 {exportPreflight.proposedPaths.length - 1} 个文件</small>}</div>}
              {(exportPreflight?.conflicts.length ?? 0) > 0 && <div className="export-conflict"><strong>发现 {exportPreflight?.conflicts.length} 个同名文件</strong><p>请选择保留两份，或在新文件完整生成后覆盖旧文件。</p><div><button className={exportConflictPolicy === "rename" ? "selected" : ""} onClick={() => setExportConflictPolicy("rename")}>自动重命名</button><button className={exportConflictPolicy === "overwrite" ? "selected danger" : ""} onClick={() => setExportConflictPolicy("overwrite")}>覆盖已有文件</button></div></div>}
            </div>
          </div>
          <footer><span>{exportPreparing ? "正在检查视频和输出文件…" : "导出完成后会在应用内提示"}</span><div><button onClick={() => setExportDialogOpen(false)}>取消</button><button className="primary" disabled={exportPreparing || !exportPreflight} onClick={exportVideo}>开始导出</button></div></footer>
        </section>
      </div>}
      {dragActive && <div className="drop-overlay"><div><span>↓</span><strong>松开以导入视频</strong><p>支持 MP4、MOV、M4V、AVI、MKV 和 WebM</p></div></div>}
      <header className="topbar">
        <div className="traffic-space" />
        <div className="brand"><span className="brand-mark">B</span><span>BasketCut</span></div>
        <div className="project-title"><strong>{project?.name ?? "新建篮球剪辑"}</strong><span>{sourceStatus === "missing" ? "原视频已移动" : video ? "项目已自动保存" : "尚未导入素材"}</span></div>
          <label className="top-select debug-toggle">调试模式
            <input type="checkbox" checked={debugModeEnabled} disabled={!canEnableDebugMode} onChange={(event) => { const next = debugModeToggleState(event.target.checked); setDebugModeEnabled(next.debugModeEnabled); setRightPanelCollapsed(next.rightPanelCollapsed); }} title={canEnableDebugMode ? "开启调试模式" : "需已导入视频、篮筐已确认且当前无运行任务"} />
          </label>
        <label className="top-select">性能模式
          <select value={performanceMode} onChange={(event) => setPerformanceMode(event.target.value as PerformanceMode)}>
            <option>节能</option><option>均衡</option><option>高性能</option>
          </select>
        </label>
          <button className="primary-button" disabled={!selectedClips.length || resultsStale} onClick={openExportDialog}>{resultsStale ? "结果已过期" : "导出视频"}</button>
      </header>

      <div className={`workspace ${debugLayout.workspaceCollapsed ? "right-collapsed" : ""}`}>
        <aside className="left-panel">
          <div className={`setup-source-group ${video ? "complete" : "current"} ${sourceDetailsExpanded ? "expanded" : ""}`}>
            <div className={`setup-step setup-source-step ${video ? "complete" : "current"}`}><i>1</i><div><strong>导入视频</strong><span>{video ? "已完成" : "进行中"}</span></div><button className="setup-source-toggle" type="button" aria-expanded={sourceDetailsExpanded} aria-controls="source-video-details" onClick={() => setSourceDetailsExpanded((expanded) => !expanded)}>{sourceDetailsExpanded ? "收起" : "展开"}<span aria-hidden="true">⌄</span></button></div>
            {sourceDetailsExpanded && <div id="source-video-details" className="source-video-details">
              {video ? <div className="source-card">
                <div className="source-content">
                  <div className={`source-thumb ${video.thumbnailUrl ? "has-image" : ""}`}>
                    {video.thumbnailUrl && <img src={video.thumbnailUrl} alt="" />}
                    <span>▶</span>
                  </div>
                  <div className="source-info">
                    <div className="source-name-wrap" onMouseEnter={showFilenameTooltip} onMouseLeave={() => setFilenameTooltip(null)}>
                      <strong>{video.name}</strong>
                    </div>
                    <span>{formatSize(video.size)} · {video.width}×{video.height} · {video.fps || "--"}fps</span>
                    <span>{video.videoCodec.toUpperCase()} · {video.duration.toFixed(1)} 秒</span>
                  </div>
                </div>
                <button className="source-reimport" onClick={chooseVideo}>重新导入</button>
                <button className="source-remove" onClick={() => { setFilenameTooltip(null); setRemoveConfirmOpen(true); }} title="从项目中移除视频" aria-label={`移除视频 ${video.name}`}>×</button>
              </div> : project?.sourceVideo ? <div className="source-card source-missing">
                <div className="source-content"><div className="source-thumb"><span>!</span></div><div className="source-info"><strong>{project.sourceVideo.name}</strong><span>原视频已移动或改名</span><button onClick={chooseReplacementVideo}>重新定位视频</button></div></div>
              </div> : <button className="source-empty" onClick={chooseVideo}><span>＋</span><strong>未导入：选择视频</strong><small>也可以把 MP4、MOV、AVI 等视频拖到这里</small></button>}
            </div>}
          </div>

          <div className={`setup-step ${!video ? "locked" : hoopStepComplete ? "complete" : "available"}`}><i>2</i><div><strong>标记目标篮筐</strong><span>{!video ? "等待导入" : hoopStepComplete ? "标记完成" : "可以开始"}</span></div><button className={video && !hoopStepComplete ? "primary" : undefined} disabled={!video} onClick={() => void openHoopMarking()}>{hoopStepComplete ? "重新标记" : "开始标记"}</button></div>
          <div className={`setup-step ${!hoopStepComplete ? "locked" : ballStepComplete ? "complete" : "available"}`}><i>3</i><div><strong>标记篮球基准</strong><span>{!hoopStepComplete ? "等待篮筐" : ballStepComplete ? `${ballValidation?.trackedFrames ?? 0} 帧校验通过` : "可以开始"}</span></div><button className={hoopStepComplete && !ballStepComplete ? "primary" : undefined} disabled={!hoopStepComplete} onClick={() => void openBallMarking()}>{ballStepComplete ? "重新标记" : "开始标记"}</button></div>

          <button className={`setup-detect-button ${detectHighlighted && analysis.status !== "running" ? "ready" : ""}`} disabled={!setupReady || analysis.status === "running"} onClick={analysis.status === "paused" ? () => void resumeLocalDetection() : startLocalDetection}>{analysis.status === "running" ? (analysis.taskType === "preview" ? "正在准备视频…" : "正在识别…") : analysis.status === "paused" ? "继续识别" : hasAutomaticResults ? "重新识别" : "开始识别"}</button>
          {!setupReady && <p className="setup-hint">完成三步准备后即可识别整段视频</p>}
          {resultsStale && <div className="stale-results-banner"><strong>识别结果已过期</strong><span>重新标记后需要再次识别，旧结果仍可查看但不能导出。</span></div>}
          {(activePanel === "analysis-progress" || analysis.status === "running" || analysis.status === "paused") && <div className="setup-progress-card"><strong>{analysis.step?.label ?? "正在分析视频"}</strong><span>{analysis.message}</span><div><i style={{ width: `${analysis.progress}%` }} /></div><p>{Math.round(analysis.progress)}% · {analysis.processingSpeed ? `${analysis.processingSpeed.toFixed(1)}×` : "准备中"} · {analysis.estimatedRemainingSeconds ? `约剩 ${formatTime(analysis.estimatedRemainingSeconds)}` : "正在估算剩余时间"}</p>{(analysis.status === "running" || analysis.status === "paused") && <button className="cancel-detect-button" onClick={() => setCancelDetectOpen(true)}>取消{analysis.taskType === "preview" ? "预览准备" : analysis.taskType === "export" ? "导出" : analysis.taskType === "ball-tracking" ? "校验" : analysis.taskType === "hoop-location" ? "定位" : "识别"}</button>}</div>}

          {showCandidateResults && <section className="candidate-results"><div className="section-title clips-heading"><strong>进球候选</strong><span className="count-badge">{clips.length} 个</span></div>
          <div className="candidate-toolbar">
            <button disabled={!visibleClips.some((clip) => !clip.isDeleted)} onClick={() => void updateVisibleSelection("all")}>全选</button>
            <button disabled={!visibleClips.some((clip) => !clip.isDeleted)} onClick={() => void updateVisibleSelection("invert")}>反选</button>
          </div>
          <div className="clip-list" aria-label="进球片段列表">
            {!clips.length && <div className="empty-list"><strong>暂无进球片段</strong><span>{video ? "完成真实分析后，候选片段会显示在这里" : "请先导入完整比赛视频"}</span></div>}
            {visibleClips.map((clip) => (
              <div key={clip.id} ref={(element) => { if (element) clipRefs.current.set(clip.id, element); else clipRefs.current.delete(clip.id); }} role="button" tabIndex={0} className={`clip-card ${activeClipId === clip.id ? "active" : ""} ${clip.reviewStatus ?? "pending-review"} ${clip.isDeleted ? "deleted" : ""}`} onClick={() => focusClip(clip)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); focusClip(clip); } }}>
                <div className="clip-card-main">
                  <div className="clip-thumb">{clipThumbnails[String(clip.id)] && <img src={clipThumbnails[String(clip.id)]} alt={`${clip.name} 缩略图`} />}<i /></div>
                  <div className="clip-copy"><strong>{clip.name}</strong><span>{clip.duration.toFixed(1)} 秒 · 预估进球点 {formatTime(clip.eventTime ?? clip.start)}</span>{clip.isDeleted ? <em className="deleted-label">已删除 · 仅可预览</em> : clip.source === "manual" ? <em className="manual-added">手动添加</em> : clip.needsReconfirmation ? <em className="warning">需要重新确认</em> : <em className={clip.reviewStatus === "false_positive" ? "false-positive" : clip.reviewStatus === "confirmed_goal" ? "" : `conf-${confidenceLevel(clip.eventConfidence)}`}>{clip.reviewStatus === "confirmed_goal" ? "已确认进球" : clip.reviewStatus === "false_positive" ? `误报 · ${reviewReasonLabel(clip.reviewReason)}` : `可信度 ${formatEventConfidence(clip.eventConfidence)}`}</em>}{!clip.isDeleted && conflictedManualClipIds.has(String(clip.id)) && <em className="manual-conflict">与自动候选重叠</em>}</div>
                  <span className={`checkbox ${clip.selected ? "checked" : ""} ${clip.isDeleted ? "disabled" : ""}`} aria-disabled={clip.isDeleted} onClick={(event) => { event.stopPropagation(); if (!clip.isDeleted) void toggleClip(clip.id); }}>{clip.selected ? "✓" : ""}</span>
                </div>
                {debugModeEnabled && !clip.isDeleted && (clip.source === "automatic" || clip.source === "manual-ball") && <div className="clip-review-actions"><button className={clip.reviewStatus === "confirmed_goal" ? "selected" : ""} onClick={(event) => { event.stopPropagation(); void saveClipReview(clip, "confirmed_goal"); }}>✓ 确认进球</button><button className={clip.reviewStatus === "false_positive" ? "selected false" : ""} onClick={(event) => { event.stopPropagation(); setFalsePositiveClipId(clip.id); }}>× 标记误报</button></div>}
                <div className="clip-primary-actions"><button onClick={(event) => { event.stopPropagation(); focusClip(clip); }}>预览 / 编辑</button>{clip.isDeleted ? <button className="restore" onClick={(event) => { event.stopPropagation(); restoreDeletedClip(clip.id); }}>取消删除</button> : <button className="danger" onClick={(event) => { event.stopPropagation(); removeClipById(clip.id); }}>删除</button>}</div>
              </div>
            ))}
          </div>
          </section>}
        </aside>

        <main className="main-panel">
          <div className="viewer-heading"><strong>{activePanel === "hoop-marking" ? "第 2 步 · 标记目标篮筐" : activePanel === "ball-marking" ? "第 3 步 · 标记篮球基准" : activePanel === "analysis-progress" ? "正在识别完整视频" : previewClip ? `片段预览 · ${previewClip.name}` : "原视频预览"}</strong><span>{previewClip ? `${formatTime(previewPlaybackStart)} - ${formatTime(previewPlaybackEnd)} · ${previewPlaybackDuration.toFixed(1)} 秒` : "可拖动时间轴定位画面"}</span></div>
          {activePanel === "hoop-marking" && <div className="marking-guide"><div><strong>找到要分析的目标篮筐</strong><span>可先拖动下方时间轴定位清晰画面，再自动定位或手动框选并确认。</span></div><div>{regionEditing ? <><button onClick={cancelRegionEdit}>取消</button><button className="primary" disabled={!hoopRegion || hoopRegion.width < 0.02 || hoopRegion.height < 0.02} onClick={confirmRegion}>确认篮筐</button></> : <><button disabled={analysis.status === "running" || analysis.status === "paused"} onClick={startAutoHoopLocation}>自动定位</button><button className="primary" onClick={beginRegionEdit}>手动框选</button>{regionConfirmed && <button onClick={clearRegion}>清除</button>}</>}</div></div>}
          {activePanel === "ball-marking" && <div className="marking-guide ball-guide"><div><strong>拖动时间轴，找到篮球最清晰的一帧</strong><span>点击篮球中心，或拖框标记篮球。确认后会检查约 2.5 秒局部轨迹，不会在这里生成进球候选。</span></div><div>{ballMarkEditing ? <><button onClick={cancelBallMarkEdit}>取消</button><button className="primary" disabled={!ballMark || ballMark.width < 0.008 || ballMark.height < 0.008} onClick={confirmBallMark}>确认并校验</button></> : <button className="primary" onClick={beginBallMarkEdit}>{ballMark ? "重新选择篮球" : "开始标记"}</button>}</div></div>}
          {activePanel === "analysis-progress" && <div className="analysis-workspace-card"><strong>{analysis.step?.label ?? "正在分析视频"}</strong><p>{analysis.step?.detail ?? analysis.message}</p><div><i style={{ width: `${analysis.progress}%` }} /></div><span>{Math.round(analysis.progress)}% · {analysis.processingSpeed ? `${analysis.processingSpeed.toFixed(1)}× 处理速度` : "正在启动本地引擎"} · {analysis.estimatedRemainingSeconds ? `预计剩余 ${formatTime(analysis.estimatedRemainingSeconds)}` : "正在估算剩余时间"}</span></div>}
          <div ref={videoViewerRef} className={`video-viewer ${!video ? "empty" : ""} ${regionEditing ? "selecting-region" : ""} ${ballMarkEditing ? "marking-ball" : ""}`}>
            {video ? <video ref={videoRef} key={`${previewSourceUrl}-${previewClip?.id ?? "source"}`} src={previewSourceUrl} muted={videoMuted} preload="metadata" onPlay={() => setPreviewPlaying(true)} onPause={() => setPreviewPlaying(false)} onVolumeChange={(event) => setVideoMuted(event.currentTarget.muted)} onTimeUpdate={(event) => { const next = event.currentTarget.currentTime; if (previewClip && !event.currentTarget.paused && next >= previewPlaybackEnd) { event.currentTarget.pause(); event.currentTarget.currentTime = previewPlaybackEnd; setPlayheadSeconds(previewPlaybackEnd); return; } if (hoverSeekTargetRef.current === null) setPlayheadSeconds(next); }} onLoadedMetadata={(event) => { const restoredTime = Math.max(previewPlaybackStart, Math.min(previewPlaybackEnd, playheadSeconds || previewPlaybackStart)); event.currentTarget.currentTime = restoredTime; setPlayheadSeconds(restoredTime); }} /> : <div className="viewer-empty"><span>▶</span><strong>{project?.sourceVideo ? "原视频暂时不可用" : "还没有导入视频"}</strong><p>{project?.sourceVideo ? "请在左侧素材卡重新定位原视频" : "选择一段完整篮球录像，开始创建进球剪辑"}</p>{!project?.sourceVideo && <button onClick={chooseVideo}>选择视频文件</button>}</div>}
            {video && videoContentBox && (activePanel === "hoop-marking" || activePanel === "ball-marking") && <div
              ref={regionSurfaceRef}
              className={`region-selection-layer ${regionEditing || ballMarkEditing ? "active" : ""} ${ballMarkEditing ? "ball-marking" : ""} ${hoopCandidates.length ? "showing-hoop-candidates" : ""}`}
              style={{ left: videoContentBox.left, top: videoContentBox.top, width: videoContentBox.width, height: videoContentBox.height }}
              onPointerDown={startOverlayDrag}
              onPointerMove={moveOverlayDrag}
              onPointerUp={finishOverlayDrag}
              onPointerCancel={finishOverlayDrag}
            >
              {regionEditing && <div className="region-instruction">拖动鼠标框选篮筐</div>}
              {ballMarkEditing && <div className="region-instruction ball">点击篮球中心，或拖动框选篮球</div>}
              {!regionEditing && !ballMarkEditing && hoopCandidates.length > 0 && <div className="region-instruction candidate">点击一个篮筐候选，再确认或调整</div>}
              {!regionEditing && !ballMarkEditing && hoopCandidates.map((candidate, index) => <button
                key={candidate.id}
                className="auto-hoop-candidate"
                style={{ left: `${candidate.region.x * 100}%`, top: `${candidate.region.y * 100}%`, width: `${candidate.region.width * 100}%`, height: `${candidate.region.height * 100}%` }}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => selectHoopCandidate(candidate)}
              ><span>候选 {index + 1} · {Math.round(candidate.confidence * 100)}%</span></button>)}
              {!regionEditing && !ballMarkEditing && nearestDetectionFrame && <div className="detection-frame-label">抽样检测帧 {formatTime(nearestDetectionFrame.time)}</div>}
              {!regionEditing && !ballMarkEditing && nearestDetectionFrame?.detections.map((detection, index) => <div
                key={`${nearestDetectionFrame.time}-${detection.classKey}-${index}`}
                className={`object-detection-box ${detection.classKey} ${detection.classKey === "sports_ball" ? detection.trackId !== undefined && goalTrackIds.has(detection.trackId) ? "track-goal" : detection.trackMoving ? "track-moving" : detection.trackStable ? "track-rejected" : "track-single" : ""}`}
                style={{ left: `${detection.x * 100}%`, top: `${detection.y * 100}%`, width: `${detection.width * 100}%`, height: `${detection.height * 100}%` }}
              ><span>{detection.classKey === "sports_ball" ? `${detection.trackId !== undefined && goalTrackIds.has(detection.trackId) ? "穿筐候选" : detection.trackMoving ? "移动轨迹" : detection.trackStable ? "固定候选·已排除" : "单帧候选"} #${detection.trackId ?? "-"} · ${Math.round(detection.confidence * 100)}%` : `${detection.label} ${Math.round(detection.confidence * 100)}%`}</span></div>)}
              {!regionEditing && !ballMarkEditing && ballTrackingResult && playheadSeconds >= ballTrackingResult.start - 0.2 && playheadSeconds <= ballTrackingResult.end + 0.2 && nearestManualTrackFrame?.detections.map((detection, index) => <div key={`manual-track-${nearestManualTrackFrame.time}-${index}`} className="manual-track-box" style={{ left: `${detection.x * 100}%`, top: `${detection.y * 100}%`, width: `${detection.width * 100}%`, height: `${detection.height * 100}%` }}><span>手动篮球轨迹 · {Math.round(detection.confidence * 100)}%</span></div>)}
              {activePanel !== "ball-marking" && hoopRegion && <div className={`selected-hoop-region ${regionConfirmed ? "confirmed" : ""}`} style={{ left: `${hoopRegion.x * 100}%`, top: `${hoopRegion.y * 100}%`, width: `${hoopRegion.width * 100}%`, height: `${hoopRegion.height * 100}%` }}><span>{regionConfirmed ? "篮筐区域 · 已确认" : "篮筐区域"}</span></div>}
              {ballMark && (ballMarkEditing || Math.abs(playheadSeconds - ballMark.time) <= 0.3) && <div className={`selected-ball-mark ${ballMarkEditing ? "editing" : "confirmed"}`} style={{ left: `${ballMark.x * 100}%`, top: `${ballMark.y * 100}%`, width: `${ballMark.width * 100}%`, height: `${ballMark.height * 100}%` }}><span>{ballMarkEditing ? "篮球标记" : "篮球 · 已确认"}</span></div>}
              {ballMarkEditing && ballCursor && <canvas ref={magnifierCanvasRef} width="112" height="112" className="ball-magnifier" style={{ left: `${ballCursor.x * 100}%`, top: `${ballCursor.y * 100}%` }} />}
            </div>}
            {/* 调试叠加层（阻塞项 1）：仅在调试模式 + 存在检测结果时渲染真实篮筐框、篮球检测框与轨迹；普通模式完全不渲染。
                所有坐标经 rotation/SAR/DAR 校正后映射进视频实际显示内容框，不读 artifacts/离线证据。 */}
            {debugModeEnabled && video && videoContentBox && (activeProvenanceResult || activeWebDebugCandidate) && (() => {
              const rotation = video?.rotation;
              const trackGroups = trajectoryScope === "current"
                ? (activeTrackId !== undefined && activeTrackId !== null ? [{ trackId: activeTrackId, segments: trackSegments(debugOverlayFrames, activeTrackId) }] : [])
                : groupTrackSegments(debugOverlayFrames);
              const frames = debugOverlayFrames;
              const nearest = frames.reduce((best, frame) => (best && Math.abs(frame.time - playheadSeconds) <= Math.abs(best.time - playheadSeconds) ? best : frame), frames[0]);
              const ballBoxes = (nearest?.detections ?? []).filter((detection) => detection.classKey === "sports_ball");
              const hoop = hoopRegion ? rectToBoxPercent(hoopRegion, rotation) : null;
              return (
                <div className="debug-overlay" style={{ left: videoContentBox.left, top: videoContentBox.top, width: videoContentBox.width, height: videoContentBox.height }}>
                  {hoop && <div className="debug-hoop-region" style={{ left: `${hoop.left}%`, top: `${hoop.top}%`, width: `${hoop.width}%`, height: `${hoop.height}%` }}><span>已确认篮筐</span></div>}
                  <svg className="debug-track-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
                    {trackGroups.flatMap((group) => group.segments.map((segment, segmentIndex) => {
                      if (segment.length < 1) return null;
                      const points = segment.map((point) => { const rotated = rotatePoint(point, rotation); return `${(rotated.x * 100).toFixed(3)},${(rotated.y * 100).toFixed(3)}`; }).join(" ");
                      return <polyline key={`${group.trackId ?? "na"}-${segmentIndex}`} className="debug-track-line" points={points} />;
                    }))}
                  </svg>
                  {ballBoxes.map((detection, boxIndex) => {
                    const box = rectToBoxPercent({ x: Number(detection.x), y: Number(detection.y), width: Number(detection.width), height: Number(detection.height) }, rotation);
                    if (!box) return null;
                    return <div key={`debug-ball-${boxIndex}`} className="debug-ball-box" style={{ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%` }}><span>篮球 · {Math.round((Number(detection.confidence) || 0) * 100)}%</span></div>;
                  })}
                </div>
              );
            })()}
          </div>

          <div className="viewer-tools" aria-label="视频播放控制栏">
            <div className="viewer-tools-side">{previewClip && <button className="tool" disabled={!video} onClick={() => { setActivePanel("source-preview"); setActiveClipId(null); setTimelineViewportStart(null); setTimelineDraft(null); seekVideo(0); }}>返回至原视频</button>}</div>
            <div className="viewer-tools-center">
              <button className="tool" disabled={!video} onClick={() => stepFrame(-1)}>逐帧 ‹</button>
              <button className="media-icon-button" aria-label={previewPlaying ? "暂停播放" : "播放视频"} disabled={!video} onClick={() => void togglePreviewPlayback()}>{previewPlaying ? "Ⅱ" : "▶"}</button>
              <button className="tool" disabled={!video} onClick={() => stepFrame(1)}>逐帧 ›</button>
            </div>
            <div className="viewer-tools-side right">
              <span className="preview-time">{formatTime(Math.max(0, playheadSeconds - previewPlaybackStart))} / {formatTime(previewPlaybackDuration)}</span>
              <button className="media-icon-button sound" aria-label={videoMuted ? "开启声音" : "静音"} disabled={!video} onClick={() => setVideoMuted((value) => !value)}>{videoMuted ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="m17 9 4 4m0-4-4 4" /></svg> : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M16 9.5a4 4 0 0 1 0 5M18.5 7a7 7 0 0 1 0 10" /></svg>}</button>
              {previewClip && <button className="tool" disabled={!activeClip || activeClip.aiStart === undefined || activeClip.aiDuration === undefined} onClick={restoreAiRange}>恢复 AI 范围</button>}
            </div>
          </div>

          <section className="timeline-section">
            <div className="section-title">
              <strong>{previewClip ? "简化时间轴" : "原视频时间轴"}</strong>
              <div className="timeline-heading-actions">
              <button className="tool history-button" type="button" disabled={!clipHistoryPast.length} onClick={undoClipChange} title="撤销上一步调整" aria-label="撤销上一步调整"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M4 9h9a6 6 0 0 1 0 12H8" /></svg></button>
              <button className="tool history-button" type="button" disabled={!clipHistoryFuture.length} onClick={redoClipChange} title="恢复下一步调整" aria-label="恢复下一步调整"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 14 5-5-5-5" /><path d="M20 9h-9a6 6 0 0 0 0 12h5" /></svg></button>
                {previewClip ? <>
                  {goalMarker?.outsideClip && goalMarker.evidence && <span className="goal-warning">预估进球区间未完整保留 · 真实区间 {formatTime(goalMarker.evidence.start)}–{formatTime(goalMarker.evidence.end)}</span>}
                  {!goalMarker?.evidence && goalMarker?.mode !== "interval" && activeGoalExcluded && <span className="goal-warning">预估进球点已在片段外</span>}
                  <label className="visible-range-control" aria-label="缩放候选时间轴" title="缩放时间轴"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5M10.5 7v7M7 10.5h7" /></svg><input aria-label="候选时间轴可见范围" type="range" min="2" max={candidateMaximumVisibleSeconds} step="0.25" value={Math.min(timelineVisibleSeconds, candidateMaximumVisibleSeconds)} disabled={previewRangeDuration <= 2} onChange={(event) => setCandidateTimelineVisibleSeconds(Number(event.target.value))} /></label>
                </> : <>
                  <span className="source-legend"><i className="legend-dot automatic" />自动识别</span>
                  <span className="source-legend"><i className="legend-dot manual" />手动添加</span>
                  {video && <label className="visible-range-control" aria-label="缩放原视频时间轴" title="缩放时间轴"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5M10.5 7v7M7 10.5h7" /></svg><input aria-label="原视频时间轴可见范围" type="range" min={2} max={Math.max(2, Math.min(sourceMaxVisibleSeconds(), video.duration))} step="0.5" value={Math.min(sourceTimelineVisibleSeconds, Math.max(2, Math.min(sourceMaxVisibleSeconds(), video.duration)))} disabled={video.duration <= 2} onChange={(event) => setSourceTimelineVisibleSeconds(clampVisibleSeconds(Number(event.target.value), video.duration, undefined, sourceMaxVisibleSeconds()))} /></label>}
                  <button className="tool" disabled={!video || !!manualAdd} onClick={startManualAdd}>＋ 手动添加进球片段</button>
                </>}
              </div>
            </div>
            <div className="timeline-ruler"><div className="timeline-ruler-content">{timelineTicks.filter((tick) => tick.major).map((tick) => <span key={tick.time} style={{ left: `${timelinePosition(tick.time)}%` }}>{video ? formatTimelineTick(tick.time) : "--:--"}<i /></span>)}</div></div>
            <div className="timeline-box">
              <div className="track-labels"><span>视频</span></div>
              <div className="tracks">
                <div
                  ref={timelineSurfaceRef}
                  className={`timeline-content ${timelineDragging ? "dragging" : ""} ${manualAdd ? "manual-adding" : ""}`}
                  onPointerDown={(event) => { if (manualAdd && !previewClip) { handleManualAddClick(event); return; } startTimelineDrag(event, "playhead"); }}
                  onPointerMove={(event) => { if (manualAddDragRef.current) { handleManualEdgeMove(event); return; } if (manualAdd && !previewClip) { handleManualAddHover(event); return; } handleTimelineMove(event); handleTimelineHover(event); }}
                  onPointerUp={finishTimelineDrag}
                  onPointerCancel={finishTimelineDrag}
                  onPointerLeave={() => { if (manualAdd) { setManualAddPointerTime(null); clearHoverPreview(); } else handleTimelineLeave(); }}
                  onWheel={handleTimelineWheel}
                >
                  {video && !previewClip && displayedSourceBlocks.map((block) => {
                    const draft = sourceTrimDraft && sourceTrimDraft.clipId === block.clipId ? sourceTrimDraft : null;
                    const blockStart = draft ? draft.start : block.start;
                    const blockDuration = draft ? draft.duration : block.duration;
                    const left = `${((blockStart - sourceTimelineScrollLeft) / Math.max(sourceTimelineVisibleSeconds, 0.001)) * 100}%`;
                    const width = `${(blockDuration / Math.max(sourceTimelineVisibleSeconds, 0.001)) * 100}%`;
                    if (block.clipId !== undefined) {
                      const focusSourceClip = () => { const clip = clips.find((c) => c.id === block.clipId); if (clip) focusClip(clip); };
                      return <div
                        key={`${block.kind}-${block.clipId}`}
                        className={`source-block ${block.kind} ${draft ? "dragging" : ""} ${manualAdd ? "blocked" : ""}`}
                        style={{ left, width }}
                        role={manualAdd ? "presentation" : "button"}
                        tabIndex={manualAdd ? -1 : 0}
                        aria-disabled={manualAdd ? "true" : undefined}
                        aria-label={manualAdd ? undefined : `${block.name}，开始 ${formatTime(blockStart)}，时长 ${blockDuration.toFixed(1)} 秒`}
                        onPointerDown={(event) => { if (!manualAdd) event.stopPropagation(); }}
                        onClick={manualAdd ? undefined : (event) => { if (event.target === event.currentTarget) focusSourceClip(); }}
                        onKeyDown={manualAdd ? undefined : (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); focusSourceClip(); } }}
                      >{block.duration > 0.6 && <span>{block.name}</span>}
                      {!manualAdd && <>
                        <button className="source-trim-handle left" aria-label="调整片段开始时间" onPointerDown={(event) => { event.stopPropagation(); startSourceTrimDrag(event, "start", block.clipId as number | string); }} />
                        <button className="source-trim-handle right" aria-label="调整片段结束时间" onPointerDown={(event) => { event.stopPropagation(); startSourceTrimDrag(event, "end", block.clipId as number | string); }} />
                      </>}</div>;
                    }
                    return <div key={`gap-${block.start}`} className="source-block gap" style={{ left, width }} />;
                  })}
                  {video && !previewClip && manualAdd && (
                    <>
                      {manualDraftStart !== null && manualDraftEnd !== null && manualDraftEnd > manualDraftStart && (
                        <div className="manual-add-draft" style={{ left: `${manualDraftLeft}%`, width: `${manualDraftWidth}%` }} />
                      )}
                      {manualAdd.phase === "confirming" && manualDraftStart !== null && (
                        <button className="manual-add-handle start" style={{ left: `${manualDraftLeft}%` }} aria-label="调整手动片段起点" onPointerDown={(event) => startManualEdgeDrag(event, "start")} />
                      )}
                      {manualAdd.phase === "confirming" && manualDraftEnd !== null && (
                        <button className="manual-add-handle end" style={{ left: `${timelinePosition(manualDraftEnd)}%` }} aria-label="调整手动片段终点" onPointerDown={(event) => startManualEdgeDrag(event, "end")} />
                      )}
                      {manualAddPointerTime !== null && <div className="manual-add-cursor" style={{ left: `${timelinePosition(manualAddPointerTime)}%` }} />}
                      {manualDraftOverlap && <div className="manual-add-bubble blocked" style={{ left: `${clamp(timelinePosition(manualDraftStart ?? manualDraftEnd ?? 0), 6, 94)}%` }}><span>范围内存在其他片段，请调整范围</span></div>}
                      {manualAddPointerTime !== null && manualAdd.phase !== "confirming" && (() => {
                        const pointerInsideExisting = isTimeInsideExistingClip(manualAddPointerTime);
                        return (
                          <div className={`manual-add-bubble ${pointerInsideExisting ? "blocked" : ""}`} style={{ left: `${clamp(timelinePosition(manualAddPointerTime), 6, 94)}%` }}>
                            <span>{pointerInsideExisting ? "此处已有片段，请移到空白区域" : manualAdd.phase === "waiting-start" ? "设置起点" : "设置终点"}</span>
                          </div>
                        );
                      })()}
                    </>
                  )}
                  {previewClip && <div className="timeline-base-range" aria-hidden="true" />}
                  {previewClip && <div className="timeline-tick-grid" aria-hidden="true">{timelineTicks.map((tick) => <i key={tick.time} className={tick.major ? "major" : "minor"} style={{ left: `${timelinePosition(tick.time)}%` }} />)}</div>}
                  {previewClip && displayedTimelineClips.map((clip) => <div
                    key={clip.id}
                    className={`timeline-clip ${clip.source === "manual" ? "manual" : ""} ${clip.id === activeClipId ? "selected" : ""}`}
                    style={{ left: `${timelinePosition(clip.start)}%`, width: `${(clip.duration / Math.max(timelineViewportDuration, 0.001)) * 100}%` }}
                    role="button"
                    tabIndex={0}
                    aria-label={`${clip.name}，开始 ${formatTime(clip.start)}，时长 ${clip.duration.toFixed(1)} 秒`}
                    onPointerDown={(event) => startTimelineDrag(event, "move", clip)}
                  ><span>{clip.name}</span></div>)}
                  {goalIntervalVisible && previewClip && goalMarker?.mode === "interval" && goalMarker.interval && <div className={`goal-interval-band ${goalMarker.uncertain ? "uncertain" : ""}`} style={{ left: `${goalIntervalLeft}%`, width: `${goalIntervalRight - goalIntervalLeft}%` }} aria-label={`预估进球区间 ${formatTime(goalMarker.interval.start)} 至 ${formatTime(goalMarker.interval.end)}`}><span>预估进球区间</span></div>}
                  {goalMarker?.mode === "point" && activeGoalPosition !== null && previewClip && <div className={`goal-event-marker ${activeGoalExcluded ? "excluded" : ""} ${activeGoalOutsideViewport ? "outside-viewport" : ""} label-${activeGoalLabelAlignment}`} style={{ left: `${activeGoalPosition}%` }} aria-label={`预估进球点 ${formatTime(previewClip.eventTime as number)}`}><span>预估进球点 · {formatTime(previewClip.eventTime as number)}</span></div>}
                  {hoverPreviewTime !== null && !previewPlaying && <div className="hover-preview-head" aria-label={`悬停预览 ${formatTime(hoverPreviewTime)}`} style={{ left: `${timelinePosition(hoverPreviewTime)}%` }} />}
                  {video && <button className="playhead" aria-label={`播放位置 ${formatTime(playheadSeconds)}`} style={{ left: `${timelinePosition(playheadSeconds)}%` }} onPointerDown={(event) => startTimelineDrag(event, "playhead")} />}
                  {previewClip && displayedTimelineClips.map((clip) => <Fragment key={clip.id}>
                    <button className="trim-handle left" style={{ left: `${timelinePosition(clip.start)}%` }} aria-label="调整片段开始时间" onPointerDown={(event) => startTimelineDrag(event, "trim-start", previewClip)} />
                    <button className="trim-handle right" style={{ left: `${timelinePosition(clip.start + clip.duration)}%` }} aria-label="调整片段结束时间" onPointerDown={(event) => startTimelineDrag(event, "trim-end", previewClip)} />
                  </Fragment>)}
                  {trimTooltip && <div className={`trim-tooltip ${trimTooltip.side}`} style={{ left: `${clamp(trimTooltip.position, 0, 100)}%` }}><strong>{trimTooltip.side === "left" ? "片段开始" : "片段结束"} {formatTime(trimTooltip.time)}</strong><span>已裁掉 {trimTooltip.trimmed.toFixed(1)} 秒 · 保留 {trimTooltip.duration.toFixed(1)} 秒</span></div>}
                  {goalMarkerHover && goalMarker && previewClip && !timelineDraft && <div className="goal-interval-tooltip" style={{ left: `${clamp(timelinePosition(goalMarker.mode === "interval" && goalMarker.interval ? (goalMarker.interval.start + goalMarker.interval.end) / 2 : goalMarker.pointTime), 8, 92)}%` }}><strong>{goalMarker.mode === "interval" && goalMarker.interval ? `预估进球区间 ${formatTime(goalMarker.interval.start)} – ${formatTime(goalMarker.interval.end)} · ${(goalMarker.interval.end - goalMarker.interval.start).toFixed(1)} 秒` : `预估进球点 ${formatTime(goalMarker.pointTime)}`}</strong>{goalMarker.uncertain && <span>时间定位不确定，请结合画面确认</span>}</div>}
                  {!video && <div className="timeline-empty">{sourceStatus === "missing" ? "原视频已移动，请重新定位后继续编辑" : "导入视频后，时间轴会显示在这里"}</div>}
                </div>
              </div>
              <div className="timeline-edge-overlays">
                {!timelineDragging && leftTrimSeconds > 0.001 && leftBubblePosition !== null && <button type="button" className="trim-bubble left" style={{ left: `${leftBubblePosition}%` }} aria-label={`恢复片段开头 ${leftTrimSeconds.toFixed(1)} 秒`} title="恢复裁剪前的开头" onPointerDown={(event) => event.stopPropagation()} onPointerUp={(event) => event.stopPropagation()} onClick={(event) => { event.preventDefault(); event.stopPropagation(); restoreAiSide("left"); }}><TrimBubbleContent seconds={leftTrimSeconds} /></button>}
                {!timelineDragging && rightTrimSeconds > 0.001 && rightBubblePosition !== null && <button type="button" className="trim-bubble right" style={{ left: `${rightBubblePosition}%` }} aria-label={`恢复片段结尾 ${rightTrimSeconds.toFixed(1)} 秒`} title="恢复裁剪前的结尾" onPointerDown={(event) => event.stopPropagation()} onPointerUp={(event) => event.stopPropagation()} onClick={(event) => { event.preventDefault(); event.stopPropagation(); restoreAiSide("right"); }}><TrimBubbleContent seconds={rightTrimSeconds} /></button>}
              </div>
              {video && !previewClip && video.duration > sourceTimelineVisibleSeconds && (
                <div
                  className="source-scrollbar"
                  aria-label="原视频时间轴横向滚动条"
                  onPointerDown={startSourceScrollDrag}
                  onClick={(event) => {
                    if (sourceScrollDraggedRef.current) { sourceScrollDraggedRef.current = false; return; }
                    const rect = (event.currentTarget as HTMLDivElement).getBoundingClientRect();
                    const ratio = clamp((event.clientX - rect.left) / Math.max(rect.width, 1), 0, 1);
                    setSourceTimelineScrollLeft(clampScrollLeft(ratio * (video.duration - sourceTimelineVisibleSeconds), sourceTimelineVisibleSeconds, video.duration));
                  }}
                >
                  <div className="source-scrollbar-thumb" style={{ left: `${(sourceTimelineScrollLeft / Math.max(video.duration, 0.001)) * 100}%`, width: `${(sourceTimelineVisibleSeconds / Math.max(video.duration, 0.001)) * 100}%` }} />
                </div>
              )}
            </div>
            {manualAdd && (
            <div className="manual-add-operation-bar">
                  <span className="manual-add-range">
                    {manualDraftRange
                      ? `起点 ${formatTime(manualDraftRange.start)} · 终点 ${formatTime(manualDraftRange.end)} · 时长 ${manualDraftRange.duration.toFixed(1)} 秒`
                      : manualAdd.phase === "waiting-start" ? "点击时间轴设置片段起点" : "点击时间轴设置片段终点"}
                  </span>
                  {manualDraftOverlap && <span className="manual-add-overlap">范围内存在其他片段，请调整范围</span>}
                  <div className="manual-add-operation-actions">
                    <button className="outline-button" onClick={cancelManualAdd}>取消</button>
                    <button className="primary-button" disabled={!manualDraftRange || manualDraftOverlap} onClick={confirmManualAdd}>确认添加</button>
                  </div>
            </div>
            )}
          </section>
        </main>

        {debugLayout.showHandle && <button
          className="right-panel-handle"
          aria-label={rightPanelCollapsed ? "展开右侧面板" : "收起右侧面板"}
          aria-expanded={!rightPanelCollapsed}
          title={rightPanelCollapsed ? "展开右侧面板" : "收起右侧面板"}
          onClick={() => setRightPanelCollapsed((value) => !value)}
        >{rightPanelCollapsed ? "‹" : "›"}</button>}

        {debugLayout.showPanel && <aside className={`right-panel ${rightPanelCollapsed ? "collapsed" : ""}`}>
          {!rightPanelCollapsed && debugModeEnabled && activeClip && (
          <section className="debug-panel">
            <div className="section-title"><strong>调试面板 · {activeClip.name}</strong><span className="orange-text">调试中</span></div>
            <div className="debug-current-candidate">
              <div className="debug-label">当前候选</div>
              <div className="debug-candidate-name">{activeClip.name}</div>
              <div className="debug-candidate-meta">事件时间 {formatTime(activeClip.eventTime ?? activeClip.start)} · 置信度 {formatEventConfidence(activeClip.eventConfidence)}<br />球状态 {activeClip.eventConfidence !== undefined ? "已检测" : "—"} · 轨道 {activeTrackId !== undefined ? Math.round(activeTrackId) : "—"}</div>
            </div>
            {/* M4：只读展示本次检测批次与算法归属，让「这份反馈来自哪次检测」在界面上可直接回答。 */}
            <ProvenanceSummary
              runId={activeDebugRunId}
              algorithm={webRuntimeActive ? activeWebDebugCandidate?.algorithm : activeProvenanceResult?.model?.algorithm}
            />
            <div className="debug-label">证据面板</div>
            <div className="debug-evidence">
              {evidenceFrames.length ? evidenceFrames.map((frame) => (
                <div key={frame.time} className="debug-evidence-row"><span className="debug-evidence-time">{formatTime(frame.time)}</span><span className="debug-evidence-conf">篮筐+球 {Math.round((frame.detections.find((item) => item.classKey === "sports_ball")?.confidence ?? 0) * 100)}%</span></div>
              )) : <div className="debug-evidence-empty">{webDebugError ?? "暂无逐帧证据"}</div>}
            </div>
            {webDebugError && evidenceFrames.length > 0 && <div className="debug-evidence-empty">{webDebugError}</div>}
            <div className="debug-label">轨迹范围</div>
            <div className="debug-trajectory-scope">
              <button className={trajectoryScope === "current" ? "selected" : ""} onClick={() => setTrajectoryScope("current")}>当前候选</button>
              <button className={trajectoryScope === "all" ? "selected" : ""} onClick={() => setTrajectoryScope("all")}>全部候选</button>
            </div>
            <div className="debug-label">修正动作</div>
            <div className="debug-actions">
              {/* 手动添加片段不进候选复核通道（D-9），点「标记误报」不会有任何效果，直接禁用避免误导。 */}
              <button className="debug-false-positive" disabled={activeClip.source === "manual"} title={activeClip.source === "manual" ? "手动添加片段不参与候选复核，误报语义不适用" : "选择结构化原因后记录为误报"} onClick={() => { setFalsePositiveClipId(activeClip.id); }}>标记误报</button>
              <button className="debug-missed" disabled={Boolean(activeClip.missedGoal)} title={activeClip.missedGoal ? "该片段已标记为漏检" : "将当前片段标记为算法漏掉的进球"} onClick={() => { void markMissedGoal(activeClip); }}>标记漏检</button>
            </div>
            {activeDebugFeedback && <div className="debug-feedback-state">
              {activeFeedbackBatchRelation === "current" ? "本批次快照" : activeFeedbackBatchRelation === "legacy" ? "历史快照 · 未记录检测批次" : "历史批次快照"}
              {" · "}{activeDebugFeedback.status === "false_positive" ? "误报" : "确认进球"}{activeDebugFeedback.missedGoal ? " · 漏检" : ""} · {new Date(activeDebugFeedback.createdAt).toLocaleString()}
            </div>}
            <div className="debug-submit-row">
              <button className="primary-button debug-submit" disabled={!video || !project?.id || Boolean(activeDebugFeedback)} onClick={() => { void submitDebugFeedback(activeClip, activeClip.reviewStatus === "false_positive" ? "false_positive" : "confirmed_goal", { reason: activeClip.reviewReason, missedGoal: activeClip.missedGoal }); }}>{activeDebugFeedback ? "已提交" : "确认提交"}</button>
              {activeDebugFeedback && <button className="debug-revoke" onClick={() => { void revokeDebugFeedback(activeClip); }}>撤销反馈</button>}
            </div>
            <p className="debug-note">提交后生成只读快照 · 仅本地 · 不上传 · 不参与训练<br />改主意请先「撤销反馈」再重新提交</p>
          </section>
          )}
          {!rightPanelCollapsed && debugModeEnabled && !activeClip && (
          <section className="debug-panel">
            <div className="section-title"><strong>调试面板</strong><span className="orange-text">调试中</span></div>
            <div className="debug-evidence-empty">在时间轴或片段列表里选中一个片段，这里会显示它的候选信息、逐帧证据与反馈入口。</div>
          </section>
          )}
        </aside>}
      </div>
    </div>
  );
}

/**
 * M4：本次检测批次与算法归属的只读摘要。
 * 只回答「这次判定来自哪一次检测、那次检测用了什么算法和模型」，不提供任何操作入口，
 * 不影响裁剪、预览、时间轴、导出勾选或候选保留策略。
 */
type ProvenanceDisplaySource = { ruleVersion?: string | null; modelVersion?: string | null; status?: string | null; shadow?: boolean | null };
type ProvenanceDisplayAlgorithm = { detector?: ProvenanceDisplaySource | null; eventScorer?: ProvenanceDisplaySource | null; temporalScorer?: ProvenanceDisplaySource | null };

function ProvenanceSummary({ runId, algorithm }: { runId?: string | null; algorithm?: ProvenanceDisplayAlgorithm | null }) {
  if (!algorithm) return null;
  const detector = algorithm.detector;
  const event = algorithm.eventScorer;
  const temporal = algorithm.temporalScorer;
  // 事件模型元数据里确实没有 modelVersion：如实显示「版本未记录」，不拿 trainedAt 或文件名冒充。
  const eventLabel = event?.modelVersion
    ?? (event?.status === "metadata_incomplete" ? "版本未记录（元数据缺字段）" : event?.status === "not_executed" ? "本次未执行" : "—");
  return (
    <div className="debug-provenance">
      <div className="debug-label">本次检测批次 · 算法归属</div>
      <div className="debug-provenance-row"><span>批次</span><strong>{runId ? runId.replace(/^run-/, "") : "旧数据未记录"}</strong></div>
      <div className="debug-provenance-row"><span>检测器</span><strong>{detector?.ruleVersion ?? "—"} · 规则无权重</strong></div>
      <div className="debug-provenance-row"><span>事件评分</span><strong>{eventLabel}</strong></div>
      <div className="debug-provenance-row"><span>时序模型</span><strong>{temporal?.modelVersion ?? "—"}{temporal?.shadow ? " · 影子" : ""}</strong></div>
    </div>
  );
}

export default App;
