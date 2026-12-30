export interface HealthResponse {
  status: string;
  service: string;
  contract_version: string;
  components: Record<string, { status: string; [key: string]: unknown }>;
}

const JWT_STORAGE_KEY = "voxstudio_access_token";
let _inMemoryAccessToken: string | null = null;

export function getAuthToken(): string | null {
  if (_inMemoryAccessToken) return _inMemoryAccessToken;
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(JWT_STORAGE_KEY);
}

export function setAuthToken(token: string | null): void {
  _inMemoryAccessToken = token;
  if (typeof window === "undefined") return;
  if (token) window.localStorage.setItem(JWT_STORAGE_KEY, token);
  else window.localStorage.removeItem(JWT_STORAGE_KEY);
}

let _refreshingPromise: Promise<boolean> | null = null;

async function tryRefreshAccessToken(): Promise<boolean> {
  if (_refreshingPromise) return _refreshingPromise;
  _refreshingPromise = (async () => {
    try {
      const resp = await fetch("/api/v1/auth/refresh", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as { access_token?: string };
      if (data.access_token) {
        setAuthToken(data.access_token);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      _refreshingPromise = null;
    }
  })();
  return _refreshingPromise;
}

export async function requestJson<T>(
  url: string,
  init?: RequestInit,
  _retried = false,
): Promise<T> {
  const token = getAuthToken();
  const resp = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });
  if (resp.status === 401 && !_retried && !url.includes("/api/v1/auth/")) {
    const refreshed = await tryRefreshAccessToken();
    if (refreshed) return requestJson<T>(url, init, true);
  }
  if (!resp.ok) {
    let detail = `${resp.status} ${resp.statusText}`;
    try {
      const body = (await resp.json()) as {
        detail?: string | { message?: string; errors?: string[] } | Array<{ msg?: string }>;
      };
      if (typeof body.detail === "string") {
        detail = body.detail;
      } else if (Array.isArray(body.detail)) {
        detail = body.detail.map((d) => d.msg || "").filter(Boolean).join("；") || detail;
      } else if (body.detail && typeof body.detail === "object") {
        const msg = body.detail.message || "";
        const errs = Array.isArray(body.detail.errors) ? body.detail.errors.join("；") : "";
        detail = [msg, errs].filter(Boolean).join("：") || JSON.stringify(body.detail);
      }
    } catch {
      // ignore non-json error body
    }
    throw new Error(detail);
  }
  if (resp.status === 204) {
    return undefined as T;
  }
  return (await resp.json()) as T;
}

export async function streamPostSSE(
  url: string,
  body: unknown,
  onEvent: (event: string, data: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<void> {
  const token = getAuthToken();
  const resp = await fetch(url, {
    method: "POST",
    credentials: "include",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!resp.ok || !resp.body) {
    let detail = `${resp.status} ${resp.statusText}`;
    try {
      const errBody = (await resp.json()) as { detail?: string };
      if (errBody.detail) detail = errBody.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx >= 0) {
      const block = buffer.slice(0, sepIdx).trim();
      buffer = buffer.slice(sepIdx + 2);
      if (block) {
        let evtName = "message";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) evtName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        const raw = dataLines.join("\n");
        if (raw) {
          try {
            onEvent(evtName, JSON.parse(raw) as Record<string, unknown>);
          } catch {
            onEvent(evtName, { raw });
          }
        }
      }
      sepIdx = buffer.indexOf("\n\n");
    }
  }
}

export function getPreviewAudioUrl(assetId: string): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/stream/preview`;
}

export function mediaDownloadUrl(assetId: string, format: "wav" | "opus" = "wav"): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/download?format=${format}`;
}

export function getVideoStreamUrl(assetId: string): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/stream/video`;
}
