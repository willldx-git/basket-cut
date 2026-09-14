import type { LocalTaskDto, LocalTaskSnapshot, LocalWebApiClient } from "./local-web-api";
import type { LocalRuntimeState } from "./local-web-runtime";
import type { AnalysisState, BallMark, CandidateReviewStatus, ClipThumbnail, ExportPreflight, FeedbackSnapshot, HoopCandidate, HoopRegion, PerformanceMode, ProjectClip, ProjectLoadResult, ProjectState, ReplacementChoice, VideoFile } from "./types";

type WebSourceVideo = {
  assetId: string | null;
  previewAssetId?: string | null;
  previewReady?: boolean;
  thumbnailUrl?: string | null;
  name: string;
  size?: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoCodec?: string;
  audioCodec?: string | null;
  rotation?: number;
  sampleAspectRatio?: string;
  displayAspectRatio?: string;
};

type WebProjectDto = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  revision: string;
  sourceStatus: "available" | "unavailable";
  sourceVideo: WebSourceVideo | null;
  hoopRegion: ProjectState["hoopRegion"];
  hoopCandidates?: HoopCandidate[];
  regionConfirmed: boolean;
  ballMark: ProjectState["ballMark"];
  setup: ProjectState["setup"];
  clips: Array<Partial<ProjectClip> & Pick<ProjectClip, "id" | "name" | "start" | "duration" | "selected">>;
  activeClipId?: ProjectClip["id"] | null;
  view: {
    committedPlaybackTime?: number;
    timelineVisibleSeconds?: number;
    rightPanelCollapsed?: boolean;
    muted?: boolean;
  };
  export: {
    outputDirectoryId?: string | null;
    outputDirectoryLabel?: string | null;
    quality?: string;
    mode?: "combined" | "individual";
    includeAudio?: boolean;
  };
  settings?: { performanceMode?: PerformanceMode };
};

export type WebClipRangeIntent = {
  clipId: ProjectClip["id"];
  context: "source" | "clip";
  action: "resize" | "restore-ai";
  start?: number;
  duration?: number;
};

export type WebClipRangePreview = {
  status: "ready" | "needs-confirmation";
  changes: Array<{ before: Pick<ProjectClip, "id" | "name" | "start" | "duration">; after: Pick<ProjectClip, "id" | "name" | "start" | "duration"> }>;
  confirmationToken: string;
};

export type WebDebugDetection = {
  classKey: "person" | "sports_ball" | null;
  label: string | null;
  confidence: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
  trackId: number | null;
  trackStable: boolean;
  trackMoving: boolean;
  source: string | null;
};

export type WebDebugFrame = { time: number; detections: WebDebugDetection[] };

export type WebDebugAlgorithmSource = {
  kind: string | null;
  source: string | null;
  status: string | null;
  ruleVersion: string | null;
  modelVersion: string | null;
  modelSha256: string | null;
  shadow: boolean;
};

export type WebDebugCandidate = {
  clip: { id: string; name: string | null; source: "automatic" | "manual-ball"; start: number | null; duration: number | null; eventTime: number | null; eventConfidence: number | null; reviewStatus: CandidateReviewStatus | null };
  runId: string | null;
  candidate: { eventTime: number | null; trackId: number | null; confidence: number | null; eventScore: number | null; visualScore: number | null; visualDecision: string | null } | null;
  algorithm: { detector: WebDebugAlgorithmSource | null; eventScorer: WebDebugAlgorithmSource | null; temporalScorer: WebDebugAlgorithmSource | null };
  summary: { sampledFrames: number | null; evidenceFrames: number | null; ballDetections: number | null; trackCount: number | null; stableTrackCount: number | null };
};

export type WebDebugEvidence = {
  scope: "current" | "all";
  offset: number;
  frames: WebDebugFrame[];
  nextOffset: number | null;
  totalFrames: number;
};

