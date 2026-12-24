import {
  PlatformError,
  type AppCreds,
  type ConnectedAccount,
  type MediaRef,
  type Platform,
  type PlatformCtx,
  type PublishInput,
  type StepResult,
  type Tokens,
} from "./types";

const API = "https://api.x.com/2";
/** `media` replaces the deprecated `media.write` alias. */
const SCOPES = "tweet.read tweet.write users.read offline.access media";
/** POST /2/tweets takes at most 4 media_ids: 4 photos, or 1 GIF, or 1 video. */
const MAX_IMAGES = 4;
/** Simple upload (tweet_image). */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Chunked upload with tweet_gif; the simple upload only takes 5 MB GIFs and processes them synchronously. */
const MAX_GIF_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
/** Per-append size. One chunk is in memory at a time. */
export const CHUNK_BYTES = 4 * 1024 * 1024;
/** INIT + this many APPENDs + FINALIZE stays well under the ~45 fetch budget of one step. */
export const APPENDS_PER_STEP = 30;
const MAX_STATUS_POLLS = 120;
/** Images upload one request each (plus an R2 read); 10 per step keeps a 20-photo post inside the budget. */
export const IMAGES_PER_STEP = 10;

type Json = Record<string, any>;

// ---------- pure helpers ----------

export function segmentCount(total: number, chunk = CHUNK_BYTES): number {
  return Math.max(1, Math.ceil(total / chunk));
}

/** The next batch of APPEND segments for a video of `total` bytes, starting at segment `from`. */
export function planAppendBatch(total: number, from: number, chunk = CHUNK_BYTES, max = APPENDS_PER_STEP) {
  const end = Math.min(segmentCount(total, chunk), from + max);
  const out: Array<{ segment: number; offset: number; length: number }> = [];
  for (let segment = from; segment < end; segment++) {
    const offset = segment * chunk;
    out.push({ segment, offset, length: Math.min(chunk, total - offset) });
  }
  return out;
}

/** Readable message from an X v2 problem+json or v1-style error body. */
export function parseXError(data: Json, status: number): string {
  const parts: string[] = [];
  for (const v of [data.title, data.detail, data.message, data.error]) {
    if (typeof v === "string" && v && !parts.includes(v)) parts.push(v);
  }
  if (Array.isArray(data.errors)) {
    for (const e of data.errors) {
      const m = e?.message ?? e?.detail;
      if (typeof m === "string" && m && !parts.includes(m)) parts.push(m);
    }
  }
  return parts.length ? parts.join(" - ") : `X API error ${status}`;
}

export function mapXError(status: number, data: Json, what: string): PlatformError {
  const detail = parseXError(data, status);
  const blob = `${data.title ?? ""} ${data.type ?? ""} ${data.detail ?? ""}`;
  if (status === 402 || /credit/i.test(blob)) {
    return new PlatformError(
      `X API credits: your X developer app has no credits left, so X refused the request. Add credits in the X developer console and retry. (${detail})`,
    );
  }
  if (status === 401) return new PlatformError(`X rejected the access token. Reconnect the account. (${detail})`, false, true);
  if (status === 429) return new PlatformError(`X rate limit reached, will retry later. (${detail})`, true);
  if (status >= 500) return new PlatformError(`${what}: X is having problems (${detail})`, true);
  if (status === 403) {
    const dup = /duplicate|already/i.test(detail) ? "" : " X also returns 403 for a repeated identical post or a missing scope; reconnect the account if media uploads keep failing.";
    return new PlatformError(`${what}: ${detail}.${dup}`);
  }
  return new PlatformError(`${what}: ${detail}`);
}

async function xfetch(url: string, init: RequestInit, what: string): Promise<Json> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) throw mapXError(res.status, data, what);
  return data;
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const basic = (app: AppCreds) => `Basic ${btoa(`${app.clientId}:${app.clientSecret}`)}`;
const mediaIdOf = (d: Json): string => {
  const id = d.data?.id ?? d.media_id_string;
  if (!id) throw new PlatformError("X did not return a media id.", true);
  return String(id);
};

// ---------- oauth ----------

async function tokenRequest(app: AppCreds, params: Record<string, string>, what: string): Promise<Tokens> {
  if (!app.clientId || !app.clientSecret) throw new PlatformError("Add your X Client ID and Client Secret first.");
  const res = await fetch(`${API}/oauth2/token`, {
    method: "POST",
    headers: { authorization: basic(app), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, client_id: app.clientId }),
  });
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok || !data.access_token) {
    const reconnect = res.status === 400 || res.status === 401;
    throw new PlatformError(`${what}: ${data.error_description ?? parseXError(data, res.status)}`, res.status >= 500 || res.status === 429, reconnect);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: Date.now() + (Number(data.expires_in) || 7200) * 1000,
  };
}

