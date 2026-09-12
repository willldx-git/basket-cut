import { createLocalWebApiClient, type LocalWebApiClient } from "./local-web-api";
import { captureLocalWebSession } from "./local-web-session";

export type LocalRuntimeState =
  | { mode: "electron"; status: "ready" }
  | { mode: "web"; status: "missing-session" }
  | { mode: "web"; status: "connecting" | "ready" | "failed"; client: LocalWebApiClient; error?: Error };

let runtimeState: LocalRuntimeState | null = null;
const listeners = new Set<(state: LocalRuntimeState) => void>();

function setRuntimeState(state: LocalRuntimeState): LocalRuntimeState {
  runtimeState = state;
  for (const listener of listeners) listener(state);
  return state;
}

export function initializeLocalRuntime(): LocalRuntimeState {
  if (runtimeState) return runtimeState;
  if (window.basketCut) {
    return setRuntimeState({ mode: "electron", status: "ready" });
  }
  const token = captureLocalWebSession(window.location, window.history, window.sessionStorage);
  if (!token) {
    return setRuntimeState({ mode: "web", status: "missing-session" });
  }
  const client = createLocalWebApiClient(token);
  setRuntimeState({ mode: "web", status: "connecting", client });
  void client.establishSession().then(() => {
    setRuntimeState({ mode: "web", status: "ready", client });
  }).catch((error: unknown) => {
    setRuntimeState({ mode: "web", status: "failed", client, error: error instanceof Error ? error : new Error("本地服务连接失败") });
  });
  return runtimeState!;
}

export function getLocalRuntimeState(): LocalRuntimeState | null {
  return runtimeState;
}

export function subscribeLocalRuntime(listener: (state: LocalRuntimeState) => void): () => void {
  listeners.add(listener);
  if (runtimeState) listener(runtimeState);
  return () => listeners.delete(listener);
}
