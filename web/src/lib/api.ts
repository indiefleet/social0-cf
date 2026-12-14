import type { MediaDTO } from "../../../src/shared/api";

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

const MOCK = import.meta.env.VITE_MOCK === "1";

export async function api<T = void>(method: string, path: string, body?: unknown): Promise<T> {
  if (MOCK) {
    const { mockApi } = await import("./mock");
    return (await mockApi(method, path, body)) as T;
  }
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && path !== "/api/login") window.dispatchEvent(new Event("s0:unauthed"));
    throw new ApiError((data as { error?: string } | null)?.error ?? `Request failed (${res.status})`, res.status);
  }
  return data as T;
}

/** Raw-body upload with progress (fetch cannot report upload progress). */
export function uploadMedia(file: Blob, filename: string, onProgress: (pct: number) => void): Promise<MediaDTO> {
  if (MOCK) {
    return new Promise((resolve) => {
      let p = 0;
      const t = setInterval(() => {
        p += 25;
        onProgress(Math.min(p, 100));
        if (p >= 100) {
          clearInterval(t);
          resolve({ id: crypto.randomUUID(), filename, mime: file.type, size: file.size, url: URL.createObjectURL(file) });
        }
      }, 120);
    });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/media");
    xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
    // Header values must be ASCII; the Worker decodes this (src/routes/api.ts).
    xhr.setRequestHeader("x-filename", encodeURIComponent(filename));
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let data: { error?: string } & Partial<MediaDTO> = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON error body */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as MediaDTO);
      else reject(new ApiError(data.error ?? `Upload failed (${xhr.status})`, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError("Network error during upload", 0));
    xhr.send(file);
  });
}