export interface AppRuntimeClient {
  mode: "electron" | "web";
  web?: {
    setup(project: ProjectState, action: "open-hoop" | "open-ball" | "source-preview" | "confirm-hoop" | "clear-hoop" | "clear-ball", region?: HoopRegion): Promise<ProjectLoadResult>;
    locateHoops(project: ProjectState): Promise<{ project: ProjectLoadResult; candidates: HoopCandidate[]; representativeTime: number } | null>;
    getClipThumbnails(project: ProjectState): Promise<ClipThumbnail[]>;
    startBallValidation(project: ProjectState, ballMark: BallMark): Promise<AnalysisState>;
    startDetection(project: ProjectState): Promise<AnalysisState>;
    pauseTask(project: ProjectState, task: Pick<AnalysisState, "taskId">): Promise<AnalysisState>;
    resumeTask(project: ProjectState, task: Pick<AnalysisState, "taskId">): Promise<AnalysisState>;
    cancelTask(project: ProjectState, task: Pick<AnalysisState, "taskId" | "taskType">): Promise<AnalysisState>;
    updateSelections(project: ProjectState, selections: Array<{ clipId: ProjectClip["id"]; selected: boolean }>): Promise<ProjectLoadResult>;
    selectOutputDirectory(project: ProjectState, settings: { quality: string; mode: "combined" | "individual"; includeAudio: boolean }): Promise<ProjectLoadResult | null>;
    prepareExport(project: ProjectState, settings: { quality: string; mode: "combined" | "individual"; includeAudio: boolean }): Promise<{ project: ProjectLoadResult; preflight: ExportPreflight }>;
    startExport(project: ProjectState, settings: { quality: string; mode: "combined" | "individual"; includeAudio: boolean }): Promise<{ project: ProjectLoadResult; analysis: AnalysisState }>;
    previewClipRange(project: ProjectState, intent: WebClipRangeIntent): Promise<WebClipRangePreview>;
    commitClipRange(project: ProjectState, intent: WebClipRangeIntent, confirmationToken: string): Promise<ProjectLoadResult>;
    cancelClipRange(project: ProjectState, confirmationToken: string): Promise<void>;
    addManualClip(project: ProjectState, range: { start: number; duration: number; name: string }): Promise<ProjectLoadResult>;
    changeClipState(project: ProjectState, clipId: ProjectClip["id"], action: "delete" | "restore"): Promise<ProjectLoadResult>;
    listFeedback(project: ProjectState): Promise<FeedbackSnapshot[]>;
    submitFeedback(project: ProjectState, clipId: ProjectClip["id"], status: CandidateReviewStatus, reason?: string): Promise<{ project: ProjectLoadResult; feedback: FeedbackSnapshot }>;
    deleteFeedback(project: ProjectState, feedbackId: string): Promise<{ project: ProjectLoadResult; deleted: boolean }>;
    getDebugCandidate(project: ProjectState, clipId: ProjectClip["id"]): Promise<WebDebugCandidate>;
    getDebugFrames(project: ProjectState, clipId: ProjectClip["id"], scope: "current" | "all", offset?: number): Promise<WebDebugEvidence>;
    subscribeTasks(listener: (snapshot: LocalTaskSnapshot, analysis: AnalysisState) => void, onError: () => void): () => void;
  };
  loadCurrentProject(): Promise<ProjectLoadResult>;
  saveProject(project: ProjectState): Promise<ProjectState>;
  clearCurrentProjectVideo(project: ProjectState): Promise<ProjectLoadResult>;
  chooseReplacementVideo(project: ProjectState): Promise<{ choice?: ReplacementChoice; result?: ProjectLoadResult } | null>;
  confirmReplacementVideo(project: ProjectState, choice: ReplacementChoice): Promise<ProjectLoadResult>;
  selectAndCreateProject(beforeCreate?: () => Promise<boolean>, currentProject?: ProjectState | null): Promise<ProjectLoadResult | null>;
  resolveDroppedVideo(file: File): Promise<VideoFile | null>;
  createProjectFromVideo(video: VideoFile, currentProject?: ProjectState | null): Promise<ProjectLoadResult>;
  prepareVideoPreview(video: VideoFile, project?: ProjectState): Promise<VideoFile>;
}