// ---------- media ----------

const isGif = (m: MediaRef) => m.mime === "image/gif";

async function readAll(m: MediaRef): Promise<ArrayBuffer> {
  return new Response(await m.open()).arrayBuffer();
}

/** Still images (<= 5 MB) are read into memory and sent in one multipart request. GIFs use the chunked flow. */
async function uploadImage(token: string, m: MediaRef, n: number): Promise<string> {
  if (m.size > MAX_IMAGE_BYTES) {
    throw new PlatformError(`Image ${n} is ${(m.size / 1024 / 1024).toFixed(1)} MB; X accepts at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB per image. Compress it and retry.`);
  }
  // The simple-upload schema takes only media, media_category and additional_owners.
  const form = new FormData();
  form.append("media", new Blob([await readAll(m)], { type: m.mime }), m.filename || "image");
  form.append("media_category", "tweet_image");
  return mediaIdOf(await xfetch(`${API}/media/upload`, { method: "POST", headers: bearer(token), body: form }, "X image upload"));
}

type VideoUp = { mediaId: string; seg: number; phase: "append" | "status"; polls: number };

type VideoStep = { id: string } | { wait: number; up: VideoUp };

function processing(up: VideoUp, info: Json | undefined): VideoStep {
  if (!info || info.state === "succeeded") return { id: up.mediaId };
  if (info.state === "failed") {
    throw new PlatformError(`X could not process the media: ${info.error?.message ?? info.error?.name ?? "unknown error"}`);
  }
  if (up.polls >= MAX_STATUS_POLLS) throw new PlatformError("X media processing timed out. Try a shorter or smaller file.", true);
  return { wait: Math.max(1, Number(info.check_after_secs) || 5) * 1000, up: { ...up, phase: "status", polls: up.polls + 1 } };
}

/** One step of the chunked flow (INIT, a batch of APPENDs, FINALIZE, STATUS) for a video or an animated GIF. */
async function chunkedStep(token: string, m: MediaRef, prev: VideoUp | undefined): Promise<VideoStep> {
  const gif = isGif(m);
  const cap = gif ? MAX_GIF_BYTES : MAX_VIDEO_BYTES;
  if (m.size > cap) {
    throw new PlatformError(`${gif ? "GIF" : "Video"} is ${(m.size / 1024 / 1024).toFixed(1)} MB; X accepts at most ${cap / 1024 / 1024} MB.`);
  }
  let up = prev;
  if (!up) {
    const init = await xfetch(
      `${API}/media/upload/initialize`,
      {
        method: "POST",
        headers: { ...bearer(token), "content-type": "application/json" },
        body: JSON.stringify({ media_type: m.mime || "video/mp4", total_bytes: m.size, media_category: gif ? "tweet_gif" : "tweet_video" }),
      },
      "X media upload",
    );
    up = { mediaId: mediaIdOf(init), seg: 0, phase: "append", polls: 0 };
  }

  if (up.phase === "status") {
    const d = await xfetch(`${API}/media/upload?command=STATUS&media_id=${up.mediaId}`, { headers: bearer(token) }, "X media status");
    return processing(up, d.data?.processing_info);
  }

  for (const part of planAppendBatch(m.size, up.seg)) {
    const form = new FormData();
    form.append("media", new Blob([await new Response(await m.open({ offset: part.offset, length: part.length })).arrayBuffer()]), "chunk");
    form.append("segment_index", String(part.segment));
    await xfetch(`${API}/media/upload/${up.mediaId}/append`, { method: "POST", headers: bearer(token), body: form }, "X media upload");
    up = { ...up, seg: part.segment + 1 };
  }
  if (up.seg < segmentCount(m.size)) return { wait: 1000, up };

  const fin = await xfetch(`${API}/media/upload/${up.mediaId}/finalize`, { method: "POST", headers: bearer(token) }, "X media upload");
  return processing(up, fin.data?.processing_info);
}

// ---------- create the post ----------

/**
 * POST /2/tweets has no idempotency key, so a create whose outcome is unknown
 * (5xx, network error, 2xx without an id) must not go back to the runner as a
 * retryable error: the retry would post a second copy.
 */
