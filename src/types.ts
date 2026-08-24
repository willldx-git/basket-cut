export type AnalysisStatus = "idle" | "running" | "paused" | "completed" | "cancelled" | "failed";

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
}

export interface VideoFile {
  name: string;
  path: string;
  url: string;
  size: number;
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
}

export interface ExportClip {
  start: number;
  duration: number;
}

export interface ExportResult {
  outputPath: string;
  url: string;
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
  source?: "full" | "tile" | "hoop-roi" | "dense-roi" | "dense-hoop-roi" | "motion";
  trackId?: number;
  trackLength?: number;
  trackStable?: boolean;
  trackConfidence?: number;
  trackMotion?: number;
  trackMoving?: boolean;
}

export interface DetectionFrame {
  time: number;
  detections: ObjectDetection[];
}

export interface DetectionResult {
  model: { name: string; inputSize: number; runtime: string; scope: string };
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
  gpuAcceleration: boolean;
  gpuLabel: string;
}

export interface BasketCutBridge {
  selectVideo(): Promise<VideoFile | null>;
  importDroppedVideo(file: File): Promise<VideoFile | null>;
  prepareVideoPreview(video: VideoFile): Promise<VideoFile>;
  runLocalDetection(video: VideoFile, hoopRegion: { x: number; y: number; width: number; height: number }): Promise<DetectionResult>;
  exportClips(payload: { sourcePath: string; clips: ExportClip[]; outputDirectory: string; quality: string; hasAudio: boolean }): Promise<ExportResult>;
  selectExportDirectory(): Promise<string | null>;
  getAnalysisState(): Promise<AnalysisState>;
  startAnalysis(): Promise<AnalysisState>;
  pauseAnalysis(): Promise<AnalysisState>;
  resumeAnalysis(): Promise<AnalysisState>;
  cancelAnalysis(): Promise<AnalysisState>;
  getResourceStats(): Promise<ResourceStats>;
  onAnalysisProgress(callback: (state: AnalysisState) => void): () => void;
}

declare global {
  interface Window {
    basketCut?: BasketCutBridge;
  }
}