export function taskSnapshotBelongsToProject(snapshot: LocalTaskSnapshot, projectId: string | null | undefined): boolean {
  return snapshot.task?.projectId == null || snapshot.task.projectId === projectId;
}

export function terminalSnapshotIsCurrent(snapshot: LocalTaskSnapshot, latest: LocalTaskSnapshot | null, projectId: string | null | undefined): boolean {
  return Boolean(snapshot.task && latest?.revision === snapshot.revision && latest.task?.id === snapshot.task.id
    && taskSnapshotBelongsToProject(snapshot, projectId));
}

const taskLabels: Record<LocalTaskDto["type"], { label: string; detail: string }> = {
  preview: { label: "正在准备视频", detail: "正在准备本地视频预览" },
  detection: { label: "正在识别完整视频", detail: "正在扫描篮球轨迹并生成进球候选" },
  "ball-tracking": { label: "正在校验篮球局部轨迹", detail: "正在检查约 2.5 秒的外观、尺寸和运动连续性" },
  "hoop-location": { label: "正在定位篮筐", detail: "正在检查代表画面中的篮筐位置" },
  export: { label: "正在导出视频", detail: "正在按最终片段范围生成本地文件" },
};

export function analysisStateFromTask(task: LocalTaskDto | null): AnalysisState {
  if (!task) return {
    status: "idle", progress: 0, stepIndex: 0, foundClips: 0, elapsedSeconds: 0,
    message: "等待开始分析", step: { id: "idle", label: "暂无进行中的任务", detail: "导入视频后，分析步骤会显示在这里" }, steps: [],
  };
  const copy = taskLabels[task.type];
  const step = { id: task.type, ...copy };
  return {
    status: task.status, progress: task.progress, stepIndex: task.stepIndex,
    foundClips: task.foundClips, elapsedSeconds: task.elapsedSeconds,
    processedVideoSeconds: task.processedVideoSeconds, processingSpeed: task.processingSpeed,
    estimatedRemainingSeconds: task.estimatedRemainingSeconds,
    message: task.error?.message ?? task.message, step, steps: [step],
    taskId: task.id, taskType: task.type, projectId: task.projectId,
    recoveryRequired: task.recoveryRequired,
  };
}

function projectRevision(project: ProjectState): string {
  if (!project.revision) throw new Error("项目版本缺失，请刷新后重试");
  return project.revision;
}

function webVideo(source: WebSourceVideo, client: LocalWebApiClient): VideoFile {
  const mediaUrl = client.mediaUrl(source.assetId!);
  const previewUrl = source.previewAssetId ? client.mediaUrl(source.previewAssetId) : mediaUrl;
  return {
    assetId: source.assetId!,
    name: source.name,
    // Browser code never receives or reconstructs the local absolute path.
    path: "",
    url: mediaUrl,
    size: source.size ?? 0,
    mtimeMs: 0,
    fingerprint: "",
    directory: "",
    previewUrl,
    previewPath: "",
    previewReady: source.previewReady ?? source.videoCodec === "h264",
    thumbnailUrl: source.thumbnailUrl ?? null,
    duration: source.duration,
    width: source.width,
    height: source.height,
    fps: source.fps,
    videoCodec: source.videoCodec ?? "unknown",
    audioCodec: source.audioCodec ?? null,
    rotation: source.rotation,
    sampleAspectRatio: source.sampleAspectRatio,
    displayAspectRatio: source.displayAspectRatio,
  };
}