async function createPost(token: string, body: Json): Promise<string> {
  const unconfirmed = (why: string) =>
    new PlatformError(`X did not confirm the post (${why}). It may have been published: check your profile before retrying, so it isn't posted twice.`);
  let res: Response;
  try {
    res = await fetch(`${API}/tweets`, {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw unconfirmed(e instanceof Error ? e.message : "network error");
  }
  const data = (await res.json().catch(() => ({}))) as Json;
  if (res.status >= 500) throw unconfirmed(`${res.status} ${parseXError(data, res.status)}`);
  if (!res.ok) throw mapXError(res.status, data, "X post failed");
  const id = data.data?.id;
  if (!id) throw unconfirmed("no post id in the response");
  return String(id);
}

// ---------- platform ----------

async function run(ctx: PlatformCtx, input: PublishInput): Promise<StepResult> {
  const token = ctx.account.tokens.accessToken;
  const images = input.media.filter((m) => m.mime.startsWith("image/"));
  const videos = input.media.filter((m) => m.mime.startsWith("video/"));
  if (images.length + videos.length !== input.media.length) throw new PlatformError("X only accepts images and video.");
  if (videos.length && images.length) throw new PlatformError("X cannot mix a video with images in one post.");
  if (videos.length > 1) throw new PlatformError("X allows one video per post.");
  if (images.length > MAX_IMAGES) throw new PlatformError(`X allows at most ${MAX_IMAGES} images per post.`);
  if (images.some(isGif) && images.length > 1) throw new PlatformError("X allows a GIF only on its own.");

  const st = input.state as { ids?: string[]; up?: VideoUp };
  // A GIF (always alone) and a video go through the chunked, asynchronously processed flow.
  const chunked = videos[0] ?? (images.length === 1 && isGif(images[0]) ? images[0] : undefined);
  let ids = [...(st.ids ?? [])];
  if (chunked) {
    if (!ids.length) {
      const r = await chunkedStep(token, chunked, st.up);
      if ("wait" in r) return { kind: "wait", afterMs: r.wait, state: { up: r.up } };
      ids = [r.id];
    }
  } else if (ids.length < images.length) {
    const stop = Math.min(images.length, ids.length + IMAGES_PER_STEP);
    for (let i = ids.length; i < stop; i++) ids.push(await uploadImage(token, images[i], i + 1));
    if (ids.length < images.length) return { kind: "wait", afterMs: 1000, state: { ids } };
  }

  // text is required unless media is provided; send it only when there is some.
  const body: Json = {};
  if (input.text) body.text = input.text;
  if (ids.length) body.media = { media_ids: ids };
  await ctx.beforeCreate?.();
  const id = await createPost(token, body);
  const who = ctx.account.username ?? "i";
  return { kind: "done", platformPostId: String(id), url: `https://x.com/${who}/status/${id}` };
}

export const x: Platform = {
  id: "x",
  name: "X",
  appFields: [
    { key: "clientId", label: "Client ID" },
    { key: "clientSecret", label: "Client Secret", secret: true },
  ],
  connect: {
    kind: "oauth",
    authorizeUrl: ({ app, redirectUri, state, codeChallenge }) => {
      const u = new URL("https://x.com/i/oauth2/authorize");
      u.search = new URLSearchParams({
        response_type: "code",
        client_id: app.clientId,
        redirect_uri: redirectUri,
        scope: SCOPES,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      }).toString();
      return u.toString();
    },
    async exchange({ app, redirectUri, code, codeVerifier }): Promise<ConnectedAccount[]> {
      const tokens = await tokenRequest(
        app,
        { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: codeVerifier },
        "X sign-in failed",
      );
      const me = await xfetch(`${API}/users/me?user.fields=profile_image_url,name,username`, { headers: bearer(tokens.accessToken) }, "X profile lookup");
      const u = me.data ?? {};
      return [
        {
          platformUserId: String(u.id),
          username: u.username ?? null,
          displayName: u.name ?? u.username ?? null,
          avatarUrl: u.profile_image_url ?? null,
          tokens,
        },
      ];
    },
  },
  refresh: async ({ app, tokens }) => {
    if (!tokens.refreshToken) throw new PlatformError("X session expired and no refresh token is stored. Reconnect the account.", false, true);
    const t = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: tokens.refreshToken }, "X token refresh failed");
    return { ...t, refreshToken: t.refreshToken ?? tokens.refreshToken };
  },
  publish: async (ctx, input) => {
    try {
      return await run(ctx, input);
    } catch (e) {
      if (e instanceof PlatformError) return { kind: "error", message: e.message, retryable: e.retryable, reconnect: e.reconnect || undefined };
      return { kind: "error", message: e instanceof Error ? e.message : "X publish failed", retryable: true };
    }
  },
  limits: { maxChars: 280, maxImages: MAX_IMAGES, allowsVideo: true, textOnly: true },
};
