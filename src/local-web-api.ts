export const LOCAL_SESSION_HEADER = "x-basketcut-session";

export class LocalWebApiError extends Error {
  status: number;
  code: string;
  requestId?: string;

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message);
    this.name = "LocalWebApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export interface SelectedAsset {
  id: string;
  name: string;
  displayPath: string;
  size: number;
}

export interface SelectedOutputDirectory {
  id: string;
  label: string;
}

type FetchLike = typeof fetch;
type EventSourceLike = {
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
};
type EventSourceFactory = (url: string) => EventSourceLike;
export type LocalWebRequestInit = Omit<RequestInit, "body"> & { body?: BodyInit | Record<string, unknown> };

export interface LocalTaskDto {
  id: string;
  type: "preview" | "detection" | "ball-tracking" | "hoop-location" | "export";
  status: "running" | "paused" | "completed" | "cancelled" | "failed";
  projectId: string | null;
  progress: number;
  stepIndex: number;
  foundClips: number;
  elapsedSeconds: number;
  processedVideoSeconds: number;
  processingSpeed: number;
  estimatedRemainingSeconds: number;
  message: string;
  error: { code: string; message: string } | null;
  recoveryRequired: boolean;
}

export interface LocalTaskSnapshot {
  revision: string;
  task: LocalTaskDto | null;
}

function apiPath(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value, "http://basketcut.invalid"); } catch { throw new Error("本地 API 路径无效"); }
  if (!value.startsWith("/") || value.startsWith("//") || parsed.origin !== "http://basketcut.invalid" || !parsed.pathname.startsWith("/api/v1/") || value.includes("\\") || value.includes("\0")) {
    throw new Error("本地 API 路径无效");
  }
  return `${parsed.pathname}${parsed.search}`;
}

export function createLocalWebApiClient(sessionToken: string, options: { origin?: string; fetchImpl?: FetchLike; eventSourceFactory?: EventSourceFactory } = {}) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(sessionToken)) throw new Error("本地会话令牌无效");
  const origin = options.origin ?? window.location.origin;
  const fetchImpl = options.fetchImpl ?? fetch;
  const eventSourceFactory = options.eventSourceFactory ?? ((url: string) => new EventSource(url, { withCredentials: true }));

  async function request<T>(pathname: string, init: LocalWebRequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set(LOCAL_SESSION_HEADER, sessionToken);
    const plainJsonBody = init.body !== null && typeof init.body === "object" && Object.getPrototypeOf(init.body) === Object.prototype;
    const body: BodyInit | null | undefined = plainJsonBody ? JSON.stringify(init.body) : init.body as BodyInit | null | undefined;
    if (plainJsonBody && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const response = await fetchImpl(new URL(apiPath(pathname), origin), { ...init, body, headers, credentials: "same-origin" });
    const payload = response.status === 204 ? null : await response.json().catch(() => null) as unknown;
    if (!response.ok) {
      const error = payload && typeof payload === "object" && "error" in payload ? (payload as { error?: { code?: string; message?: string; requestId?: string } }).error : undefined;
      throw new LocalWebApiError(response.status, error?.code ?? "LOCAL_SERVICE_ERROR", error?.message ?? "本地服务暂时无法处理请求", error?.requestId);
    }
    return payload as T;
  }

  return {
    establishSession: () => request<{ active: true; apiVersion: "v1" }>("/api/v1/session"),
    selectVideo: () => request<{ cancelled: boolean; asset?: SelectedAsset }>("/api/v1/system/select-video", { method: "POST" }),
    selectOutputDirectory: () => request<{ cancelled: boolean; outputDirectory?: SelectedOutputDirectory }>("/api/v1/system/select-output-directory", { method: "POST" }),
    subscribeTaskSnapshots(listener: (snapshot: LocalTaskSnapshot) => void, onError: () => void) {
      const source = eventSourceFactory(new URL("/api/v1/tasks/events", origin).toString());
      source.addEventListener("snapshot", (event) => {
        try {
          const value = JSON.parse(event.data) as LocalTaskSnapshot;
          if (typeof value?.revision !== "string" || !(value.task === null || typeof value.task?.id === "string")) throw new Error("invalid snapshot");
          listener(value);
        } catch {
          onError();
        }
      });
      source.addEventListener("error", () => onError());
      return () => source.close();
    },
    mediaUrl: (assetId: string) => {
      if (!/^asset_[a-f0-9]{32}$/.test(assetId)) throw new Error("素材标识无效");
      return new URL(`/api/v1/assets/${assetId}/media`, origin).toString();
    },
    request,
  };
}

export type LocalWebApiClient = ReturnType<typeof createLocalWebApiClient>;
