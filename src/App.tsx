import { useEffect, useRef, useState } from "react";
import type { DragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import type { AnalysisState, AnalysisStatus, BallMark, BallTrackingResult, DetectionResult, ResourceStats, VideoFile } from "./types";

type Clip = {
  id: number;
  name: string;
  start: number;
  time: string;
  duration: number;
  confidence: "高可信进球" | "等待确认";
  selected: boolean;
  source?: "manual" | "automatic" | "manual-ball";
};

type TimelineDrag = {
  kind: "playhead" | "move" | "trim-start" | "trim-end";
  pointerId: number;
  startX: number;
  clipId?: number;
  initialStart?: number;
  initialDuration?: number;
};

type HoopRegion = { x: number; y: number; width: number; height: number };
type RegionDrag = { pointerId: number; startX: number; startY: number };
type BallMarkDrag = { pointerId: number; startX: number; startY: number; currentX: number; currentY: number };
type VideoContentBox = { left: number; top: number; width: number; height: number };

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
  gpuAcceleration: false,
  gpuLabel: "读取中",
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

function App() {
  const [video, setVideo] = useState<VideoFile | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisState>(idleAnalysis);
  const [resources, setResources] = useState<ResourceStats>(idleResources);
  const [clips, setClips] = useState<Clip[]>([]);
  const [activeClipId, setActiveClipId] = useState(0);
  const [performanceMode, setPerformanceMode] = useState("均衡");
  const [exportQuality, setExportQuality] = useState("720p");
  const [exportDirectory, setExportDirectory] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [playheadSeconds, setPlayheadSeconds] = useState(0);
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [timelineScrollLeft, setTimelineScrollLeft] = useState(0);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [filenameTooltip, setFilenameTooltip] = useState<{ text: string; left: number; top: number } | null>(null);
  const [hoopRegion, setHoopRegion] = useState<HoopRegion | null>(null);
  const [regionEditing, setRegionEditing] = useState(false);
  const [regionConfirmed, setRegionConfirmed] = useState(false);
  const [videoContentBox, setVideoContentBox] = useState<VideoContentBox | null>(null);
  const [detectionResult, setDetectionResult] = useState<DetectionResult | null>(null);
  const [ballMark, setBallMark] = useState<BallMark | null>(null);
  const [ballMarkEditing, setBallMarkEditing] = useState(false);
  const [ballTrackingResult, setBallTrackingResult] = useState<BallTrackingResult | null>(null);
  const [ballCursor, setBallCursor] = useState<{ x: number; y: number } | null>(null);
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

  useEffect(() => {
    const bridge = window.basketCut;
    if (!bridge) return;
    bridge.getAnalysisState().then(setAnalysis);
    const unsubscribe = bridge.onAnalysisProgress(setAnalysis);
    const timer = window.setInterval(() => bridge.getResourceStats().then(setResources), 2000);
    bridge.getResourceStats().then(setResources);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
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
  const currentStepIndex = analysis.stepIndex;
  const nearestCoarseFrame = detectionResult?.frames.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, detectionResult.frames[0]);
  const nearestDenseFrame = detectionResult?.dense?.frames.reduce((nearest, frame) => Math.abs(frame.time - playheadSeconds) < Math.abs(nearest.time - playheadSeconds) ? frame : nearest, detectionResult.dense?.frames[0]);
  const goalTrackIds = new Set(detectionResult?.goalCandidates?.map((candidate) => candidate.trackId) ?? []);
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

  function applyVideo(selected: VideoFile) {
    setVideo(selected);
    setClips([]);
    setActiveClipId(0);
    setAnalysis(idleAnalysis);
    setPlayheadSeconds(0);
    setTimelineZoom(1);
    setTimelineScrollLeft(0);
    setHoopRegion(null);
    setRegionEditing(false);
    setRegionConfirmed(false);
    setDetectionResult(null);
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallCursor(null);
    setToast(`已读取 ${selected.name}，正在准备兼容预览`);
    window.basketCut?.prepareVideoPreview(selected).then((prepared) => {
      setVideo((current) => current?.path === prepared.path ? prepared : current);
      setToast(prepared.previewPath === prepared.path ? "视频可以直接预览" : "兼容预览已经准备完成");
    }).catch((error: Error) => setToast(`预览准备失败：${error.message}`));
  }

  async function chooseVideo() {
    try {
      const selected = await window.basketCut?.selectVideo();
      if (selected) applyVideo(selected);
    } catch (error) {
      setToast(`无法读取视频：${(error as Error).message}`);
    }
  }

  function removeVideo() {
    videoRef.current?.pause();
    if (analysis.status === "running" || analysis.status === "paused") void window.basketCut?.cancelAnalysis();
    setVideo(null);
    setClips([]);
    setActiveClipId(0);
    setAnalysis(idleAnalysis);
    setPlayheadSeconds(0);
    setTimelineZoom(1);
    setTimelineScrollLeft(0);
    setRemoveConfirmOpen(false);
    setFilenameTooltip(null);
    setHoopRegion(null);
    setRegionEditing(false);
    setRegionConfirmed(false);
    setDetectionResult(null);
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallCursor(null);
    setToast("视频已从当前项目移除，电脑里的原文件没有被删除");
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
    setRegionConfirmed(true);
    regionBeforeEditRef.current = hoopRegion;
    setToast("篮筐区域已确认，可以继续接入进球识别");
  }

  function clearRegion() {
    setHoopRegion(null);
    setRegionEditing(false);
    setRegionConfirmed(false);
    regionBeforeEditRef.current = null;
    setToast("已清除篮筐区域");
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
      const result = await window.basketCut?.trackMarkedBall(video, hoopRegion, ballMark);
      if (!result) return;
      setBallTrackingResult(result);
      const trackedClips: Clip[] = result.goalCandidates.map((candidate, index) => ({
        id: Date.now() + index,
        name: `手动篮球候选 ${index + 1}`,
        start: candidate.start,
        time: formatTime(candidate.start),
        duration: candidate.duration,
        confidence: "等待确认",
        selected: true,
        source: "manual-ball",
      }));
      setClips((items) => [...items.filter((clip) => clip.source !== "manual-ball"), ...trackedClips]);
      if (trackedClips[0]) setActiveClipId(trackedClips[0].id);
      setToast(result.goalCandidates.length
        ? `已跟踪 ${result.summary.trackedFrames} 帧，并生成 ${result.goalCandidates.length} 个待确认片段`
        : `已跟踪 ${result.summary.trackedFrames} 帧，但暂未形成完整穿筐轨迹`);
    } catch (error) {
      setToast(`篮球跟踪失败：${(error as Error).message}`);
    }
  }

  function clearBallMark() {
    setBallMark(null);
    setBallMarkEditing(false);
    setBallTrackingResult(null);
    setBallCursor(null);
    ballMarkBeforeEditRef.current = null;
    setClips((items) => items.filter((clip) => clip.source !== "manual-ball"));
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
      const result = await window.basketCut?.runLocalDetection(video, hoopRegion);
      if (!result) return;
      setDetectionResult(result);
      const automaticClips: Clip[] = (result.goalCandidates ?? []).map((candidate, index) => ({
        id: Date.now() + index,
        name: `进球候选 ${index + 1}`,
        start: candidate.start,
        time: formatTime(candidate.start),
        duration: candidate.duration,
        confidence: "等待确认",
        selected: true,
        source: "automatic",
      }));
      setClips((items) => [...items.filter((clip) => clip.source !== "automatic"), ...automaticClips]);
      if (automaticClips[0]) setActiveClipId(automaticClips[0].id);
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
      if (selected) applyVideo(selected);
      else setToast("无法读取该视频，请确认文件仍在本地且有访问权限");
    } catch (error) {
      setToast(`无法读取视频：${(error as Error).message}`);
    }
  }

  function explainAnalysisStatus() {
    setToast(video ? "真实识别引擎尚未接入，当前不会生成模拟结果" : "请先导入篮球比赛视频");
  }

  function toggleClip(id: number) {
    setClips((items) => items.map((clip) => (clip.id === id ? { ...clip, selected: !clip.selected } : clip)));
  }

  function removeActiveClip() {
    if (!activeClip) return;
    setClips((items) => items.filter((clip) => clip.id !== activeClip.id));
    setActiveClipId(clips.find((clip) => clip.id !== activeClip.id)?.id ?? 0);
    setToast(`${activeClip.name} 已移入回收区`);
  }

  function addManualClip() {
    if (!video) return;
    const start = Math.min(playheadSeconds, Math.max(0, video.duration - 0.2));
    const duration = Math.min(10, Math.max(0.2, video.duration - start));
    const clip: Clip = { id: Date.now(), name: `手动片段 ${clips.length + 1}`, start, time: formatTime(start), duration, confidence: "等待确认", selected: true, source: "manual" };
    setClips((items) => [...items, clip]);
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
  }

  function adjustActiveClip(startDelta: number, endDelta: number) {
    if (!activeClip || !video) return;
    setClips((items) => items.map((clip) => {
      if (clip.id !== activeClip.id) return clip;
      const nextStart = Math.max(0, Math.min(clip.start + startDelta, clip.start + clip.duration - 0.2));
      const currentEnd = clip.start + clip.duration;
      const nextEnd = Math.min(video.duration, Math.max(nextStart + 0.2, currentEnd + endDelta));
      return { ...clip, start: nextStart, time: formatTime(nextStart), duration: Number((nextEnd - nextStart).toFixed(3)) };
    }));
  }

  async function chooseExport() {
    const directory = await window.basketCut?.selectExportDirectory();
    if (directory) {
      setExportDirectory(directory);
      setToast(`导出目录：${directory}`);
    }
  }

  async function exportVideo() {
    if (!selectedClips.length) {
      setToast("当前没有可导出的真实片段");
      return;
    }
    if (!exportDirectory) {
      await chooseExport();
      return;
    }
    if (!video) return;
    try {
      const result = await window.basketCut?.exportClips({
        sourcePath: video.path,
        clips: selectedClips.map((clip) => ({ start: clip.start, duration: clip.duration })),
        outputDirectory: exportDirectory,
        quality: exportQuality,
        hasAudio: Boolean(video.audioCodec),
      });
      if (result) setToast(`导出完成：${result.outputPath}`);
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
      {dragActive && <div className="drop-overlay"><div><span>↓</span><strong>松开以导入视频</strong><p>支持 MP4、MOV、M4V、AVI、MKV 和 WebM</p></div></div>}
      <header className="topbar">
        <div className="traffic-space" />
        <div className="brand"><span className="brand-mark">B</span><span>BasketCut</span></div>
        <div className="project-title"><strong>{video ? video.name.replace(/\.[^.]+$/, "") : "新建篮球剪辑"}</strong><span>{video ? "素材已导入" : "尚未导入素材"}</span></div>
        <label className="top-select">性能模式
          <select value={performanceMode} onChange={(event) => setPerformanceMode(event.target.value)}>
            <option>节能</option><option>均衡</option><option>高性能</option>
          </select>
        </label>
          <div className="top-chip">后台任务 {analysis.status === "running" ? 1 : 0}</div>
        <button className="primary-button" disabled={!selectedClips.length} onClick={exportVideo}>导出成片</button>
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
          </div> : <button className="source-empty" onClick={chooseVideo}><span>＋</span><strong>导入篮球比赛视频</strong><small>MP4、MOV、M4V、AVI、MKV、WebM</small></button>}

          <div className={`detection-card ${regionEditing || ballMarkEditing ? "editing" : ""}`}>
            <div className="section-title"><strong>识别区域</strong><span>{!video ? "未开始" : regionEditing ? "设置中" : regionConfirmed ? "已确认" : "等待设置"}</span></div>
            <div><span>篮筐区域</span><span className={regionConfirmed ? "region-ready" : ""}>{!video ? "导入视频后设置" : regionConfirmed ? "已保存" : regionEditing ? "请在画面拖框" : "待确认"}</span></div>
            <div><span>篮球标记</span><span className={ballMark ? "region-ready" : ""}>{!video ? "导入视频后设置" : ballMarkEditing ? "请点击或拖框" : ballTrackingResult ? `${ballTrackingResult.summary.trackedFrames} 帧轨迹` : ballMark ? `${formatTime(ballMark.time)} 已标记` : "未标记"}</span></div>
            {detectionResult && <><div><span>当前抽样帧</span><span>{nearestDetectionFrame?.detections.filter((item) => item.classKey === "sports_ball").length ?? 0} 个篮球候选 · {nearestDetectionFrame?.detections.filter((item) => item.classKey === "person").length ?? 0} 名球员</span></div><div><span>初筛候选轨迹</span><span className={detectionResult.summary.stableTrackCount > 0 ? "region-ready" : "detection-none"}>{detectionResult.summary.trackCount} 条候选 · {detectionResult.summary.stableTrackCount} 条稳定</span></div>{detectionResult.dense && <div><span>候选时段密集分析</span><span className={detectionResult.dense.summary.movingTrackCount > 0 ? "region-ready" : "detection-none"}>{detectionResult.dense.summary.sampledFrames} 帧 · {detectionResult.dense.summary.movingTrackCount} 条明显移动</span></div>}<div><span>穿筐事件</span><span className={(detectionResult.goalCandidates?.length ?? 0) > 0 ? "region-ready" : "detection-none"}>{detectionResult.goalCandidates?.length ?? 0} 个待确认</span></div><div><span>{detectionResult.summary.sampledFrames} 帧累计框次数</span><span className={detectionResult.summary.ballDetections > 0 ? "region-ready" : "detection-none"}>{detectionResult.summary.ballDetections} 次篮球 · {detectionResult.summary.personDetections} 次球员</span></div></>}
            {video && <div className="region-actions">
              {regionEditing ? <><button onClick={cancelRegionEdit}>取消</button><button className="primary" disabled={!hoopRegion || hoopRegion.width < 0.02 || hoopRegion.height < 0.02} onClick={confirmRegion}>确认区域</button></> : <><button className="primary" onClick={beginRegionEdit}>{regionConfirmed ? "重新框选" : "设置篮筐区域"}</button>{regionConfirmed && <button onClick={clearRegion}>清除</button>}</>}
            </div>}
            {video && regionConfirmed && <div className="ball-mark-actions">
              {ballMarkEditing ? <><button onClick={cancelBallMarkEdit}>取消</button><button className="ball-primary" disabled={!ballMark || ballMark.width < 0.008 || ballMark.height < 0.008} onClick={confirmBallMark}>确认并跟踪</button></> : <><button className="ball-primary" onClick={beginBallMarkEdit}>{ballMark ? "重新标记篮球" : "标记篮球"}</button>{ballMark && <button onClick={clearBallMark}>清除</button>}</>}
            </div>}
          </div>

          <div className="section-title clips-heading"><strong>进球候选</strong><span className="count-badge">{clips.length} 个</span></div>
          <div className="clip-list">
            {!clips.length && <div className="empty-list"><strong>暂无进球片段</strong><span>{video ? "完成真实分析后，候选片段会显示在这里" : "请先导入完整比赛视频"}</span></div>}
            {clips.map((clip) => (
              <button key={clip.id} className={`clip-card ${activeClipId === clip.id ? "active" : ""}`} onClick={() => setActiveClipId(clip.id)}>
                <div className="clip-thumb"><i /></div>
                <div className="clip-copy"><strong>{clip.name}</strong><span>{clip.time} · {clip.duration} 秒</span><em className={clip.confidence === "等待确认" ? "warning" : ""}>{clip.confidence}</em></div>
                <span className={`checkbox ${clip.selected ? "checked" : ""}`} onClick={(event) => { event.stopPropagation(); toggleClip(clip.id); }}>{clip.selected ? "✓" : ""}</span>
              </button>
            ))}
          </div>
          <button className="outline-button full" disabled={!video} onClick={addManualClip}>＋ 手动添加进球片段</button>
        </aside>

        <main className="main-panel">
          <div className="viewer-heading"><strong>原视频预览</strong><span>画面比例 16:9 · 100%</span></div>
          <div ref={videoViewerRef} className={`video-viewer ${!video ? "empty" : ""} ${regionEditing ? "selecting-region" : ""} ${ballMarkEditing ? "marking-ball" : ""}`}>
            {video ? <video ref={videoRef} key={video.previewUrl} src={video.previewUrl} controls preload="metadata" onTimeUpdate={(event) => setPlayheadSeconds(event.currentTarget.currentTime)} onLoadedMetadata={(event) => setPlayheadSeconds(event.currentTarget.currentTime)} /> : <div className="viewer-empty"><span>▶</span><strong>还没有导入视频</strong><p>选择一段完整篮球录像，开始创建进球剪辑</p><button onClick={chooseVideo}>选择视频文件</button></div>}
            {video && videoContentBox && <div
              ref={regionSurfaceRef}
              className={`region-selection-layer ${regionEditing || ballMarkEditing ? "active" : ""}`}
              style={{ left: videoContentBox.left, top: videoContentBox.top, width: videoContentBox.width, height: videoContentBox.height }}
              onPointerDown={startOverlayDrag}
              onPointerMove={moveOverlayDrag}
              onPointerUp={finishOverlayDrag}
              onPointerCancel={finishOverlayDrag}
            >
              {regionEditing && <div className="region-instruction">拖动鼠标框选篮筐</div>}
              {ballMarkEditing && <div className="region-instruction ball">点击篮球中心，或拖动框选篮球</div>}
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
            <div><button className="tool" disabled>撤销</button><button className="tool" disabled={!clips.length}>恢复 AI 范围</button></div>
          </div>

          <section className="timeline-section">
            <div className="section-title"><strong>简化时间轴</strong><div className="timeline-heading-actions"><span>已选 {selectedClips.length} 个片段 · 成片约 {Math.round(selectedDuration)} 秒</span><div className="zoom-controls"><button disabled={timelineZoom === 1} onClick={() => setTimelineZoom((value) => Math.max(1, value / 2))}>−</button><b>{timelineZoom}×</b><button disabled={timelineZoom === 4} onClick={() => setTimelineZoom((value) => Math.min(4, value * 2))}>＋</button></div></div></div>
            <div className="timeline-ruler"><div className="timeline-ruler-content" style={{ width: `${timelineZoom * 100}%`, transform: `translateX(-${timelineScrollLeft}px)` }}>{timelineTicks.map((tick, index) => <span key={index}>{video ? formatTime(tick) : "--:--"}</span>)}</div></div>
            <div className="timeline-box">
              <div className="track-labels"><span>视频</span><span>原声</span></div>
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
                  {video && <div className="audio-track" />}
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
            <div className="progress-meta"><span>{Math.round(analysis.progress)}%</span><span>{statusLabel(analysis.status)}</span></div>
            {analysis.steps.length > 0 && <div className="steps">
              {analysis.steps.slice(0, 6).map((step, index) => (
                <div key={step.id} className={`step ${index < currentStepIndex || (analysis.status === "completed" && index === currentStepIndex) ? "done" : index === currentStepIndex ? "current" : "pending"}`}>
                  <i>{index < currentStepIndex || (analysis.status === "completed" && index === currentStepIndex) ? "✓" : index + 1}</i><div><strong>{step.label.replace("正在", "")}</strong><span>{step.detail}</span></div>
                </div>
              ))}
            </div>}
            <div className="task-actions">
              {analysis.status === "running" ? <button className="outline-button danger" onClick={() => window.basketCut?.cancelAnalysis()}>取消当前任务</button> : <button className="outline-button" disabled={!video} onClick={regionConfirmed ? startLocalDetection : beginRegionEdit}>{regionConfirmed ? (detectionResult ? "重新运行本地检测" : "开始本地检测验证") : "先设置篮筐区域"}</button>}
            </div></div>
          </section>

          <section className="resource-section">
            <div className="section-title"><strong>电脑资源</strong><span>每 2 秒刷新</span></div>
            <div className="resource-grid">
              <ResourceCard label="CPU · 本应用" value={`${resources.cpuPercent}%`} percent={Math.min(resources.cpuPercent, 100)} color="orange" />
              <ResourceCard label="GPU" value={resources.gpuAcceleration ? "已加速" : "系统管理"} percent={resources.gpuAcceleration ? 61 : 12} color="blue" />
              <ResourceCard label="应用内存" value={`${resources.appMemoryGB} GB`} percent={Math.min(resources.systemMemoryPercent, 100)} color="purple" />
              <ResourceCard label="可用内存" value={`${resources.freeMemoryGB} GB`} percent={Math.max(8, 100 - resources.systemMemoryPercent)} color="green" />
            </div>
            <p className="gpu-note">{resources.gpuLabel}；macOS 不保证提供精确的进程级 GPU 百分比。</p>
          </section>

          {activeClip && <section className="clip-editor">
            <div className="section-title"><strong>调整 {activeClip.name}</strong><span className="orange-text">{activeClip.duration} 秒</span></div>
            <div className="time-inputs"><label>开始时间<strong>{formatTime(activeClip.start)}</strong></label><label>结束时间<strong>{formatTime(activeClip.start + activeClip.duration)}</strong></label></div>
            <div className="nudge-row"><button onClick={() => adjustActiveClip(-1, 0)}>前扩 1 秒</button><button onClick={() => adjustActiveClip(0, 1)}>后扩 1 秒</button><button onClick={() => adjustActiveClip(0, -1)}>缩短 1 秒</button></div>
            <button className="delete-button" onClick={removeActiveClip}>删除当前片段</button>
          </section>}

          <label className="export-quality"><span>导出质量</span><select value={exportQuality} onChange={(event) => setExportQuality(event.target.value)}><option value="original">原画</option><option value="1080p">1080p</option><option value="720p">720p</option><option value="540p">540p 小文件</option></select></label>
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