export function projectResultFromWeb(dto: WebProjectDto | null, client: LocalWebApiClient): ProjectLoadResult {
  if (!dto) return { project: null, video: null, sourceStatus: "empty" };
  const source = dto.sourceVideo;
  const sourceAvailable = dto.sourceStatus === "available" && Boolean(source?.assetId);
  const storedSource = source ? {
    assetId: source.assetId ?? undefined,
    path: "",
    name: source.name,
    size: source.size ?? 0,
    mtimeMs: 0,
    fingerprint: "",
    duration: source.duration,
    width: source.width,
    height: source.height,
    fps: source.fps,
    videoCodec: source.videoCodec ?? "unknown",
    audioCodec: source.audioCodec ?? null,
    rotation: source.rotation,
    sampleAspectRatio: source.sampleAspectRatio,
    displayAspectRatio: source.displayAspectRatio,
  } : null;
  const clips: ProjectClip[] = dto.clips.map((clip) => ({ ...clip, time: clip.time ?? "" } as ProjectClip));
  const committedPlaybackTime = dto.view.committedPlaybackTime ?? 0;
  const project: ProjectState = {
    schemaVersion: 1,
    revision: dto.revision,
    id: dto.id,
    name: dto.name,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    sourceVideo: storedSource,
    hoopRegion: dto.hoopRegion,
    hoopCandidates: dto.hoopCandidates ?? [],
    regionConfirmed: dto.regionConfirmed,
    ballMark: dto.ballMark,
    clips,
    deletedClips: [],
    activeClipId: dto.activeClipId ?? null,
    pendingManualConflicts: [],
    detectionResult: null,
    ballTrackingResult: null,
    candidateReviews: [],
    setup: dto.setup,
    view: {
      playheadSeconds: committedPlaybackTime,
      committedPlaybackTime,
      timelineZoom: 1,
      timelineScrollLeft: 0,
      showFullTimeline: true,
      timelineVisibleSeconds: dto.view.timelineVisibleSeconds ?? 6,
      rightPanelCollapsed: dto.view.rightPanelCollapsed ?? false,
      muted: dto.view.muted ?? false,
    },
    export: {
      directory: dto.export.outputDirectoryLabel ?? null,
      quality: dto.export.quality ?? "720p",
      mode: dto.export.mode ?? "combined",
      includeAudio: dto.export.includeAudio ?? true,
    },
    settings: { performanceMode: dto.settings?.performanceMode ?? "均衡" },
  };
  return {
    project,
    video: sourceAvailable && source ? webVideo(source, client) : null,
    sourceStatus: source ? (sourceAvailable ? "available" : "missing") : "empty",
  };
}

