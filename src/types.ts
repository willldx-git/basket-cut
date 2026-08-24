export type AnalysisStatus = "idle" | "running" | "paused" | "completed" | "cancelled";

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
