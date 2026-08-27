import { useEffect, useRef, useState } from "react";
import type { DragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import type { AnalysisState, AnalysisStatus, BallMark, BallTrackingResult, CandidateReview, CandidateReviewStatus, DetectionResult, ExportPreflight, ExportRequest, HoopCandidate, HoopRegion, PerformanceMode, ProjectClip, ProjectLoadResult, ProjectSourceStatus, ProjectState, RecentProject, RegressionReviewQueue, ReplacementChoice, ResourceStats, VideoFile } from "./types";

type Clip = ProjectClip;
type ClipFilter = "all" | "pending" | "confirmed" | "false-positive" | "selected";

type TimelineDrag = {
  kind: "playhead" | "move" | "trim-start" | "trim-end";
  pointerId: number;
  startX: number;
  clipId?: Clip["id"];
  initialStart?: number;
  initialDuration?: number;
};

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

const idleResources: ResourceStats = {
  cpuPercent: 0,
  appMemoryGB: 0,
  systemMemoryPercent: 0,
  freeMemoryGB: 0,
  memorySource: "node-os",
  diskFreeGB: 0,
  processingSpeed: 0,
  estimatedRemainingSeconds: 0,
  gpuAcceleration: false,
  gpuLabel: "读取中",
  thermalState: "unknown",
  pressureLevel: "normal",
  pressureReasons: [],
};

function formatSize(bytes: number) {
  if (!bytes) return "0 MB";
  const gb = bytes / 1024 / 1024 / 1024;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 / 1024)} MB`;
}

function statusLabel(status: AnalysisStatus) {
  return {
    idle: "等待开始",
    running: "分析中",
    paused: "已暂停",
    completed: "已完成",
    cancelled: "已取消",
    failed: "失败",
  }[status];
}

function formatTime(seconds: number) {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  const remaining = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remaining.toFixed(1).padStart(4, "0")}`;
}

function candidateRange(eventTime: number, videoDuration: number) {
  const start = Math.max(0, Math.min(eventTime - 8, videoDuration - 0.2));
  const end = Math.max(start + 0.2, Math.min(videoDuration, eventTime + 3));
  return { start: Number(start.toFixed(3)), duration: Number((end - start).toFixed(3)) };
}

function sortClips(items: Clip[]) {
  return [...items].sort((a, b) => a.start - b.start || String(a.id).localeCompare(String(b.id)));
}