export function appRuntimeClient(state: LocalRuntimeState | null): AppRuntimeClient | null {
  if (!state) return null;
  if (state.mode === "electron") {
    const bridge = window.basketCut;
    if (!bridge) return null;
    return {
      mode: "electron",
      loadCurrentProject: () => bridge.loadCurrentProject(),
      saveProject: async project => await bridge.saveProject(project) ?? project,
      clearCurrentProjectVideo: project => bridge.clearCurrentProjectVideo(project.id),
      chooseReplacementVideo: async project => {
        const choice = await bridge.chooseReplacementVideo(project.id);
        if (!choice) return null;
        if (choice.comparison.requiresConfirmation) return { choice };
        return { result: await bridge.confirmReplacementVideo(project.id, choice.video!.path, false) };
      },
      confirmReplacementVideo: (project, choice) => {
        if (!choice.video?.path) throw new Error("替代视频信息无效");
        return bridge.confirmReplacementVideo(project.id, choice.video.path, true);
      },
      selectAndCreateProject: async (beforeCreate) => {
        const video = await bridge.selectVideo();
        if (!video) return null;
        if (beforeCreate && !await beforeCreate()) return null;
        return bridge.createProject(video);
      },
      resolveDroppedVideo: file => bridge.importDroppedVideo(file),
      createProjectFromVideo: video => bridge.createProject(video),
      prepareVideoPreview: video => bridge.prepareVideoPreview(video),
    };
  }
  if (state.status !== "ready") return null;
  const client = state.client;
  const projectResult = (dto: WebProjectDto) => projectResultFromWeb(dto, client);
  const taskResult = (task: LocalTaskDto) => analysisStateFromTask(task);
  const createProjectForAsset = async (assetId: string, currentProject?: ProjectState | null) => {
    if (currentProject) {
      const revision = projectRevision(currentProject);
      const pathname = `/api/v1/projects/${currentProject.id}/reimport`;
      const preview = await client.request<{ confirmationToken: string }>(`${pathname}/preview`, {
        method: "POST", body: { revision, assetId },
      });
      const result = await client.request<{ project: WebProjectDto }>(`${pathname}/commit`, {
        method: "POST", body: { revision, assetId, confirmationToken: preview.confirmationToken },
      });
      return projectResultFromWeb(result.project, client);
    }
    const result = await client.request<{ project: WebProjectDto }>("/api/v1/projects", { method: "POST", body: { assetId } });
    return projectResultFromWeb(result.project, client);
  };
  return {
    mode: "web",
    loadCurrentProject: async () => {
      const result = await client.request<{ project: WebProjectDto | null }>("/api/v1/projects/current");
      return projectResultFromWeb(result.project, client);
    },
    saveProject: async project => {
      const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}`, {
        method: "PATCH",
        body: {
          revision: projectRevision(project),
          name: project.name,
          activeClipId: project.activeClipId ?? null,
          view: {
            committedPlaybackTime: project.view.committedPlaybackTime ?? project.view.playheadSeconds,
            timelineVisibleSeconds: project.view.timelineVisibleSeconds,
            rightPanelCollapsed: project.view.rightPanelCollapsed,
            muted: project.view.muted,
          },
          export: {
            quality: project.export.quality,
            mode: project.export.mode,
            includeAudio: project.export.includeAudio,
          },
          settings: { performanceMode: project.settings.performanceMode },
        },
      });
      return projectResult(result.project).project!;
    },
    clearCurrentProjectVideo: async project => {
      const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/source`, {
        method: "DELETE", body: { revision: projectRevision(project) },
      });
      return projectResult(result.project);
    },
    chooseReplacementVideo: async project => {
      const selected = await client.selectVideo();
      if (selected.cancelled || !selected.asset) return null;
      const pathname = `/api/v1/projects/${project.id}/relocate`;
      const preview = await client.request<{ comparison: ReplacementChoice["comparison"]; confirmationToken: string }>(`${pathname}/preview`, {
        method: "POST", body: { revision: projectRevision(project), assetId: selected.asset.id },
      });
      const choice: ReplacementChoice = {
        assetId: selected.asset.id,
        confirmationToken: preview.confirmationToken,
        candidateName: selected.asset.name,
        comparison: preview.comparison,
      };
      if (preview.comparison.requiresConfirmation) return { choice };
      const result = await client.request<{ project: WebProjectDto }>(`${pathname}/commit`, {
        method: "POST",
        body: { revision: projectRevision(project), assetId: selected.asset.id, confirmationToken: preview.confirmationToken },
      });
      return { result: projectResultFromWeb(result.project, client) };
    },
    confirmReplacementVideo: async (project, choice) => {
      if (!choice.assetId || !choice.confirmationToken) throw new Error("替代视频确认信息已失效，请重新选择");
      const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/relocate/commit`, {
        method: "POST",
        body: { revision: projectRevision(project), assetId: choice.assetId, confirmationToken: choice.confirmationToken },
      });
      return projectResultFromWeb(result.project, client);
    },
    selectAndCreateProject: async (beforeCreate, currentProject) => {
      const selected = await client.selectVideo();
      if (selected.cancelled || !selected.asset) return null;
      if (beforeCreate && !await beforeCreate()) return null;
      let persistedProject = currentProject;
      if (currentProject && beforeCreate) {
        const refreshed = await client.request<{ project: WebProjectDto | null }>("/api/v1/projects/current");
        if (!refreshed.project || refreshed.project.id !== currentProject.id) {
          throw new Error("当前项目已变化，请重新选择视频");
        }
        persistedProject = projectResultFromWeb(refreshed.project, client).project;
      }
      return createProjectForAsset(selected.asset.id, persistedProject);
    },
    resolveDroppedVideo: async file => {
      const selected = await client.selectVideo();
      if (selected.cancelled || !selected.asset) return null;
      if (selected.asset.name !== file.name || selected.asset.size !== file.size) {
        throw new Error("系统窗口中确认的视频与拖入文件不一致，请重新拖入或使用“选择视频”");
      }
      return {
        assetId: selected.asset.id, name: selected.asset.name, size: selected.asset.size,
        path: "", url: "", mtimeMs: 0, fingerprint: "", directory: "", previewUrl: "", previewPath: "",
        previewReady: false, thumbnailUrl: null, duration: 0, width: 0, height: 0, fps: 0, videoCodec: "unknown", audioCodec: null,
      };
    },
    createProjectFromVideo: async (video, currentProject) => {
      if (!video.assetId) throw new Error("视频确认信息已失效，请重新选择");
      return createProjectForAsset(video.assetId, currentProject);
    },
    prepareVideoPreview: async (video, project) => {
      if (!project || video.previewReady && video.thumbnailUrl) return video;
      const result = await client.request<{ project?: WebProjectDto; task?: LocalTaskDto }>(`/api/v1/projects/${project.id}/preview`, { method: "POST", body: { revision: projectRevision(project) } });
      return result.project ? projectResultFromWeb(result.project, client).video ?? video : video;
    },
    web: {
      setup: async (project, action, region) => {
        const body: Record<string, unknown> = { revision: projectRevision(project), action };
        if (action === "confirm-hoop" && region) body.region = { x: region.x, y: region.y, width: region.width, height: region.height };
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/setup`, { method: "POST", body });
        return projectResult(result.project);
      },
      locateHoops: async project => {
        const result = await client.request<{ project?: WebProjectDto; localization?: { candidates: HoopCandidate[]; representativeTime: number }; cancelled?: boolean }>(`/api/v1/projects/${project.id}/hoop-location`, { method: "POST", body: { revision: projectRevision(project) } });
        if (result.cancelled || !result.project || !result.localization) return null;
        return { project: projectResult(result.project), ...result.localization };
      },
      getClipThumbnails: async project => {
        const result = await client.request<{ thumbnails: ClipThumbnail[] }>(`/api/v1/projects/${project.id}/clips/thumbnails`);
        return result.thumbnails;
      },
      startBallValidation: async (project, ballMark) => {
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/ball-validation`, { method: "POST", body: { revision: projectRevision(project), ballMark } });
        return taskResult(result.task);
      },
      startDetection: async (project) => {
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/detection`, { method: "POST", body: { revision: projectRevision(project) } });
        return taskResult(result.task);
      },
      pauseTask: async (project, task) => {
        if (!task.taskId) throw new Error("任务标识缺失，请刷新后重试");
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/tasks/${task.taskId}/pause`, { method: "POST", body: {} });
        return taskResult(result.task);
      },
      resumeTask: async (project, task) => {
        if (!task.taskId) throw new Error("任务标识缺失，请刷新后重试");
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/tasks/${task.taskId}/resume`, { method: "POST", body: {} });
        return taskResult(result.task);
      },
      cancelTask: async (project, task) => {
        if (!task.taskId || !task.taskType || !["preview", "detection", "ball-tracking", "hoop-location", "export"].includes(task.taskType)) throw new Error("当前任务无法取消");
        const route = task.taskType === "preview" ? "preview" : task.taskType === "detection" ? "detection" : task.taskType === "ball-tracking" ? "ball-validation" : task.taskType === "hoop-location" ? "hoop-location" : "export";
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/${route}/cancel`, { method: "POST", body: { taskId: task.taskId } });
        return taskResult(result.task);
      },
      updateSelections: async (project, selections) => {
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}`, { method: "PATCH", body: { revision: projectRevision(project), selections } });
        return projectResult(result.project);
      },
      selectOutputDirectory: async (project, settings) => {
        const selected = await client.selectOutputDirectory();
        if (selected.cancelled || !selected.outputDirectory) return null;
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}`, { method: "PATCH", body: { revision: projectRevision(project), export: { outputDirectoryId: selected.outputDirectory.id, ...settings } } });
        return projectResult(result.project);
      },
      prepareExport: async (project, settings) => {
        const saved = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}`, { method: "PATCH", body: { revision: projectRevision(project), export: settings } });
        const preflight = await client.request<{ export: { clipCount: number; totalDuration: number; estimatedBytes: number; filenames: string[]; conflictsRenamed: string[] } }>(`/api/v1/projects/${project.id}/export/preflight`, { method: "POST", body: { revision: saved.project.revision } });
        return { project: projectResult(saved.project), preflight: { clipCount: preflight.export.clipCount, totalDuration: preflight.export.totalDuration, estimatedBytes: preflight.export.estimatedBytes, proposedPaths: preflight.export.filenames, conflicts: [], previewUrl: "" } };
      },
      startExport: async (project, settings) => {
        const saved = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}`, { method: "PATCH", body: { revision: projectRevision(project), export: settings } });
        const started = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/export`, { method: "POST", body: { revision: saved.project.revision } });
        return { project: projectResult(saved.project), analysis: taskResult(started.task) };
      },
      previewClipRange: async (project, intent) => client.request<WebClipRangePreview>(`/api/v1/projects/${project.id}/clip-range/preview`, { method: "POST", body: { revision: projectRevision(project), ...intent } }),
      commitClipRange: async (project, intent, confirmationToken) => {
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/clip-range/commit`, { method: "POST", body: { revision: projectRevision(project), ...intent, confirmationToken } });
        return projectResult(result.project);
      },
      cancelClipRange: async (project, confirmationToken) => {
        await client.request(`/api/v1/projects/${project.id}/clip-range/cancel`, { method: "POST", body: { confirmationToken } });
      },
      addManualClip: async (project, range) => {
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/clips`, { method: "POST", body: {
          revision: projectRevision(project),
          action: "add-manual",
          start: range.start,
          duration: range.duration,
          name: range.name,
        } });
        return projectResult(result.project);
      },
      changeClipState: async (project, clipId, action) => {
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/clips`, { method: "POST", body: { revision: projectRevision(project), action, clipId } });
        return projectResult(result.project);
      },
      listFeedback: async project => {
        const result = await client.request<{ feedback: FeedbackSnapshot[] }>(`/api/v1/projects/${project.id}/feedback`);
        return result.feedback;
      },
      submitFeedback: async (project, clipId, status, reason) => {
        const result = await client.request<{ project: WebProjectDto; feedback: FeedbackSnapshot }>(`/api/v1/projects/${project.id}/feedback`, { method: "POST", body: { revision: projectRevision(project), clipId, status, ...(reason ? { reason } : {}) } });
        return { project: projectResult(result.project), feedback: result.feedback };
      },
      deleteFeedback: async (project, feedbackId) => {
        const result = await client.request<{ project: WebProjectDto; deleted: boolean }>(`/api/v1/projects/${project.id}/feedback/${feedbackId}`, { method: "DELETE", body: { revision: projectRevision(project) } });
        return { project: projectResult(result.project), deleted: result.deleted };
      },
      getDebugCandidate: async (project, clipId) => {
        const result = await client.request<{ debug: WebDebugCandidate }>(`/api/v1/projects/${project.id}/debug/${encodeURIComponent(String(clipId))}`);
        return result.debug;
      },
      getDebugFrames: async (project, clipId, scope, offset = 0) => {
        const result = await client.request<{ evidence: WebDebugEvidence }>(`/api/v1/projects/${project.id}/debug/${encodeURIComponent(String(clipId))}/frames/${scope}/${offset}`);
        return result.evidence;
      },
      subscribeTasks: (listener, onError) => client.subscribeTaskSnapshots((snapshot) => listener(snapshot, analysisStateFromTask(snapshot.task)), onError),
    },
  };
}
