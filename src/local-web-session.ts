export const LOCAL_WEB_FRAGMENT_KEY = "basketcut-session";
export const LOCAL_WEB_STORAGE_KEY = "basketcut.local-session.v1";

interface LocationLike {
  hash: string;
  pathname: string;
  search: string;
}

interface HistoryLike {
  state: unknown;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function validToken(value: string | null): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(value);
}

export function captureLocalWebSession(location: LocationLike, history: HistoryLike, storage: StorageLike): string | null {
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
  const fragmentToken = fragment.get(LOCAL_WEB_FRAGMENT_KEY);
  if (fragment.has(LOCAL_WEB_FRAGMENT_KEY)) {
    fragment.delete(LOCAL_WEB_FRAGMENT_KEY);
    const remaining = fragment.toString();
    history.replaceState(history.state, "", `${location.pathname}${location.search}${remaining ? `#${remaining}` : ""}`);
  }
  if (validToken(fragmentToken)) {
    try { storage.setItem(LOCAL_WEB_STORAGE_KEY, fragmentToken); } catch {}
    return fragmentToken;
  }
  if (fragmentToken !== null) { try { storage.removeItem(LOCAL_WEB_STORAGE_KEY); } catch {} }
  let stored = null;
  try { stored = storage.getItem(LOCAL_WEB_STORAGE_KEY); } catch {}
  if (validToken(stored)) return stored;
  if (stored !== null) { try { storage.removeItem(LOCAL_WEB_STORAGE_KEY); } catch {} }
  return null;
}
