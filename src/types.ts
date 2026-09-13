export type AnalysisStatus = "idle" | "running" | "paused" | "completed" | "cancelled" | "failed";
export type PerformanceMode = "节能" | "均衡" | "高性能";

export interface AnalysisStep {
  id: string;
  label: string;
  detail: string;
}

export interface AnalysisState {
  status: AnalysisStatus;
  progress: number;
  stepIndex: number;
  foundClips: number;
  elapsedSeconds: number;
  message: string;
  step: AnalysisStep;
  steps: AnalysisStep[];
  taskId?: string;
  taskType?: "preview" | "detection" | "ball-tracking" | "hoop-location" | "export";
  retryable?: boolean;
  recoveryRequired?: boolean;
  projectId?: string | null;
  processedVideoSeconds?: number;
  processingSpeed?: number;
  estimatedRemainingSeconds?: number;
  performanceMode?: PerformanceMode;
  requestedPerformanceMode?: PerformanceMode;
  resourcePressure?: { level: "normal" | "warning" | "critical"; reasons: string[] };
  result?: unknown;
}

export interface VideoFile {
  /** Web 运行时仅保留服务端生成的安全素材标识，不暴露本地路径。 */
  assetId?: string;
  name: string;
  path: string;
  url: string;
  size: number;
  mtimeMs: number;
  fingerprint: string;
  directory: string;
  previewUrl: string;
  previewPath: string;
  previewReady: boolean;
  thumbnailUrl: string | null;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  audioCodec: string | null;
  rotation?: number;
  sampleAspectRatio?: string;
  displayAspectRatio?: string;
  fingerprintV2?: string;
}

export interface StoredVideoReference {
  /** Web 公开 DTO 中的安全素材标识。Electron 项目可以没有此字段。 */
  assetId?: string;
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  fingerprint: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  audioCodec: string | null;
  rotation?: number;
  sampleAspectRatio?: string;
  displayAspectRatio?: string;
  fingerprintV2?: string;
}

export interface ExportClip {
  id: number | string;
  name: string;
  start: number;
  duration: number;
}

export interface ExportResult {
  mode: "combined" | "individual";
  outputPath: string;
  outputPaths: string[];
  urls: string[];
}

export interface ExportRequest {
  projectId?: string;
  sourcePath: string;
  clips: ExportClip[];
  outputDirectory: string;
  quality: string;
  mode: "combined" | "individual";
  includeAudio: boolean;
  conflictPolicy: "rename" | "overwrite";
  baseName: string;
}

export interface ExportPreflight {
  clipCount: number;
  totalDuration: number;
  estimatedBytes: number;
  proposedPaths: string[];
  conflicts: string[];
  previewUrl: string;
}

export interface ObjectDetection {
  classId: number;
  classKey: "person" | "sports_ball";
  label: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
  source?: "full" | "tile" | "hoop-roi" | "dense-roi" | "dense-hoop-roi" | "manual-ball-roi" | "manual-hoop-roi" | "manual" | "motion";
  trackId?: number;
  trackLength?: number;
  trackStable?: boolean;
  trackConfidence?: number;
  trackMotion?: number;
  trackMoving?: boolean;
}

export interface BallMark {
  time: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HoopRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  time?: number;
}

export interface HoopCandidate {
  id: string;
  region: HoopRegion;
  confidence: number;
  supportFrames: number;
}

export interface HoopLocalizationResult {
  candidates: HoopCandidate[];
  sampledFrames: number;
  sampledTimes: number[];
  representativeTime: number;
  method: "local-rim-structure-v1";
  manualFallback: boolean;
}

export interface BallTrackingResult {
  /** M4：手动篮球局部跟踪拥有独立批次，不能误用整段识别批次。 */
  runId?: string;
  model?: {
    algorithm?: AlgorithmProvenance;
  };
  mark: BallMark;
  start: number;
  end: number;
  frames: DetectionFrame[];
  selectedTrackId?: number;
  goalCandidates: NonNullable<DetectionResult["goalCandidates"]>;
  summary: {
    sampledFrames: number;
    trackedFrames: number;
    trackCount: number;
    stableTrackCount: number;
    stableDetectionCount: number;
    movingTrackCount: number;
  };
}

export type CandidateReviewStatus = "confirmed_goal" | "false_positive";