function App() {
  const [project, setProject] = useState<ProjectState | null>(null);
  const [sourceStatus, setSourceStatus] = useState<ProjectSourceStatus>("empty");
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([]);
  const [recentProjectsOpen, setRecentProjectsOpen] = useState(false);
  const [replacementChoice, setReplacementChoice] = useState<ReplacementChoice | null>(null);
  const [video, setVideo] = useState<VideoFile | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisState>(idleAnalysis);
  const [resources, setResources] = useState<ResourceStats>(idleResources);
  const [clips, setClips] = useState<Clip[]>([]);
  const [deletedClips, setDeletedClips] = useState<Clip[]>([]);
  const [clipFilter, setClipFilter] = useState<ClipFilter>("all");
  const [recycleOpen, setRecycleOpen] = useState(false);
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
  const [dragActive, setDragActive] = useState(false);
  const [playheadSeconds, setPlayheadSeconds] = useState(0);
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [timelineScrollLeft, setTimelineScrollLeft] = useState(0);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [filenameTooltip, setFilenameTooltip] = useState<{ text: string; left: number; top: number } | null>(null);
  const [hoopRegion, setHoopRegion] = useState<HoopRegion | null>(null);
  const [hoopCandidates, setHoopCandidates] = useState<HoopCandidate[]>([]);
  const [regionEditing, setRegionEditing] = useState(false);
  const [regionConfirmed, setRegionConfirmed] = useState(false);
  const [videoContentBox, setVideoContentBox] = useState<VideoContentBox | null>(null);
  const [detectionResult, setDetectionResult] = useState<DetectionResult | null>(null);
  const [ballMark, setBallMark] = useState<BallMark | null>(null);
  const [ballMarkEditing, setBallMarkEditing] = useState(false);
  const [ballTrackingResult, setBallTrackingResult] = useState<BallTrackingResult | null>(null);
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
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const timelineDragRef = useRef<TimelineDrag | null>(null);
  const videoViewerRef = useRef<HTMLDivElement>(null);
  const regionSurfaceRef = useRef<HTMLDivElement>(null);
  const regionDragRef = useRef<RegionDrag | null>(null);
  const regionBeforeEditRef = useRef<HoopRegion | null>(null);
  const ballMarkBeforeEditRef = useRef<BallMark | null>(null);
  const ballMarkDragRef = useRef<BallMarkDrag | null>(null);
  const magnifierCanvasRef = useRef<HTMLCanvasElement>(null);
  const projectReadyRef = useRef(false);
  const projectRef = useRef<ProjectState | null>(null);
  const restoreStartedRef = useRef(false);

  useEffect(() => {
    const bridge = window.basketCut;
    if (!bridge) return;
    bridge.getAnalysisState().then(setAnalysis);
    bridge.getRegressionReviewQueue?.().then(setRegressionReviewQueue).catch(() => setRegressionReviewQueue(null));
    const unsubscribe = bridge.onAnalysisProgress(setAnalysis);
    const timer = window.setInterval(() => bridge.getResourceStats().then(setResources), 2000);
    bridge.getResourceStats().then(setResources);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const bridge = window.basketCut;
    if (!bridge || restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    bridge.loadRecentProject().then((result) => {
      applyProjectResult(result, true);
    }).catch((error: Error) => {
      projectReadyRef.current = true;
      setToast(`最近项目恢复失败：${error.message}`);
    });
  }, []);

  useEffect(() => {
    if (!project || !projectReadyRef.current) return;
    const timer = window.setTimeout(() => void persistProject(), 350);
    return () => window.clearTimeout(timer);
  }, [project?.id, clips, deletedClips, activeClipId, performanceMode, exportQuality, exportDirectory, exportMode, exportIncludeAudio, rightPanelCollapsed, hoopRegion, hoopCandidates, regionConfirmed, ballMark, detectionResult, ballTrackingResult, candidateReviews]);

  useEffect(() => {
    if (!project?.id || !video || !clips.length) {
      setClipThumbnails({});
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      window.basketCut?.getClipThumbnails(project.id).then((items) => {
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
  }, [project?.id, playheadSeconds, timelineZoom, timelineScrollLeft]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (timelineScrollRef.current && Math.abs(timelineScrollRef.current.scrollLeft - timelineScrollLeft) > 1) {
      timelineScrollRef.current.scrollLeft = timelineScrollLeft;
    }
  }, [project?.id, timelineScrollLeft]);

  useEffect(() => {
    const viewer = videoViewerRef.current;
    if (!viewer || !video) {
      setVideoContentBox(null);
      return;
    }
    const update = () => {
      const bounds = viewer.getBoundingClientRect();
      const videoAspect = video.width / Math.max(1, video.height);
      const viewerAspect = bounds.width / Math.max(1, bounds.height);
      if (viewerAspect > videoAspect) {
        const width = bounds.height * videoAspect;
        setVideoContentBox({ left: (bounds.width - width) / 2, top: 0, width, height: bounds.height });
      } else {
        const height = bounds.width / videoAspect;
        setVideoContentBox({ left: 0, top: (bounds.height - height) / 2, width: bounds.width, height });
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewer);
    return () => observer.disconnect();
  }, [video]);

  const activeClip = clips.find((clip) => clip.id === activeClipId) ?? clips[0];
  const selectedClips = clips.filter((clip) => clip.selected).sort((a, b) => a.start - b.start);
  const selectedDuration = selectedClips.reduce((sum, clip) => sum + clip.duration, 0);
  const reviewableClips = clips.filter((clip) => clip.source === "automatic" || clip.source === "manual-ball");
  const confirmedClipCount = reviewableClips.filter((clip) => clip.reviewStatus === "confirmed_goal").length;
  const falsePositiveClipCount = reviewableClips.filter((clip) => clip.reviewStatus === "false_positive").length;
  const falsePositiveClip = clips.find((clip) => clip.id === falsePositiveClipId);
  const visibleClips = sortClips(clips).filter((clip) => clipFilter === "all"
    || (clipFilter === "pending" && !clip.reviewStatus)
    || (clipFilter === "confirmed" && clip.reviewStatus === "confirmed_goal")
    || (clipFilter === "false-positive" && clip.reviewStatus === "false_positive")
    || (clipFilter === "selected" && clip.selected));
  const regressionReviewItem = regressionReviewQueue?.items[regressionReviewIndex];
  const regressionConfirmedCount = regressionReviewQueue?.items.filter((item) => item.reviewStatus === "confirmed_goal").length ?? 0;
  const regressionFalsePositiveCount = regressionReviewQueue?.items.filter((item) => item.reviewStatus === "false_positive").length ?? 0;
  const currentStepIndex = analysis.stepIndex;
  const nearestCoarseFrame = detectionResult?.frames.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, detectionResult.frames[0]);
  const nearestDenseFrame = detectionResult?.dense?.frames.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, detectionResult.dense?.frames[0]);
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
  const nearestManualTrackFrame = ballTrackingResult?.frames.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, ballTrackingResult.frames[0]);

  const timelineTicks = Array.from({ length: 6 }, (_, index) => video ? (video.duration * index) / 5 : 0);

  function resetVideoState() {
    setVideo(null);
    setClips([]);
    setDeletedClips([]);
    setClipFilter("all");
    setRecycleOpen(false);
    setClipThumbnails({});
    setActiveClipId(null);
    setAnalysis(idleAnalysis);
    setPlayheadSeconds(0);
    setTimelineZoom(1);
    setTimelineScrollLeft(0);
    setHoopRegion(null);
    setHoopCandidates([]);
    setRegionEditing(false);
    setRegionConfirmed(false);
    setDetectionResult(null);
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallCursor(null);
    setCandidateReviews([]);
    setFalsePositiveClipId(null);
    setExportDialogOpen(false);
    setExportPreflight(null);
    setExportPreparing(false);
  }

  function applyProjectResult(result: ProjectLoadResult, restored = false) {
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
    setDeletedClips(restoredProject.deletedClips ?? []);
    setActiveClipId(restoredProject.activeClipId);
    setPlayheadSeconds(restoredProject.view.playheadSeconds);
    setTimelineZoom(restoredProject.view.timelineZoom);
    setTimelineScrollLeft(restoredProject.view.timelineScrollLeft);
    setRightPanelCollapsed(restoredProject.view.rightPanelCollapsed);
    setHoopRegion(restoredProject.hoopRegion);
    setHoopCandidates(restoredProject.regionConfirmed ? [] : restoredProject.hoopCandidates ?? []);
    setRegionConfirmed(restoredProject.regionConfirmed);
    setRegionEditing(false);
    setDetectionResult(restoredProject.detectionResult);
    setBallMark(restoredProject.ballMark);
    setBallMarkEditing(false);
    setBallTrackingResult(restoredProject.ballTrackingResult);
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
      setToast(restored ? `已恢复项目：${restoredProject.name}` : `已创建项目：${restoredProject.name}`);
      window.basketCut?.prepareVideoPreview(selected).then((prepared) => {
        setVideo((current) => current?.path === prepared.path ? prepared : current);
        if (!restored) setToast(prepared.previewPath === prepared.path ? "视频可以直接预览" : "兼容预览已经准备完成");
      }).catch((error: Error) => setToast(`预览准备失败：${error.message}`));
    } else if (restoredProject.sourceVideo) {
      setToast(result.sourceStatus === "missing" ? "项目已恢复，但原视频已移动，请重新定位视频" : "项目已恢复，但原视频暂时无法读取");
    } else if (result.error) {
      setToast(result.error);
    }
  }

  async function persistProject(overrides: Partial<ProjectState> = {}) {
    const base = projectRef.current;
    if (!base || !projectReadyRef.current) return;
    const snapshot: ProjectState = {
      ...base,
      ...overrides,
      clips: overrides.clips ?? clips,
      deletedClips: overrides.deletedClips ?? deletedClips,
      activeClipId: overrides.activeClipId === undefined ? activeClipId : overrides.activeClipId,
      hoopRegion: overrides.hoopRegion === undefined ? (regionEditing ? base.hoopRegion : hoopRegion) : overrides.hoopRegion,
      hoopCandidates: overrides.hoopCandidates ?? hoopCandidates,
      regionConfirmed: overrides.regionConfirmed ?? (regionEditing ? base.regionConfirmed : regionConfirmed),
      ballMark: overrides.ballMark === undefined ? (ballMarkEditing ? base.ballMark : ballMark) : overrides.ballMark,
      detectionResult: overrides.detectionResult === undefined ? detectionResult : overrides.detectionResult,
      ballTrackingResult: overrides.ballTrackingResult === undefined ? ballTrackingResult : overrides.ballTrackingResult,
      candidateReviews: overrides.candidateReviews ?? candidateReviews,
      view: { playheadSeconds, timelineZoom, timelineScrollLeft, rightPanelCollapsed },
      export: { directory: exportDirectory, quality: exportQuality, mode: exportMode, includeAudio: exportIncludeAudio },
      settings: { performanceMode },
    };
    try {
      const saved = await window.basketCut?.saveProject(snapshot);
      if (saved) projectRef.current = saved;
    } catch (error) {
      setToast(`项目自动保存失败：${(error as Error).message}`);
    }
  }

  async function createProjectForVideo(selected: VideoFile) {
    try {
      if (projectRef.current && projectReadyRef.current) await persistProject();
      const result = await window.basketCut?.createProject(selected);
      if (result) applyProjectResult(result);
    } catch (error) {
      setToast(`无法创建项目：${(error as Error).message}`);
    }
  }

  async function chooseVideo() {
    try {
      const selected = await window.basketCut?.selectVideo();
      if (selected) await createProjectForVideo(selected);
    } catch (error) {
      setToast(`无法读取视频：${(error as Error).message}`);
    }
  }

  async function showRecentProjects() {
    try {
      const items = await window.basketCut?.listRecentProjects();
      setRecentProjects(items ?? []);
      setRecentProjectsOpen(true);
    } catch (error) {
      setToast(`读取最近项目失败：${(error as Error).message}`);
    }
  }

  async function openRecentProject(projectId: string) {
    try {
      if (projectRef.current && projectReadyRef.current) await persistProject();
      const result = await window.basketCut?.openProject(projectId);
      if (result) applyProjectResult(result, true);
      setRecentProjectsOpen(false);
    } catch (error) {
      setToast(`打开项目失败：${(error as Error).message}`);
    }
  }

  async function chooseReplacementVideo() {
    if (!project) return;
    try {
      const choice = await window.basketCut?.chooseReplacementVideo(project.id);
      if (!choice) return;
      if (choice.comparison.requiresConfirmation) {
        setReplacementChoice(choice);
        return;
      }
      const result = await window.basketCut?.confirmReplacementVideo(project.id, choice.video.path, false);
      if (result) applyProjectResult(result, true);
      setToast("原视频已重新定位，项目编辑状态已恢复");
    } catch (error) {
      setToast(`重新定位失败：${(error as Error).message}`);
    }
  }

  async function confirmMismatchedReplacement() {
    if (!project || !replacementChoice) return;
    try {
      const result = await window.basketCut?.confirmReplacementVideo(project.id, replacementChoice.video.path, true);
      setReplacementChoice(null);
      if (result) applyProjectResult(result, true);
      setToast("已使用新视频：旧检测框已清除，片段已限制在新时长内");
    } catch (error) {
      setToast(`替换视频失败：${(error as Error).message}`);
    }
  }

  async function removeVideo() {
    videoRef.current?.pause();
    if (analysis.status === "running" || analysis.status === "paused") void window.basketCut?.cancelAnalysis();
    setRemoveConfirmOpen(false);
    setFilenameTooltip(null);
    try {
      if (project) {
        const result = await window.basketCut?.clearCurrentProjectVideo(project.id);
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
    setHoopCandidates([]);
    regionBeforeEditRef.current = hoopRegion;
    setRegionEditing(true);
    setRegionConfirmed(false);
    setToast(hoopRegion ? "拖动选框可重新设置篮筐区域" : "请在视频画面中拖动框选篮筐区域");
  }

  function cancelRegionEdit() {
    const previous = regionBeforeEditRef.current;
    setHoopRegion(previous);
    setRegionConfirmed(Boolean(previous));
    setRegionEditing(false);
    regionDragRef.current = null;
  }

  function confirmRegion() {
    if (!hoopRegion || hoopRegion.width < 0.02 || hoopRegion.height < 0.02) {
      setToast("请先拖动框选一个有效的篮筐区域");
      return;
    }
    setRegionEditing(false);
    setHoopCandidates([]);
    setRegionConfirmed(true);
    regionBeforeEditRef.current = hoopRegion;
    void persistProject({ hoopRegion, hoopCandidates: [], regionConfirmed: true });
    setToast("篮筐区域已确认，可以继续接入进球识别");
  }

  function clearRegion() {
    setHoopRegion(null);
    setHoopCandidates([]);
    setRegionEditing(false);
    setRegionConfirmed(false);
    regionBeforeEditRef.current = null;
    void persistProject({ hoopRegion: null, hoopCandidates: [], regionConfirmed: false });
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
      const result = await window.basketCut?.locateHoops(video, project?.id);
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
      beginRegionEdit();
      return;
    }
    videoRef.current?.pause();
    regionBeforeEditRef.current = hoopRegion;
    setRegionEditing(false);
    ballMarkBeforeEditRef.current = ballMark;
    setBallMarkEditing(true);
    setBallTrackingResult(null);
    setToast("请点击篮球中心，或拖动框选篮球；放大镜会帮助定位");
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
      const result = await window.basketCut?.trackMarkedBall(video, hoopRegion, ballMark, project?.id);
      if (!result) return;
      setBallTrackingResult(result);
      const trackedClips: Clip[] = result.goalCandidates.map((candidate, index) => {
        const range = candidateRange(candidate.eventTime, video.duration);
        return {
          id: `manual-ball-${candidate.eventTime.toFixed(3)}-${index}`,
          name: `手动篮球候选 ${index + 1}`,
          start: range.start,
          time: formatTime(range.start),
          duration: range.duration,
          confidence: "等待确认",
          selected: true,
          source: "manual-ball",
          eventTime: candidate.eventTime,
          aiStart: range.start,
          aiDuration: range.duration,
          thumbnailTime: candidate.eventTime,
          ...reviewFields(candidateReviews, "manual-ball", candidate.eventTime),
        };
      });
      trackedClips.forEach((clip) => { if (clip.reviewStatus === "false_positive") clip.selected = false; });
      const nextClips = sortClips([...clips.filter((clip) => clip.source !== "manual-ball"), ...trackedClips]);
      const nextActiveClipId = trackedClips[0]?.id ?? activeClipId;
      setClips(nextClips);
      if (trackedClips[0]) setActiveClipId(nextActiveClipId);
      void persistProject({ ballMark, ballTrackingResult: result, clips: nextClips, activeClipId: nextActiveClipId });
      setToast(result.goalCandidates.length
        ? `已跟踪 ${result.summary.trackedFrames} 帧，并生成 ${result.goalCandidates.length} 个待确认片段`
        : `已跟踪 ${result.summary.trackedFrames} 帧，但暂未形成完整穿筐轨迹`);
    } catch (error) {
      setToast(`篮球跟踪失败：${(error as Error).message}`);
    }
  }

  function clearBallMark() {
    const nextClips = clips.filter((clip) => clip.source !== "manual-ball");
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallCursor(null);
    ballMarkBeforeEditRef.current = null;
    setClips(nextClips);
    void persistProject({ ballMark: null, ballTrackingResult: null, clips: nextClips });
    setToast("已清除篮球标记和对应跟踪结果");
  }

  async function startLocalDetection() {
    if (!video || !regionConfirmed) {
      beginRegionEdit();
      return;
    }
    setDetectionResult(null);
    try {
      if (!hoopRegion) return;
      const result = await window.basketCut?.runLocalDetection(video, hoopRegion, project?.id, performanceMode);
      if (!result) return;
      setDetectionResult(result);
      const automaticClips: Clip[] = (result.goalCandidates ?? []).map((candidate, index) => {
        const range = candidateRange(candidate.eventTime, video.duration);
        return {
          id: `automatic-${candidate.eventTime.toFixed(3)}-${index}`,
          name: `进球候选 ${index + 1}`,
          start: range.start,
          time: formatTime(range.start),
          duration: range.duration,
          confidence: "等待确认",
          selected: true,
          source: "automatic",
          eventTime: candidate.eventTime,
          aiStart: range.start,
          aiDuration: range.duration,
          thumbnailTime: candidate.eventTime,
          ...reviewFields(candidateReviews, "automatic", candidate.eventTime),
        };
      });
      automaticClips.forEach((clip) => { if (clip.reviewStatus === "false_positive") clip.selected = false; });
      const nextClips = sortClips([...clips.filter((clip) => clip.source !== "automatic"), ...automaticClips]);
      const nextActiveClipId = automaticClips[0]?.id ?? activeClipId;
      setClips(nextClips);
      if (automaticClips[0]) setActiveClipId(nextActiveClipId);
      void persistProject({ detectionResult: result, clips: nextClips, activeClipId: nextActiveClipId });
      const firstBallFrame = result.frames.find((frame) => frame.detections.some((item) => item.classKey === "sports_ball"));
      const previewTime = result.goalCandidates?.[0]?.eventTime ?? firstBallFrame?.time ?? result.frames.find((frame) => frame.detections.length > 0)?.time ?? result.frames[0]?.time;
      if (previewTime !== undefined) seekVideo(previewTime);
      const denseSummary = result.dense?.summary;
      setToast(result.summary.ballDetections > 0
        ? (result.goalCandidates?.length ?? 0) > 0 ? `已生成 ${result.goalCandidates?.length} 个待确认进球片段` : denseSummary ? `密集分析 ${denseSummary.sampledFrames} 帧，本轮没有满足穿筐顺序的轨迹` : `检测到 ${result.summary.trackCount} 条篮球候选轨迹`
        : `已完成 ${result.summary.sampledFrames} 帧真实检测，本轮未发现篮球候选`);
    } catch (error) {
      setToast(`本地检测失败：${(error as Error).message}`);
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
      const selected = await window.basketCut?.importDroppedVideo(file);
      if (selected) await createProjectForVideo(selected);
      else setToast("无法读取该视频，请确认文件仍在本地且有访问权限");
    } catch (error) {
      setToast(`无法读取视频：${(error as Error).message}`);
    }
  }

  function explainAnalysisStatus() {
    setToast(video ? "真实识别引擎尚未接入，当前不会生成模拟结果" : "请先导入篮球比赛视频");
  }

  function toggleClip(id: Clip["id"]) {
    setClips((items) => items.map((clip) => (clip.id === id ? { ...clip, selected: clip.reviewStatus === "false_positive" ? false : !clip.selected } : clip)));
  }

  function reviewFields(reviews: CandidateReview[], source: "automatic" | "manual-ball", eventTime: number) {
    const review = reviews.find((item) => item.source === source && Math.abs(item.eventTime - eventTime) < 0.15);
    return review ? { reviewStatus: review.status, reviewReason: review.reason } : {};
  }

  async function saveClipReview(clip: Clip, status: CandidateReviewStatus, reason?: string) {
    if (!video || (clip.source !== "automatic" && clip.source !== "manual-ball") || clip.eventTime === undefined) return;
    try {
      const useCorrection = includeBallCorrection && ballMark && Math.abs(ballMark.time - clip.eventTime) <= 2;
      const review = await window.basketCut?.saveCandidateReview({
        videoPath: video.path, eventTime: clip.eventTime, source: clip.source, status, reason,
        projectId: project?.id, candidateId: String(clip.id),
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
      void persistProject({ candidateReviews: nextReviews, clips: nextClips });
      setFalsePositiveClipId(null);
      setIncludeBallCorrection(false);
      setToast(status === "confirmed_goal" ? `${clip.name} 已确认为进球` : `${clip.name} 已记录为误报：${reviewReasonLabel(reason)}`);
    } catch (error) {
      setToast(`保存复核结果失败：${(error as Error).message}`);
    }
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

  function removeActiveClip() {
    if (!activeClip) return;
    const remaining = clips.filter((clip) => clip.id !== activeClip.id);
    setDeletedClips((items) => [...items.filter((clip) => clip.id !== activeClip.id), activeClip]);
    setClips(remaining);
    setActiveClipId(remaining[0]?.id ?? null);
    setToast(`${activeClip.name} 已移入回收区`);
  }

  function restoreDeletedClip(clipId?: Clip["id"]) {
    const clip = clipId === undefined ? deletedClips[deletedClips.length - 1] : deletedClips.find((item) => item.id === clipId);
    if (!clip) return;
    setDeletedClips((items) => items.filter((item) => item.id !== clip.id));
    setClips((items) => sortClips([...items.filter((item) => item.id !== clip.id), clip]));
    setActiveClipId(clip.id);
    setToast(`${clip.name} 已恢复`);
  }

  function restoreAllDeletedClips() {
    if (!deletedClips.length) return;
    setClips((items) => sortClips([...items, ...deletedClips.filter((deleted) => !items.some((item) => item.id === deleted.id))]));
    setDeletedClips([]);
    setRecycleOpen(false);
    setToast("回收区片段已全部恢复");
  }

  function updateVisibleSelection(mode: "all" | "invert") {
    const ids = new Set(visibleClips.map((clip) => clip.id));
    setClips((items) => items.map((clip) => ids.has(clip.id)
      ? { ...clip, selected: clip.reviewStatus === "false_positive" ? false : mode === "all" ? true : !clip.selected }
      : clip));
  }

  function restoreAiRange() {
    if (!activeClip || activeClip.aiStart === undefined || activeClip.aiDuration === undefined) return;
    setClips((items) => sortClips(items.map((clip) => clip.id === activeClip.id ? {
      ...clip,
      start: activeClip.aiStart as number,
      duration: activeClip.aiDuration as number,
      time: formatTime(activeClip.aiStart as number),
    } : clip)));
    seekVideo(activeClip.aiStart);
    setToast(`${activeClip.name} 已恢复 AI 推荐范围`);
  }

  function addManualClip() {
    if (!video) return;
    const start = Math.min(playheadSeconds, Math.max(0, video.duration - 0.2));
    const duration = Math.min(10, Math.max(0.2, video.duration - start));
    const clip: Clip = { id: Date.now(), name: `手动片段 ${clips.length + 1}`, start, time: formatTime(start), duration, confidence: "等待确认", selected: true, source: "manual" };
    setClips((items) => sortClips([...items, clip]));
    setActiveClipId(clip.id);
    setToast(`已添加 ${formatTime(start)} 开始的手动片段`);
  }

  function seekVideo(seconds: number) {
    if (!video) return;
    const next = Math.max(0, Math.min(video.duration, seconds));
    setPlayheadSeconds(next);
    if (videoRef.current) videoRef.current.currentTime = next;
  }

  function stepFrame(direction: -1 | 1) {
    if (!video) return;
    seekVideo(playheadSeconds + direction / Math.max(1, video.fps || 25));
  }

  function timeAtClientX(clientX: number) {
    if (!video || !timelineSurfaceRef.current) return 0;
    const rect = timelineSurfaceRef.current.getBoundingClientRect();
    return Math.max(0, Math.min(video.duration, ((clientX - rect.left) / rect.width) * video.duration));
  }

  function startTimelineDrag(event: ReactPointerEvent, kind: TimelineDrag["kind"], clip?: Clip) {
    if (!video || !timelineSurfaceRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    timelineSurfaceRef.current.setPointerCapture(event.pointerId);
    timelineDragRef.current = { kind, pointerId: event.pointerId, startX: event.clientX, clipId: clip?.id, initialStart: clip?.start, initialDuration: clip?.duration };
    if (clip) setActiveClipId(clip.id);
    if (kind === "playhead") seekVideo(timeAtClientX(event.clientX));
  }

  function handleTimelineMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = timelineDragRef.current;
    if (!drag || !video || !timelineSurfaceRef.current) return;
    if (drag.kind === "playhead") {
      seekVideo(timeAtClientX(event.clientX));
      return;
    }
    const rect = timelineSurfaceRef.current.getBoundingClientRect();
    const delta = ((event.clientX - drag.startX) / rect.width) * video.duration;
    setClips((items) => items.map((clip) => {
      if (clip.id !== drag.clipId) return clip;
      const initialStart = drag.initialStart ?? clip.start;
      const initialDuration = drag.initialDuration ?? clip.duration;
      let start = initialStart;
      let duration = initialDuration;
      if (drag.kind === "move") start = Math.max(0, Math.min(video.duration - initialDuration, initialStart + delta));
      if (drag.kind === "trim-start") {
        const end = initialStart + initialDuration;
        start = Math.max(0, Math.min(end - 0.2, initialStart + delta));
        duration = end - start;
      }
      if (drag.kind === "trim-end") duration = Math.max(0.2, Math.min(video.duration - initialStart, initialDuration + delta));
      return { ...clip, start: Number(start.toFixed(3)), duration: Number(duration.toFixed(3)), time: formatTime(start) };
    }));
  }

  function finishTimelineDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (timelineSurfaceRef.current?.hasPointerCapture(event.pointerId)) timelineSurfaceRef.current.releasePointerCapture(event.pointerId);
    timelineDragRef.current = null;
    setClips((items) => sortClips(items));
  }

  function adjustActiveClip(startDelta: number, endDelta: number) {
    if (!activeClip || !video) return;
    setClips((items) => sortClips(items.map((clip) => {
      if (clip.id !== activeClip.id) return clip;
      const nextStart = Math.max(0, Math.min(clip.start + startDelta, clip.start + clip.duration - 0.2));
      const currentEnd = clip.start + clip.duration;
      const nextEnd = Math.min(video.duration, Math.max(nextStart + 0.2, currentEnd + endDelta));
      return { ...clip, start: nextStart, time: formatTime(nextStart), duration: Number((nextEnd - nextStart).toFixed(3)) };
    })));
  }

  async function chooseExport() {
    const directory = await window.basketCut?.selectExportDirectory();
    if (directory) {
      setExportDirectory(directory);
      setToast(`导出目录：${directory}`);
    }
    return directory ?? null;
  }

  function buildExportRequest(overrides: Partial<Pick<ExportRequest, "quality" | "mode" | "includeAudio">> = {}, directory = exportDirectory): ExportRequest | null {
    if (!video || !project || !directory || !selectedClips.length) return null;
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

  async function prepareExport(overrides: Partial<Pick<ExportRequest, "quality" | "mode" | "includeAudio">> = {}, directory = exportDirectory) {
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
    const directory = exportDirectory ?? await chooseExport();
    if (!directory || !video) return;
    setExportConflictPolicy("rename");
    setExportDialogOpen(true);
    await prepareExport({}, directory);
  }

  async function exportVideo() {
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

  async function controlTask(action: "pause" | "resume" | "cancel" | "retry") {
    const bridge = window.basketCut;
    if (!bridge) return;
    try {
      const next = action === "pause" ? await bridge.pauseAnalysis()
        : action === "resume" ? await bridge.resumeAnalysis()
          : action === "retry" ? await bridge.retryAnalysis()
            : await bridge.cancelAnalysis();
      setAnalysis(next);
      setToast(action === "pause" ? "后台任务已真实暂停" : action === "resume" ? (next.recoveryRequired ? "正在从安全检查点恢复" : "后台任务已继续") : action === "retry" ? "任务已重新开始" : "任务已取消，已完成结果会保留");
    } catch (error) {
      setToast(`任务控制失败：${(error as Error).message}`);
    }
  }

  async function exportDiagnostics() {
    try {
      const filePath = await window.basketCut?.exportDiagnostics();
      if (filePath) setToast(`诊断记录已保存：${filePath}`);
    } catch (error) {
      setToast(`诊断记录导出失败：${(error as Error).message}`);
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
      {recycleOpen && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setRecycleOpen(false); }}>
        <section className="confirm-dialog recycle-dialog" role="dialog" aria-modal="true" aria-labelledby="recycle-title">
          <h2 id="recycle-title">片段回收区</h2>
          <p>删除只会移出当前剪辑，不会影响原视频。这里的片段会随项目自动保存。</p>
          <div className="recycle-list">
            {!deletedClips.length && <div className="recycle-empty">回收区暂无片段</div>}
            {deletedClips.slice().reverse().map((clip) => <div key={clip.id}><span><strong>{clip.name}</strong><small>{formatTime(clip.start)} · {clip.duration.toFixed(1)} 秒</small></span><button onClick={() => restoreDeletedClip(clip.id)}>恢复</button></div>)}
          </div>
          <div className="confirm-actions"><button onClick={() => setRecycleOpen(false)}>关闭</button><button disabled={!deletedClips.length} onClick={restoreAllDeletedClips}>全部恢复</button></div>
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
      {recentProjectsOpen && <div className="confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setRecentProjectsOpen(false); }}>
        <section className="confirm-dialog recent-projects-dialog" role="dialog" aria-modal="true" aria-labelledby="recent-projects-title">
          <div className="recent-projects-header"><div><span>本机项目</span><h2 id="recent-projects-title">最近项目</h2></div><button aria-label="关闭最近项目" onClick={() => setRecentProjectsOpen(false)}>×</button></div>
          {recentProjects.length ? <div className="recent-projects-list">{recentProjects.map((item) => <button key={item.id} className={project?.id === item.id ? "current" : ""} onClick={() => openRecentProject(item.id)}>
            <div><strong>{item.name}</strong><span>{item.videoName ?? "尚未关联视频"}</span></div>
            <div><span>{new Date(item.updatedAt).toLocaleString("zh-CN")}</span><em className={item.sourceStatus}>{item.sourceStatus === "missing" ? "原视频已移动" : item.sourceStatus === "available" ? "视频可用" : "空项目"}</em></div>
          </button>)}</div> : <div className="recent-projects-empty">还没有保存过的项目</div>}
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
              <div className="export-destination"><span>导出目录</span><strong>{exportDirectory}</strong><button disabled={exportPreparing} onClick={async () => { const directory = await chooseExport(); if (directory) void prepareExport({}, directory); }}>更换</button></div>
              {exportPreflight && <div className="export-file-plan"><span>输出文件</span><strong>{exportPreflight.proposedPaths[0]?.split("/").pop()}</strong>{exportPreflight.proposedPaths.length > 1 && <small>以及另外 {exportPreflight.proposedPaths.length - 1} 个文件</small>}</div>}
              {(exportPreflight?.conflicts.length ?? 0) > 0 && <div className="export-conflict"><strong>发现 {exportPreflight?.conflicts.length} 个同名文件</strong><p>请选择保留两份，或在新文件完整生成后覆盖旧文件。</p><div><button className={exportConflictPolicy === "rename" ? "selected" : ""} onClick={() => setExportConflictPolicy("rename")}>自动重命名</button><button className={exportConflictPolicy === "overwrite" ? "selected danger" : ""} onClick={() => setExportConflictPolicy("overwrite")}>覆盖已有文件</button></div></div>}
            </div>
          </div>
          <footer><span>{exportPreparing ? "正在检查视频和输出文件…" : "导出任务可在右侧任务中心暂停、取消或失败后重试"}</span><div><button onClick={() => setExportDialogOpen(false)}>取消</button><button className="primary" disabled={exportPreparing || !exportPreflight} onClick={exportVideo}>开始导出</button></div></footer>
        </section>
      </div>}
      {dragActive && <div className="drop-overlay"><div><span>↓</span><strong>松开以导入视频</strong><p>支持 MP4、MOV、M4V、AVI、MKV 和 WebM</p></div></div>}
      <header className="topbar">
        <div className="traffic-space" />
        <div className="brand"><span className="brand-mark">B</span><span>BasketCut</span></div>
        <div className="project-title"><strong>{project?.name ?? "新建篮球剪辑"}</strong><span>{sourceStatus === "missing" ? "原视频已移动" : video ? "项目已自动保存" : "尚未导入素材"}</span></div>
        <button className="top-chip recent-projects-button" onClick={showRecentProjects}>最近项目</button>
        <label className="top-select">性能模式
          <select value={performanceMode} onChange={(event) => setPerformanceMode(event.target.value as PerformanceMode)}>
            <option>节能</option><option>均衡</option><option>高性能</option>
          </select>
        </label>
          <div className="top-chip">后台任务 {analysis.status === "running" || analysis.status === "paused" ? 1 : 0}</div>
        {(regressionReviewQueue?.total ?? 0) > 0 && <button className="top-chip regression-entry" onClick={() => { const firstUnreviewed = regressionReviewQueue?.items.findIndex((item) => !item.reviewStatus) ?? -1; setRegressionReviewIndex(firstUnreviewed >= 0 ? firstUnreviewed : 0); setRegressionReviewOpen(true); }}>{regressionReviewQueue?.kind === "independent_temporal" ? "独立复核" : "误报复核"} {regressionReviewQueue?.reviewed ?? 0}/{regressionReviewQueue?.total}</button>}
        <button className="primary-button" disabled={!selectedClips.length} onClick={openExportDialog}>导出视频</button>
      </header>

      <div className={`workspace ${rightPanelCollapsed ? "right-collapsed" : ""}`}>
        <aside className="left-panel">
          <div className="section-title"><strong>项目素材</strong><button className="text-button" onClick={chooseVideo}>＋ 导入视频</button></div>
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
            <button className="source-remove" onClick={() => { setFilenameTooltip(null); setRemoveConfirmOpen(true); }} title="从项目中移除视频" aria-label={`移除视频 ${video.name}`}>×</button>
          </div> : project?.sourceVideo ? <div className="source-card source-missing">
            <div className="source-content"><div className="source-thumb"><span>!</span></div><div className="source-info"><strong>{project.sourceVideo.name}</strong><span>原视频已移动或改名</span><button onClick={chooseReplacementVideo}>重新定位视频</button></div></div>
          </div> : <button className="source-empty" onClick={chooseVideo}><span>＋</span><strong>导入篮球比赛视频</strong><small>MP4、MOV、M4V、AVI、MKV、WebM</small></button>}

          <div className={`detection-card ${regionEditing || ballMarkEditing ? "editing" : ""}`}>
            <div className="section-title"><strong>识别区域</strong><span>{!video ? "未开始" : regionEditing ? "设置中" : regionConfirmed ? "已确认" : hoopCandidates.length ? "选择候选" : "等待设置"}</span></div>
            <div><span>篮筐区域</span><span className={regionConfirmed ? "region-ready" : ""}>{!video ? "导入视频后设置" : regionConfirmed ? "已保存" : regionEditing ? "请确认或调整" : hoopCandidates.length ? `${hoopCandidates.length} 个候选待选择` : "待确认"}</span></div>
            <div><span>篮球标记</span><span className={ballMark ? "region-ready" : ""}>{!video ? "导入视频后设置" : ballMarkEditing ? "请点击或拖框" : ballTrackingResult ? `${ballTrackingResult.summary.trackedFrames} 帧轨迹` : ballMark ? `${formatTime(ballMark.time)} 已标记` : "未标记"}</span></div>
            {detectionResult && <><div><span>当前抽样帧</span><span>{nearestDetectionFrame?.detections.filter((item) => item.classKey === "sports_ball").length ?? 0} 个篮球候选 · {nearestDetectionFrame?.detections.filter((item) => item.classKey === "person").length ?? 0} 名球员</span></div><div><span>初筛候选轨迹</span><span className={detectionResult.summary.stableTrackCount > 0 ? "region-ready" : "detection-none"}>{detectionResult.summary.trackCount} 条候选 · {detectionResult.summary.stableTrackCount} 条稳定</span></div>{detectionResult.dense && <div><span>候选时段密集分析</span><span className={detectionResult.dense.summary.movingTrackCount > 0 ? "region-ready" : "detection-none"}>{detectionResult.dense.summary.sampledFrames} 帧 · {detectionResult.dense.summary.movingTrackCount} 条明显移动</span></div>}<div><span>穿筐事件</span><span className={(detectionResult.goalCandidates?.length ?? 0) > 0 ? "region-ready" : "detection-none"}>{detectionResult.goalCandidates?.length ?? 0} 个待确认</span></div><div><span>视觉时序影子评分</span><span>{(detectionResult.goalCandidates ?? []).filter((candidate) => candidate.visualVerifier?.decision === "likely_goal").length}/{detectionResult.goalCandidates?.length ?? 0} 倾向进球 · 不自动过滤</span></div><div><span>{detectionResult.summary.sampledFrames} 帧累计框次数</span><span className={detectionResult.summary.ballDetections > 0 ? "region-ready" : "detection-none"}>{detectionResult.summary.ballDetections} 次篮球 · {detectionResult.summary.personDetections} 次球员</span></div></>}
            {video && <div className="region-actions">
              {regionEditing ? <><button onClick={cancelRegionEdit}>取消</button><button className="primary" disabled={!hoopRegion || hoopRegion.width < 0.02 || hoopRegion.height < 0.02} onClick={confirmRegion}>确认区域</button></> : regionConfirmed ? <><button className="primary" onClick={beginRegionEdit}>重新框选</button><button onClick={clearRegion}>清除</button></> : <><button className="auto-hoop" disabled={analysis.status === "running" || analysis.status === "paused"} onClick={startAutoHoopLocation}>自动定位</button><button className="primary" onClick={beginRegionEdit}>手动框选</button></>}
            </div>}
            {video && regionConfirmed && <div className="ball-mark-actions">
              {ballMarkEditing ? <><button onClick={cancelBallMarkEdit}>取消</button><button className="ball-primary" disabled={!ballMark || ballMark.width < 0.008 || ballMark.height < 0.008} onClick={confirmBallMark}>确认并跟踪</button></> : <><button className="ball-primary" onClick={beginBallMarkEdit}>{ballMark ? "重新标记篮球" : "标记篮球"}</button>{ballMark && <button onClick={clearBallMark}>清除</button>}</>}
            </div>}
          </div>

          <div className="section-title clips-heading"><strong>进球候选</strong><span className="count-badge">{clips.length} 个</span></div>
          {reviewableClips.length > 0 && <div className="review-summary"><span>待复核 {reviewableClips.length - confirmedClipCount - falsePositiveClipCount}</span><span className="confirmed">确认 {confirmedClipCount}</span><span className="false-positive">误报 {falsePositiveClipCount}</span></div>}
          <div className="candidate-toolbar">
            <select aria-label="筛选进球候选" value={clipFilter} onChange={(event) => setClipFilter(event.target.value as ClipFilter)}><option value="all">全部</option><option value="pending">待确认</option><option value="confirmed">已确认</option><option value="false-positive">误报</option><option value="selected">已选择</option></select>
            <button disabled={!visibleClips.length} onClick={() => updateVisibleSelection("all")}>全选</button>
            <button disabled={!visibleClips.length} onClick={() => updateVisibleSelection("invert")}>反选</button>
            <button className={deletedClips.length ? "has-items" : ""} onClick={() => setRecycleOpen(true)}>回收区 {deletedClips.length}</button>
          </div>
          <div className="clip-list">
            {!clips.length && <div className="empty-list"><strong>暂无进球片段</strong><span>{video ? "完成真实分析后，候选片段会显示在这里" : "请先导入完整比赛视频"}</span></div>}
            {clips.length > 0 && !visibleClips.length && <div className="empty-list compact"><strong>当前筛选没有候选</strong><span>可切换筛选条件查看其他片段</span></div>}
            {visibleClips.map((clip) => (
              <div key={clip.id} role="button" tabIndex={0} className={`clip-card ${activeClipId === clip.id ? "active" : ""} ${clip.reviewStatus ?? "pending-review"}`} onClick={() => { setActiveClipId(clip.id); seekVideo(clip.eventTime ?? clip.start); }} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setActiveClipId(clip.id); seekVideo(clip.eventTime ?? clip.start); } }}>
                <div className="clip-thumb">{clipThumbnails[String(clip.id)] && <img src={clipThumbnails[String(clip.id)]} alt={`${clip.name} 缩略图`} />}<i /></div>
                <div className="clip-copy"><strong>{clip.name}</strong><span>{clip.time} · {clip.duration} 秒</span><em className={clip.reviewStatus === "false_positive" ? "false-positive" : clip.confidence === "等待确认" ? "warning" : ""}>{clip.reviewStatus === "confirmed_goal" ? "已确认进球" : clip.reviewStatus === "false_positive" ? `误报 · ${reviewReasonLabel(clip.reviewReason)}` : clip.confidence}</em>{clip.eventTime !== undefined && visualScores.get(Number(clip.eventTime).toFixed(3))?.score !== null && visualScores.get(Number(clip.eventTime).toFixed(3))?.score !== undefined && <small className="visual-shadow-score">视觉影子分 {Math.round((visualScores.get(Number(clip.eventTime).toFixed(3))?.score ?? 0) * 100)}% · 仅供复核</small>}</div>
                <span className={`checkbox ${clip.selected ? "checked" : ""}`} onClick={(event) => { event.stopPropagation(); toggleClip(clip.id); }}>{clip.selected ? "✓" : ""}</span>
                {(clip.source === "automatic" || clip.source === "manual-ball") && <div className="clip-review-actions"><button className={clip.reviewStatus === "confirmed_goal" ? "selected" : ""} onClick={(event) => { event.stopPropagation(); void saveClipReview(clip, "confirmed_goal"); }}>✓ 确认进球</button><button className={clip.reviewStatus === "false_positive" ? "selected false" : ""} onClick={(event) => { event.stopPropagation(); setFalsePositiveClipId(clip.id); }}>× 标记误报</button></div>}
              </div>
            ))}
          </div>
          <button className="outline-button full" disabled={!video} onClick={addManualClip}>＋ 手动添加进球片段</button>
        </aside>

        <main className="main-panel">
          <div className="viewer-heading"><strong>原视频预览</strong><span>画面比例 16:9 · 100%</span></div>
          <div ref={videoViewerRef} className={`video-viewer ${!video ? "empty" : ""} ${regionEditing ? "selecting-region" : ""} ${ballMarkEditing ? "marking-ball" : ""}`}>
            {video ? <video ref={videoRef} key={video.previewUrl} src={video.previewUrl} controls preload="metadata" onTimeUpdate={(event) => setPlayheadSeconds(event.currentTarget.currentTime)} onLoadedMetadata={(event) => { const restoredTime = Math.min(playheadSeconds, event.currentTarget.duration || video.duration); event.currentTarget.currentTime = restoredTime; setPlayheadSeconds(restoredTime); }} /> : <div className="viewer-empty"><span>▶</span><strong>{project?.sourceVideo ? "原视频暂时不可用" : "还没有导入视频"}</strong><p>{project?.sourceVideo ? "请在左侧素材卡重新定位原视频" : "选择一段完整篮球录像，开始创建进球剪辑"}</p>{!project?.sourceVideo && <button onClick={chooseVideo}>选择视频文件</button>}</div>}
            {video && videoContentBox && <div
              ref={regionSurfaceRef}
              className={`region-selection-layer ${regionEditing || ballMarkEditing ? "active" : ""} ${hoopCandidates.length ? "showing-hoop-candidates" : ""}`}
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
              {hoopRegion && <div className={`selected-hoop-region ${regionConfirmed ? "confirmed" : ""}`} style={{ left: `${hoopRegion.x * 100}%`, top: `${hoopRegion.y * 100}%`, width: `${hoopRegion.width * 100}%`, height: `${hoopRegion.height * 100}%` }}><span>{regionConfirmed ? "篮筐区域 · 已确认" : "篮筐区域"}</span></div>}
              {ballMark && (ballMarkEditing || Math.abs(playheadSeconds - ballMark.time) <= 0.3) && <div className={`selected-ball-mark ${ballMarkEditing ? "editing" : "confirmed"}`} style={{ left: `${ballMark.x * 100}%`, top: `${ballMark.y * 100}%`, width: `${ballMark.width * 100}%`, height: `${ballMark.height * 100}%` }}><span>{ballMarkEditing ? "篮球标记" : "篮球 · 已确认"}</span></div>}
              {ballMarkEditing && ballCursor && <canvas ref={magnifierCanvasRef} width="112" height="112" className="ball-magnifier" style={{ left: `${ballCursor.x * 100}%`, top: `${ballCursor.y * 100}%` }} />}
            </div>}
          </div>

          <div className="viewer-tools">
            <div><button className="tool active" disabled={!video}>原视频</button><button className="tool" disabled={!clips.length}>仅预览片段</button><button className="tool" disabled={!video} onClick={() => stepFrame(-1)}>逐帧 ‹</button><button className="tool" disabled={!video} onClick={() => stepFrame(1)}>逐帧 ›</button><button className={`tool ${ballMarkEditing ? "active" : ""}`} disabled={!video || !regionConfirmed} onClick={beginBallMarkEdit}>标记篮球</button></div>
            <div><button className="tool" disabled={!deletedClips.length} onClick={() => restoreDeletedClip()}>撤销删除</button><button className="tool" disabled={!activeClip || activeClip.aiStart === undefined || activeClip.aiDuration === undefined} onClick={restoreAiRange}>恢复 AI 范围</button></div>
          </div>

          <section className="timeline-section">
            <div className="section-title"><strong>简化时间轴</strong><div className="timeline-heading-actions"><span>已选 {selectedClips.length} 个片段 · 成片约 {Math.round(selectedDuration)} 秒</span><div className="zoom-controls"><button disabled={timelineZoom === 1} onClick={() => setTimelineZoom((value) => Math.max(1, value / 2))}>−</button><b>{timelineZoom}×</b><button disabled={timelineZoom === 4} onClick={() => setTimelineZoom((value) => Math.min(4, value * 2))}>＋</button></div></div></div>
            <div className="timeline-ruler"><div className="timeline-ruler-content" style={{ width: `${timelineZoom * 100}%`, transform: `translateX(-${timelineScrollLeft}px)` }}>{timelineTicks.map((tick, index) => <span key={index}>{video ? formatTime(tick) : "--:--"}</span>)}</div></div>
            <div className="timeline-box">
              <div className="track-labels"><span>视频</span></div>
              <div ref={timelineScrollRef} className="tracks" onScroll={(event) => setTimelineScrollLeft(event.currentTarget.scrollLeft)}>
                <div
                  ref={timelineSurfaceRef}
                  className={`timeline-content ${timelineDragRef.current ? "dragging" : ""}`}
                  style={{ width: `${timelineZoom * 100}%` }}
                  onPointerDown={(event) => startTimelineDrag(event, "playhead")}
                  onPointerMove={handleTimelineMove}
                  onPointerUp={finishTimelineDrag}
                  onPointerCancel={finishTimelineDrag}
                >
                  {clips.map((clip) => <div
                    key={clip.id}
                    className={`timeline-clip ${clip.id === activeClipId ? "selected" : ""}`}
                    style={{ left: `${(clip.start / Math.max(video?.duration || 1, 0.001)) * 100}%`, width: `${(clip.duration / Math.max(video?.duration || 1, 0.001)) * 100}%` }}
                    role="button"
                    tabIndex={0}
                    aria-label={`${clip.name}，开始 ${formatTime(clip.start)}，时长 ${clip.duration.toFixed(1)} 秒`}
                    onPointerDown={(event) => startTimelineDrag(event, "move", clip)}
                  ><button className="trim-handle left" aria-label="调整片段开始时间" onPointerDown={(event) => startTimelineDrag(event, "trim-start", clip)} /><span>{clip.name}</span><button className="trim-handle right" aria-label="调整片段结束时间" onPointerDown={(event) => startTimelineDrag(event, "trim-end", clip)} /></div>)}
                  {video && <button className="playhead" aria-label={`播放位置 ${formatTime(playheadSeconds)}`} style={{ left: `${(playheadSeconds / Math.max(video.duration, 0.001)) * 100}%` }} onPointerDown={(event) => startTimelineDrag(event, "playhead")} />}
                  {!clips.length && <div className="timeline-empty">{video ? "点击时间轴定位；添加片段后可拖动调整" : "导入视频后，时间轴会显示在这里"}</div>}
                </div>
              </div>
            </div>
          </section>
        </main>

        <button
          className="right-panel-handle"
          aria-label={rightPanelCollapsed ? "展开右侧面板" : "收起右侧面板"}
          aria-expanded={!rightPanelCollapsed}
          title={rightPanelCollapsed ? "展开右侧面板" : "收起右侧面板"}
          onClick={() => setRightPanelCollapsed((value) => !value)}
        >{rightPanelCollapsed ? "‹" : "›"}</button>

        <aside className={`right-panel ${rightPanelCollapsed ? "collapsed" : ""}`}>
          {!rightPanelCollapsed && <>
          <section className="task-center">
            <div className="section-title"><strong>任务执行中心</strong><span className={`task-status ${analysis.status}`}>{statusLabel(analysis.status)}</span></div>
            <div className="task-content"><h3>{analysis.step.label}</h3>
            <p>{analysis.message}</p>
            <div className="progress"><i style={{ width: `${analysis.progress}%` }} /></div>
            <div className="progress-meta">
              <span>{Math.round(analysis.progress)}%</span>
              <span>{analysis.processingSpeed ? `${analysis.processingSpeed.toFixed(1)}x` : statusLabel(analysis.status)}</span>
              <span>{analysis.status === "running" && analysis.estimatedRemainingSeconds ? `约剩 ${formatTime(analysis.estimatedRemainingSeconds)}` : analysis.performanceMode || statusLabel(analysis.status)}</span>
            </div>
            {analysis.steps.length > 0 && <div className="steps">
              {analysis.steps.map((step, index) => (
                <div key={step.id} className={`step ${index < currentStepIndex || (analysis.status === "completed" && index === currentStepIndex) ? "done" : index === currentStepIndex ? "current" : "pending"}`}>
                  <i>{index < currentStepIndex || (analysis.status === "completed" && index === currentStepIndex) ? "✓" : index + 1}</i><div><strong>{step.label.replace("正在", "")}</strong><span>{step.detail}</span></div>
                </div>
              ))}
            </div>}
            <div className="task-actions">
              {analysis.status === "running" ? <><button className="outline-button" onClick={() => controlTask("pause")}>暂停任务</button><button className="outline-button danger" onClick={() => controlTask("cancel")}>取消任务</button></>
                : analysis.status === "paused" ? <><button className="outline-button" onClick={() => controlTask("resume")}>{analysis.recoveryRequired ? "从安全点继续" : "继续任务"}</button><button className="outline-button danger" onClick={() => controlTask("cancel")}>取消任务</button></>
                  : analysis.retryable ? <><button className="outline-button" onClick={() => controlTask("retry")}>重试任务</button><button className="outline-button" disabled={!video} onClick={regionConfirmed ? startLocalDetection : beginRegionEdit}>开始新检测</button></>
                    : <button className="outline-button" disabled={!video} onClick={regionConfirmed ? startLocalDetection : beginRegionEdit}>{regionConfirmed ? (detectionResult ? "重新运行本地检测" : "开始本地检测验证") : "先设置篮筐区域"}</button>}
            </div></div>
          </section>

          <section className="resource-section">
            <div className="section-title"><strong>电脑资源</strong><span>每 2 秒刷新</span></div>
            <div className="resource-grid">
              <ResourceCard label="CPU · 本应用" value={`${resources.cpuPercent}%`} percent={Math.min(resources.cpuPercent, 100)} color="orange" />
              <ResourceCard label="GPU" value={resources.gpuAcceleration ? "已加速" : "系统管理"} percent={resources.gpuAcceleration ? 61 : 12} color="blue" />
              <ResourceCard label="应用内存" value={`${resources.appMemoryGB} GB`} percent={Math.min(resources.systemMemoryPercent, 100)} color="purple" />
              <ResourceCard label="可用内存" value={`${resources.freeMemoryGB} GB`} percent={Math.max(8, 100 - resources.systemMemoryPercent)} color="green" />
              <ResourceCard label="磁盘可用" value={resources.diskFreeGB ? `${resources.diskFreeGB} GB` : "读取中"} percent={Math.min(100, resources.diskFreeGB * 2)} color="blue" />
              <ResourceCard label="处理速度" value={resources.processingSpeed ? `${resources.processingSpeed.toFixed(1)}x` : "待任务"} percent={Math.min(100, resources.processingSpeed * 6)} color="orange" />
            </div>
            <p className={`gpu-note resource-pressure ${resources.pressureLevel}`}>{resources.pressureLevel === "normal" ? `${resources.gpuLabel}；资源状态正常。macOS 不保证提供精确的进程级 GPU 百分比。` : `资源保护：${resources.pressureReasons.join("；")}。${resources.pressureLevel === "critical" ? "运行中的任务会安全暂停。" : "新任务会自动降档，运行中的任务会降低优先级。"}`}</p>
            <button className="outline-button full" onClick={exportDiagnostics}>导出诊断记录</button>
          </section>

          {activeClip && <section className="clip-editor">
            <div className="section-title"><strong>调整 {activeClip.name}</strong><span className="orange-text">{activeClip.duration} 秒</span></div>
            <div className="time-inputs"><label>开始时间<strong>{formatTime(activeClip.start)}</strong></label><label>结束时间<strong>{formatTime(activeClip.start + activeClip.duration)}</strong></label></div>
            <div className="nudge-row"><button onClick={() => adjustActiveClip(-1, 0)}>前扩 1 秒</button><button onClick={() => adjustActiveClip(0, 1)}>后扩 1 秒</button><button onClick={() => adjustActiveClip(0, -1)}>缩短 1 秒</button></div>
            <button className="delete-button" onClick={removeActiveClip}>删除当前片段</button>
          </section>}

          <label className="export-quality"><span>导出质量</span><select value={exportQuality} onChange={(event) => setExportQuality(event.target.value)}><option value="original">原画</option><option value="1080p">1080p</option><option value="720p">720p</option><option value="540p">540p 小文件</option></select></label>
          <label className="export-quality"><span>导出方式</span><select value={exportMode} onChange={(event) => setExportMode(event.target.value as "combined" | "individual")}><option value="combined">合并成片</option><option value="individual">分别导出</option></select></label>
          <button className="export-directory" onClick={chooseExport}><span>导出目录</span><strong>{exportDirectory ?? "点击选择目录"}</strong></button>
          <p className="background-note">关闭窗口后，分析和导出任务仍会在后台继续运行。</p>
          </>}
        </aside>
      </div>
    </div>
  );
}

function ResourceCard({ label, value, percent, color }: { label: string; value: string; percent: number; color: string }) {
  return <div className="resource-card"><span>{label}</span><strong>{value}</strong><div><i className={color} style={{ width: `${percent}%` }} /></div></div>;
}

export default App;
