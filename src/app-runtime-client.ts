import type { LocalWebApiClient } from "./local-web-api";
import type { LocalRuntimeState } from "./local-web-runtime";
import type { PerformanceMode, ProjectClip, ProjectLoadResult, ProjectState, VideoFile } from "./types";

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
  loadCurrentProject(): Promise<ProjectLoadResult>;
  selectAndCreateProject(beforeCreate?: () => Promise<boolean>): Promise<ProjectLoadResult | null>;
  createProjectFromVideo(video: VideoFile): Promise<ProjectLoadResult>;
  prepareVideoPreview(video: VideoFile): Promise<VideoFile>;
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
  };
}