export interface CandidateReview {
  videoPath: string;
  eventTime: number;
  source: "automatic" | "manual-ball";
  status: CandidateReviewStatus;
  reason?: string;
  candidateId?: string;
  projectId?: string;
  ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion };
  updatedAt: string;
}

/**
 * M4：单个算法来源的归属快照，在检测执行时冻结，随检测记录与反馈一起落盘。
 * 规则检测器（帧差 + 轨迹关联 + 穿筐状态机）没有可训练权重，
 * 因此 modelVersion / modelFile / modelSha256 一律为 null，只允许 ruleVersion 有值——
 * 任何非 null 的模型字段都是在伪造模型归属。
 */
export interface ProvenanceEntry {
  kind: string | null;
  source: string | null;
  ruleVersion: string | null;
  modelVersion: string | null;
  modelFile: string | null;
  modelSha256: string | null;
  modelSha256Short: string | null;
  featureVersion: string | null;
  shadow: boolean | null;
  /** executed | not_executed | unavailable | metadata_incomplete | unknown */
  status: string | null;
  configSummary: string | null;
}

/** 一次检测的三个来源：运动/轨迹检测、事件评分、视觉时序评分。 */
export interface AlgorithmProvenance {
  detector: ProvenanceEntry | null;
  eventScorer: ProvenanceEntry | null;
  temporalScorer: ProvenanceEntry | null;
}

/**
 * M4：手动漏检归因。区分「用户确认的漏检」与「可归因于某次检测的漏检」。
 * linked=false 时 reason 说明为什么不能关联（视频身份不一致 / 范围不足 / 无检测记录等），
 * 反馈照样保留，但绝不伪造 eventTime、模型预测、轨迹或置信度。
 */
export interface FeedbackAttribution {
  linked: boolean;
  runId: string | null;
  reason: string;
}

/** 本地反馈不可变快照（D-5 / D-6）：写入 userData/feedback/<projectId>/，提交后不可原地修改。 */
export interface FeedbackSnapshot {
  schemaVersion: number;
  id: string;
  projectId?: string;
  /** Web 安全 DTO 使用当前项目内的普通片段 ID 做页面关联，不暴露内部稳定反馈身份。 */
  clipId?: ProjectClip["id"];
  candidateStableId?: string;
  /** M4：这份反馈属于哪一次检测批次。旧快照没有此字段时读取侧标为 legacy，不原地补写。 */
  runId?: string;
  detectionRecordId?: string;
  /** 该批次执行时冻结的算法/模型归属，不是提交反馈时的当前模型。 */
  algorithm?: AlgorithmProvenance | null;
  attribution?: FeedbackAttribution | null;
  videoFingerprint?: string;
  videoFingerprintV2?: string;
  /** manual = 手动添加片段（D-9 漏检语义载体），manual-ball = 手动篮球候选，automatic = 检测候选。三者不可合并归一。 */
  source: "automatic" | "manual-ball" | "manual";
  /** 手动添加片段没有检测事件时间，此时字段缺失，定位靠 candidateStableId。 */
  eventTime?: number;
  /** 手动漏检提交时冻结的实际片段半开区间；后续编辑不得改写。 */
  clipRange?: { start: number; end: number };
  status: CandidateReviewStatus;
  reason?: string;
  missedGoal: boolean;
  hoopRegion?: HoopRegion;
  algorithmTrack: Array<{ time: number; detections: Array<{ classKey: "person" | "sports_ball"; confidence: number; x: number; y: number; width: number; height: number; trackId?: number }> }>;
  ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion };
  createdAt: string;
}

export interface FeedbackSubmission {
  projectId: string;
  candidateStableId?: string;
  videoFingerprint?: string;
  videoFingerprintV2?: string;
  source: "automatic" | "manual-ball" | "manual";
  /** 手动添加片段（source:"manual"）没有检测事件时间，必须省略此字段；自动/手动篮球候选才带。 */
  eventTime?: number;
  /** M4 归属：由前端从当前 detectionResult 取，绝不在此处现读当前模型。 */
  runId?: string;
  detectionRecordId?: string;
  algorithm?: AlgorithmProvenance | null;
  attribution?: FeedbackAttribution | null;
  /** 手动漏检提交时带上片段区间，供后端判定能否归因到该检测批次。 */
  clipRange?: { start: number; end: number };
  status: CandidateReviewStatus;
  reason?: string;
  missedGoal?: boolean;
  hoopRegion?: HoopRegion;
  algorithmTrack?: FeedbackSnapshot["algorithmTrack"];
  ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion };
}

