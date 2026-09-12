import type { LocalTaskDto, LocalTaskSnapshot, LocalWebApiClient } from "./local-web-api";
import type { LocalRuntimeState } from "./local-web-runtime";
import type { AnalysisState, BallMark, HoopRegion, PerformanceMode, ProjectClip, ProjectLoadResult, ProjectState, VideoFile } from "./types";

type WebSourceVideo = {
  assetId: string | null;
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
    quality?: string;
    mode?: "combined" | "individual";
    includeAudio?: boolean;
  };
  settings?: { performanceMode?: PerformanceMode };
};

export interface AppRuntimeClient {
  mode: "electron" | "web";
  web?: {
    setup(project: ProjectState, action: "open-hoop" | "open-ball" | "source-preview" | "confirm-hoop" | "clear-hoop" | "clear-ball", region?: HoopRegion): Promise<ProjectLoadResult>;
    startBallValidation(project: ProjectState, ballMark: BallMark): Promise<AnalysisState>;
    startDetection(project: ProjectState): Promise<AnalysisState>;
    cancelTask(project: ProjectState, task: Pick<AnalysisState, "taskId" | "taskType">): Promise<AnalysisState>;
    subscribeTasks(listener: (snapshot: LocalTaskSnapshot, analysis: AnalysisState) => void, onError: () => void): () => void;
  };
  loadCurrentProject(): Promise<ProjectLoadResult>;
  selectAndCreateProject(beforeCreate?: () => Promise<boolean>): Promise<ProjectLoadResult | null>;
  createProjectFromVideo(video: VideoFile): Promise<ProjectLoadResult>;
  prepareVideoPreview(video: VideoFile): Promise<VideoFile>;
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
    previewUrl: mediaUrl,
    previewPath: "",
    previewReady: true,
    thumbnailUrl: null,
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
    hoopCandidates: [],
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
      directory: null,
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
      selectAndCreateProject: async (beforeCreate) => {
        const video = await bridge.selectVideo();
        if (!video) return null;
        if (beforeCreate && !await beforeCreate()) return null;
        return bridge.createProject(video);
      },
      createProjectFromVideo: video => bridge.createProject(video),
      prepareVideoPreview: video => bridge.prepareVideoPreview(video),
    };
  }
  if (state.status !== "ready") return null;
  const client = state.client;
  const projectResult = (dto: WebProjectDto) => projectResultFromWeb(dto, client);
  const taskResult = (task: LocalTaskDto) => analysisStateFromTask(task);
  return {
    mode: "web",
    loadCurrentProject: async () => {
      const result = await client.request<{ project: WebProjectDto | null }>("/api/v1/projects/current");
      return projectResultFromWeb(result.project, client);
    },
    selectAndCreateProject: async (beforeCreate) => {
      const selected = await client.selectVideo();
      if (selected.cancelled || !selected.asset) return null;
      if (beforeCreate && !await beforeCreate()) return null;
      const result = await client.request<{ project: WebProjectDto }>("/api/v1/projects", { method: "POST", body: { assetId: selected.asset.id } });
      return projectResultFromWeb(result.project, client);
    },
    createProjectFromVideo: async () => { throw new Error("请使用系统视频选择器"); },
    prepareVideoPreview: async video => video,
    web: {
      setup: async (project, action, region) => {
        const body: Record<string, unknown> = { revision: projectRevision(project), action };
        if (action === "confirm-hoop" && region) body.region = { x: region.x, y: region.y, width: region.width, height: region.height };
        const result = await client.request<{ project: WebProjectDto }>(`/api/v1/projects/${project.id}/setup`, { method: "POST", body });
        return projectResult(result.project);
      },
      startBallValidation: async (project, ballMark) => {
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/ball-validation`, { method: "POST", body: { revision: projectRevision(project), ballMark } });
        return taskResult(result.task);
      },
      startDetection: async (project) => {
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/detection`, { method: "POST", body: { revision: projectRevision(project) } });
        return taskResult(result.task);
      },
      cancelTask: async (project, task) => {
        if (!task.taskId || !task.taskType || !["detection", "ball-tracking"].includes(task.taskType)) throw new Error("当前任务无法取消");
        const route = task.taskType === "detection" ? "detection" : "ball-validation";
        const result = await client.request<{ task: LocalTaskDto }>(`/api/v1/projects/${project.id}/${route}/cancel`, { method: "POST", body: { taskId: task.taskId } });
        return taskResult(result.task);
      },
      subscribeTasks: (listener, onError) => client.subscribeTaskSnapshots((snapshot) => listener(snapshot, analysisStateFromTask(snapshot.task)), onError),
    },
  };
}
