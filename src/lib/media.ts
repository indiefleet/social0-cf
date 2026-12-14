import type { Env } from "../env";
import type { MediaRef } from "../platforms/types";
import { newId, sign, verifySig } from "./crypto";

/** Media URLs platforms pull from (Instagram, Threads, Facebook) stay valid for 24 h. */
const URL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // Workers Free request body cap.

export async function signedMediaUrl(env: Env, id: string, base?: string): Promise<string> {
  const origin = base ?? (await env.DB.prepare("SELECT value FROM settings WHERE key = 'instance_url'").first<{ value: string }>())?.value ?? "";
  const e = Date.now() + URL_TTL_MS;
  const s = await sign(env.ENCRYPTION_KEY, "media", `${id}.${e}`);
  return `${origin}/m/${id}?e=${e}&s=${s}`;
}

export async function verifyMediaUrl(env: Env, id: string, e: string | null, s: string | null): Promise<boolean> {
  if (!e || !s || Number(e) < Date.now()) return false;
  return verifySig(env.ENCRYPTION_KEY, "media", `${id}.${e}`, s);
}

export async function signUploadKey(env: Env, key: string): Promise<string> {
  const e = Date.now() + 60 * 60 * 1000;
  return `e=${e}&s=${await sign(env.ENCRYPTION_KEY, "upload", `${key}.${e}`)}`;
}

export async function verifyUploadKey(env: Env, key: string, e: string | null, s: string | null): Promise<boolean> {
  if (!e || !s || Number(e) < Date.now()) return false;
  return verifySig(env.ENCRYPTION_KEY, "upload", `${key}.${e}`, s);
}

const SAFE_MIME = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|quicktime|webm))$/;

export function checkUpload(mime: string, size: number): string | null {
  if (!SAFE_MIME.test(mime)) return "Unsupported file type. Use JPEG, PNG, GIF, WebP, MP4, MOV or WebM.";
  if (!Number.isFinite(size) || size <= 0) return "Missing Content-Length.";
  if (size > MAX_UPLOAD_BYTES) return "Files over 100 MB can't be uploaded on the Cloudflare Free plan.";
  return null;
}

/**
 * Stream a request body into R2 without buffering it. With `createOnly`, the write
 * happens only if nothing is stored at `key` yet, and null comes back otherwise.
 */
export async function putStream(env: Env, key: string, body: ReadableStream, size: number, mime: string, opts: { createOnly?: boolean } = {}) {
  const fl = new FixedLengthStream(size);
  const pipe = body.pipeTo(fl.writable);
  const obj = await env.MEDIA.put(key, fl.readable, {
    httpMetadata: { contentType: mime },
    ...(opts.createOnly ? { onlyIf: { etagDoesNotMatch: "*" } } : {}),
  });
  if (!obj) {
    // Refused: R2 may not have read the body, so don't wait on the pipe; just drop it.
    pipe.catch(() => {});
    return null;
  }
  await pipe;
  return obj;
}

export async function storeUpload(env: Env, body: ReadableStream, size: number, mime: string, filename: string) {
  const id = crypto.randomUUID();
  const key = `media/${newId()}/${filename.replace(/[^\w.-]+/g, "_").slice(-80) || "file"}`;
  await putStream(env, key, body, size, mime);
  await env.DB.prepare("INSERT INTO media (id, r2_key, filename, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, key, filename, mime, size, Date.now())
    .run();
  return { id, key };
}

export async function mediaRefs(
  env: Env,
  rows: { id: string; r2_key: string; filename: string; mime: string; size: number }[],
): Promise<MediaRef[]> {
  return Promise.all(
    rows.map(async (m) => ({
      id: m.id,
      mime: m.mime,
      size: m.size,
      filename: m.filename,
      url: await signedMediaUrl(env, m.id),
      async open(range?: { offset: number; length: number }) {
        const obj = await env.MEDIA.get(m.r2_key, range ? { range } : undefined);
        if (!obj) throw new Error(`Media ${m.filename} is missing from R2.`);
        return obj.body;
      },
    })),
  );
}

/** Serve /m/:id (signed). Supports Range, which Meta's fetchers use. */
export async function serveMedia(env: Env, req: Request, id: string): Promise<Response> {
  const u = new URL(req.url);
  if (!(await verifyMediaUrl(env, id, u.searchParams.get("e"), u.searchParams.get("s"))))
    return new Response("Link expired", { status: 403 });
  const row = await env.DB.prepare("SELECT r2_key, mime FROM media WHERE id = ?").bind(id).first<{ r2_key: string; mime: string }>();
  if (!row) return new Response("Not found", { status: 404 });
  const ranged = req.headers.has("range");
  const obj = await env.MEDIA.get(row.r2_key, { range: req.headers, onlyIf: req.headers });
  if (!obj) return new Response("Not found", { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set("content-type", row.mime);
  h.set("etag", obj.httpEtag);
  h.set("accept-ranges", "bytes");
  h.set("cache-control", "private, max-age=3600");
  if (!("body" in obj)) return new Response(null, { status: 304, headers: h });
  // R2 reports a range on every GET (the whole object when none was asked for),
  // so only answer 206 when the client asked for a range and got part of the file.
  const r = obj.range && "offset" in obj.range ? obj.range : null;
  const start = r?.offset ?? 0;
  const len = r?.length ?? obj.size - start;
  if (ranged && (start > 0 || len < obj.size)) {
    h.set("content-range", `bytes ${start}-${start + len - 1}/${obj.size}`);
    h.set("content-length", String(len));
    return new Response(req.method === "HEAD" ? null : obj.body, { status: 206, headers: h });
  }
  h.set("content-length", String(obj.size));
  return new Response(req.method === "HEAD" ? null : obj.body, { headers: h });
}