export interface ProjectClip {
  id: number | string;
  name: string;
  start: number;
  time: string;
  duration: number;
  /** 自动识别候选的可信度枚举；手动添加片段（source:"manual"）不携带此字段，UI 以「手动添加」中性标签呈现，不参与可信度三色线框。 */
  confidence?: "高可信进球" | "等待确认";
  selected: boolean;
  source?: "manual" | "automatic" | "manual-ball";
  eventTime?: number;
  aiStart?: number;
  aiDuration?: number;
  thumbnailTime?: number;
  reviewStatus?: CandidateReviewStatus;
  reviewReason?: string;
  eventConfidence?: number;
  goalInterval?: GoalInterval;
  goalIntervalFailure?: string;
  needsReconfirmation?: boolean;
  /** Soft-deleted clips remain previewable, but cannot be selected or exported. */
  isDeleted?: boolean;
  /** 调试模式反馈闭环：与数组下标 id 解耦的确定性稳定标识（D-1）。 */
  candidateStableId?: string;
  /** 调试模式漏检进球语义（D-9）：手动添加片段可被用户显式标记为漏检，不进入 candidateReviews 通道。 */
  missedGoal?: boolean;
  /** 手动添加片段创建时生成的独立、稳定的反馈身份（D-9 闭环）：不随 start/duration 调整变化，据此生成唯一反馈快照 id。 */
  feedbackIdentity?: string;
}

/** 预估进球区间：来自同一次穿筐候选轨迹的前后观测，仅作时间定位辅助。 */
export interface GoalInterval {
  start: number;
  end: number;
  /** 生成方法版本，用于后续兼容演进。 */
  method: string;
  /** 证据不足时为 true，界面提示“时间定位不确定，请结合画面确认”。 */
  uncertain: boolean;
  reason?: string;
}

/** 手动添加片段与自动检测候选发生时间重叠时产生的未决冲突。 */
export interface ManualClipConflict {
  manualClipId: ProjectClip["id"];
  automaticClipId: ProjectClip["id"];
  overlapStart: number;
  overlapEnd: number;
}

export type SetupPanel = "source-preview" | "hoop-marking" | "ball-marking" | "analysis-progress" | "results";

export interface BallValidationResult {
  status: "valid" | "invalid";
  start: number;
  end: number;
  trackedFrames: number;
  checkedAt: string;
}

export interface ProjectState {
  /** Web API 乐观并发版本；Electron 整存项目不需要此字段。 */
  revision?: string;
  schemaVersion: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  sourceVideo: StoredVideoReference | null;
  hoopRegion: HoopRegion | null;
  hoopCandidates: HoopCandidate[];
  regionConfirmed: boolean;
  ballMark: BallMark | null;
  clips: ProjectClip[];
  deletedClips: ProjectClip[];
  activeClipId: ProjectClip["id"] | null;
  /** 手动片段与自动候选重叠的未决冲突，重新识别后重算；旧项目缺失时按空数组处理。 */
  pendingManualConflicts?: ManualClipConflict[];
  detectionResult: DetectionResult | null;
  ballTrackingResult: BallTrackingResult | null;
  candidateReviews: CandidateReview[];
  setup: {
    activePanel: SetupPanel;
    ballValidation: BallValidationResult | null;
    resultsStale: boolean;
  };
  view: {
    playheadSeconds: number;
    /** `playheadSeconds` is kept for v1 compatibility; this is the authoritative committed axis. */
    committedPlaybackTime?: number;
    timelineZoom: number;
    timelineScrollLeft: number;
    showFullTimeline?: boolean;
    /** Candidate editing viewport, constrained to the 2–6 second product range. */
    timelineVisibleSeconds?: number;
    rightPanelCollapsed: boolean;
    muted: boolean;
  };
  export: { directory: string | null; quality: string; mode: "combined" | "individual"; includeAudio: boolean };
  settings: { performanceMode: string };
}

export interface VideoComparison {
  differences: Array<{ field: "duration" | "resolution" | "size"; before: string | number; after: string | number }>;
  requiresConfirmation: boolean;
}

export type ProjectSourceStatus = "empty" | "available" | "missing" | "unreadable" | "error" | "confirmation-required";

export interface ProjectLoadResult {
  project: ProjectState | null;
  video: VideoFile | null;
  sourceStatus: ProjectSourceStatus;
  error?: string;
  comparison?: VideoComparison;
}

export interface ReplacementChoice {
  /** Electron keeps the probed video here; Web uses opaque asset/token fields instead. */
  video?: VideoFile;
  assetId?: string;
  confirmationToken?: string;
  candidateName?: string;
  comparison: VideoComparison;
}

export interface ClipThumbnail {
  clipId: ProjectClip["id"];
  thumbnailUrl: string | null;
}

export interface RegressionReviewItem {
  id: string;
  videoId: string;
  displayName?: string;
  eventTime: number;
  sourceVideo: string;
  clipPath: string;
  clipUrl: string | null;
  eventScore?: number | null;
  visualScore?: number | null;
  visualDecision?: "likely_goal" | "needs_review" | "unavailable";
  occludedAtRim?: boolean;
  evidence?: string;
  hoopRegion?: HoopRegion;
  trackEvidence?: Array<{ time: number; x: number; y: number; width: number; height: number; confidence: number }>;
  reviewStatus?: CandidateReviewStatus;
  reviewReason?: string;
  ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion };
  reviewedAt?: string;
}

export interface RegressionReviewQueue {
  generatedAt?: string;
  reportKey?: string;
  kind?: "regression_false_positive" | "independent_temporal";
  title?: string;
  sourceGroup?: string;
  total: number;
  reviewed: number;
  baseline?: { expected: number; matched: number; missed: number; falsePositives: number; recall: number; precision: number };
  items: RegressionReviewItem[];
}

export interface DetectionFrame {
  time: number;
  detections: ObjectDetection[];
}

export interface DetectionResult {
  /** M4：本次完整识别的批次身份。恢复/重试沿用，重新识别才变。 */
  runId?: string;
  model: {
    name: string;
    inputSize: number;
    runtime: string;
    scope: string;
    eventVerifier?: { modelType: string; mode: "shadow" | "active"; threshold: number; trainedAt: string; positiveEvents: number; negativeEvents: number };
    temporalVerifier?: { modelType: string; modelVersion: string; mode: "shadow" | "active"; threshold: number; featureVersion: string; validationRecall: number; validationPrecision: number };
    /** M4：本次检测执行时冻结的三来源算法/模型归属。 */
    algorithm?: AlgorithmProvenance;
  };
  frames: DetectionFrame[];
  dense?: {
    windows: Array<{ start: number; end: number; trackIds: number[] }>;
    frames: DetectionFrame[];
    summary: {
      sampledFrames: number;
      ballDetections: number;
      trackCount: number;
      stableTrackCount: number;
      stableDetectionCount: number;
      movingTrackCount: number;
    };
  };
  goalCandidates?: Array<{
    id: number;
    trackId: number;
    eventTime: number;
    start: number;
    duration: number;
    confidence: number;
    crossingDuration?: number;
    downwardDistance?: number;
    crossingXRatio?: number;
    crossingYRatio?: number;
    aboveHeightRatio?: number;
    belowDepthRatio?: number;
    horizontalTravel?: number;
    verticalToHorizontalRatio?: number;
    crossingFrameCount?: number;
    maximumFrameGap?: number;
    verifier?: { score: number; decision: "likely_goal" | "needs_review"; threshold: number; mode: "shadow" | "active"; modelType: string };
    visualVerifier?: { score: number | null; decision: "likely_goal" | "needs_review" | "unavailable"; threshold: number; mode: "shadow"; modelType: string; modelVersion: string; error?: string };
    occludedAtRim?: boolean;
    goalInterval?: GoalInterval;
    goalIntervalFailure?: string;
    evidence: string;
  }>;
  summary: {
    sampledFrames: number;
    ballDetections: number;
    personDetections: number;
    trackCount: number;
    stableTrackCount: number;
    stableDetectionCount: number;
    movingTrackCount: number;
  };
}

export interface ResourceStats {
  cpuPercent: number;
  appMemoryGB: number;
  systemMemoryPercent: number;
  freeMemoryGB: number;
  memorySource: "macos-memory-pressure" | "node-os";
  diskFreeGB: number;
  processingSpeed: number;
  estimatedRemainingSeconds: number;
  gpuAcceleration: boolean;
  gpuLabel: string;
  thermalState: "unknown" | "nominal" | "fair" | "serious" | "critical";
  pressureLevel: "normal" | "warning" | "critical";
  pressureReasons: string[];
}

export interface BasketCutBridge {
  selectVideo(): Promise<VideoFile | null>;
  importDroppedVideo(file: File): Promise<VideoFile | null>;
  prepareVideoPreview(video: VideoFile): Promise<VideoFile>;
  runLocalDetection(video: VideoFile, hoopRegion: { x: number; y: number; width: number; height: number }, projectId?: string, performanceMode?: PerformanceMode): Promise<DetectionResult>;
  trackMarkedBall(video: VideoFile, hoopRegion: { x: number; y: number; width: number; height: number }, ballMark: BallMark, projectId?: string): Promise<BallTrackingResult>;
  locateHoops(video: VideoFile, projectId?: string): Promise<HoopLocalizationResult>;
  getCandidateReviews(videoPath: string): Promise<CandidateReview[]>;
  saveCandidateReview(review: Omit<CandidateReview, "updatedAt"> & { projectId?: string; candidateId?: string; ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion } }): Promise<CandidateReview>;
  getRegressionReviewQueue(): Promise<RegressionReviewQueue>;
  saveRegressionReview(review: { reportKey: string; itemId: string; status: CandidateReviewStatus; reason?: string; ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion } }): Promise<{ reportKey: string; itemId: string; status: CandidateReviewStatus; reason?: string; ballCorrection?: { time: number; kind: "correct_ball" | "wrong_candidate"; region: HoopRegion }; updatedAt: string }>;
  loadCurrentProject(): Promise<ProjectLoadResult>;
  createProject(video: VideoFile): Promise<ProjectLoadResult>;
  saveProject(project: ProjectState): Promise<ProjectState>;
  chooseReplacementVideo(projectId: string): Promise<ReplacementChoice | null>;
  confirmReplacementVideo(projectId: string, videoPath: string, allowMismatch: boolean): Promise<ProjectLoadResult>;
  clearCurrentProjectVideo(projectId: string): Promise<ProjectLoadResult>;
  normalizeAutomaticClips(candidates: Array<{ eventTime: number; confidence?: number; trackEvidence?: unknown[] }>, videoDuration: number, source: "automatic" | "manual-ball", reviews: CandidateReview[], videoIdentity?: string): Promise<ProjectClip[]>;
  submitFeedback(payload: FeedbackSubmission): Promise<FeedbackSnapshot>;
  listFeedback(projectId: string): Promise<FeedbackSnapshot[]>;
  deleteFeedback(projectId: string, id: string): Promise<boolean>;
  planClipRangeChange(
    clips: ProjectClip[],
    clipId: ProjectClip["id"],
    nextRange: { start: number; duration: number },
    videoDuration: number,
    /** 0102：源视频时间轴拖动传 false —— 越界直接拒绝，绝不联动改动其它片段边界。 */
    options?: { allowNeighborShift?: boolean },
  ): Promise<{ status: "ready" | "needs-confirmation" | "blocked"; message: string; clips: ProjectClip[]; affected: ProjectClip[] }>;
  getClipThumbnails(projectId: string): Promise<ClipThumbnail[]>;
  preflightExport(payload: ExportRequest): Promise<ExportPreflight>;
  exportClips(payload: ExportRequest): Promise<ExportResult>;
  selectExportDirectory(): Promise<string | null>;
  getAnalysisState(): Promise<AnalysisState>;
  startAnalysis(): Promise<AnalysisState>;
  pauseAnalysis(): Promise<AnalysisState>;
  resumeAnalysis(): Promise<AnalysisState>;
  cancelAnalysis(): Promise<AnalysisState>;
  retryAnalysis(): Promise<AnalysisState>;
  getResourceStats(): Promise<ResourceStats>;
  exportDiagnostics(): Promise<string | null>;
  onAnalysisProgress(callback: (state: AnalysisState) => void): () => void;
}

declare global {
  interface Window {
    basketCut?: BasketCutBridge;
  }
}
