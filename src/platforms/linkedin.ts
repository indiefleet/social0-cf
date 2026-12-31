import {
  PlatformError,
  type ConnectedAccount,
  type MediaRef,
  type Platform,
  type PlatformCtx,
  type PublishInput,
  type StepResult,
} from "./types";

const API = "https://api.linkedin.com";
const VERSION = "202611";
const MAX_CHARS = 3000;
/** MultiImage posts take 2 to 20 images. */
const MAX_IMAGES = 20;
/** Images API formats. */
const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif"]);
/** Videos API format. */
const VIDEO_MIME = "video/mp4";
/** INIT + this many part PUTs + finalize stays well under the ~45 fetch budget of one step. */
export const PARTS_PER_STEP = 30;
/** Each image is an initializeUpload + a PUT (and an R2 read); 10 per step keeps a 20-image post inside the budget. */
export const IMAGES_PER_STEP = 10;
const MAX_POLLS = 120;

type Json = Record<string, any>;
type Part = { u: string; f: number; l: number };
type VideoState = { urn: string; token: string; parts: Part[]; etags: string[]; phase: "upload" | "poll"; polls: number };

// ---------- pure helpers ----------

const HASHTAG = /(?<=^|[\s("'])#([\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*)/gu;

/**
 * LinkedIn's "little text": characters it treats as markup are escaped (unescaped they truncate the post),
 * and hashtags use its hashtag template, because an escaped `\#` is plain text and doesn't link.
 */
export function escapeCommentary(text: string): string {
  const plain = (s: string) => s.replace(/[\\|{}@[\]()<>#*_~]/g, "\\$&");
  let out = "";
  let at = 0;
  for (const m of text.matchAll(HASHTAG)) {
    if (/^\p{N}+$/u.test(m[1])) continue; // "#1" is not a hashtag.
    out += `${plain(text.slice(at, m.index))}{hashtag|\\#|${plain(m[1])}}`;
    at = m.index + m[0].length;
  }
  return out + plain(text.slice(at));
}

export function mapLinkedInError(status: number, data: Json, what: string): PlatformError {
  const code = typeof data.code === "string" ? data.code : "";
  const detail = [data.message, code && `[${code}]`, data.serviceErrorCode != null && `(code ${data.serviceErrorCode})`]
    .filter(Boolean)
    .join(" ") || `HTTP ${status}`;
  if (status === 401 || /EXPIRED_ACCESS_TOKEN|REVOKED_ACCESS_TOKEN|INVALID_ACCESS_TOKEN/.test(`${code} ${data.message ?? ""}`)) {
    return new PlatformError("LinkedIn rejected the access token (they last about 60 days). Reconnect the account.", false, true);
  }
  // 409: "A write conflict occurred. Retry the request."
  if (status === 409 || status === 429 || status >= 500) return new PlatformError(`${what}: ${detail}`, true);
  if (status === 403) return new PlatformError(`${what}: ${detail}. Check that your LinkedIn app has the "Share on LinkedIn" product and the w_member_social scope.`);
  return new PlatformError(`${what}: ${detail}`);
}

/** The next batch of video parts to PUT, starting at part index `from`. */
export function planParts(parts: Part[], from: number, max = PARTS_PER_STEP): Part[] {
  return parts.slice(from, from + max);
}

// ---------- http ----------

const headers = (token: string, json = true): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  "linkedin-version": VERSION,
  "x-restli-protocol-version": "2.0.0",
  ...(json ? { "content-type": "application/json" } : {}),
});

async function readBody(res: Response): Promise<Json> {
  const text = await res.text().catch(() => "");
  try {
    return text ? (JSON.parse(text) as Json) : {};
  } catch {
    return { message: text.slice(0, 200) };
  }
}

async function li(url: string, init: RequestInit, what: string): Promise<{ res: Response; data: Json }> {
  const res = await fetch(url, init);
  const data = await readBody(res);
  if (!res.ok) throw mapLinkedInError(res.status, data, what);
  return { res, data };
}

/**
 * PUT bytes to an upload URL. Image uploads need the OAuth token; video part
 * uploads must not send it (the URL is pre-signed).
 */
async function put(
  url: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  mime: string,
  what: string,
  token?: string,
): Promise<Response> {
  const res = await fetch(url, {
    method: "PUT",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": mime, "content-length": String(size) },
    body,
    duplex: "half",
  } as RequestInit);
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw mapLinkedInError(res.status, { message: t.slice(0, 200) || res.statusText }, what);
  }
  return res;
}

// ---------- media ----------

async function uploadImage(token: string, owner: string, m: MediaRef): Promise<string> {
  const { data } = await li(
    `${API}/rest/images?action=initializeUpload`,
    { method: "POST", headers: headers(token), body: JSON.stringify({ initializeUploadRequest: { owner } }) },
    "LinkedIn image upload",
  );
  const { uploadUrl, image } = data.value ?? {};
  if (!uploadUrl || !image) throw new PlatformError("LinkedIn did not return an image upload URL.", true);
  await put(uploadUrl, await m.open(), m.size, m.mime, "LinkedIn image upload", token);
  return image;
}

/** One step of the video flow: init, then a batch of ranged part PUTs, then finalize, then poll. */
async function videoStep(token: string, owner: string, m: MediaRef, prev: VideoState | undefined): Promise<{ urn: string } | { wait: number; v: VideoState }> {
  let v = prev;
  if (!v) {
    const { data } = await li(
      `${API}/rest/videos?action=initializeUpload`,
      {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({ initializeUploadRequest: { owner, fileSizeBytes: m.size, uploadCaptions: false, uploadThumbnail: false } }),
      },
      "LinkedIn video upload",
    );
    const val = data.value ?? {};
    const instr = (val.uploadInstructions ?? []) as Array<{ uploadUrl: string; firstByte: number; lastByte: number }>;
    if (!val.video || !instr.length) throw new PlatformError("LinkedIn did not return video upload instructions.", true);
    v = {
      urn: val.video,
      token: val.uploadToken ?? "",
      parts: instr.map((p) => ({ u: p.uploadUrl, f: p.firstByte, l: p.lastByte })),
      etags: [],
      phase: "upload",
      polls: 0,
    };
  }

  if (v.phase === "upload") {
    for (const p of planParts(v.parts, v.etags.length)) {
      const len = p.l - p.f + 1;
      const res = await put(p.u, await m.open({ offset: p.f, length: len }), len, "application/octet-stream", "LinkedIn video upload");
      const etag = res.headers.get("etag");
      if (!etag) throw new PlatformError("LinkedIn did not return an upload part id (ETag).", true);
      v = { ...v, etags: [...v.etags, etag] };
    }
    if (v.etags.length < v.parts.length) return { wait: 1000, v };
    await li(
      `${API}/rest/videos?action=finalizeUpload`,
      {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({ finalizeUploadRequest: { video: v.urn, uploadToken: v.token, uploadedPartIds: v.etags } }),
      },
      "LinkedIn video finalize",
    );
    v = { ...v, phase: "poll" };
  }

  const { data } = await li(`${API}/rest/videos/${encodeURIComponent(v.urn)}`, { headers: headers(token) }, "LinkedIn video status");
  if (data.status === "AVAILABLE") return { urn: v.urn };
  if (data.status === "PROCESSING_FAILED") throw new PlatformError("LinkedIn could not process the video. Try a different file.");
  if (v.polls >= MAX_POLLS) throw new PlatformError("LinkedIn video processing timed out.", true);
  return { wait: 5000, v: { ...v, polls: v.polls + 1 } };
}

// ---------- create the post ----------

/**
 * POST /rest/posts has no idempotency mechanism, so a create whose outcome is
 * unknown (5xx, network error) must not go back to the runner as a retryable
 * error: the retry would post a second copy. 409 and 429 mean the write was
 * refused, so those stay retryable.
 */
async function createPost(token: string, body: string): Promise<{ res: Response; data: Json }> {
  const unconfirmed = (why: string) =>
    new PlatformError(`LinkedIn did not confirm the post (${why}). It may have been published: check your profile before retrying, so it isn't posted twice.`);
  let res: Response;
  try {
    res = await fetch(`${API}/rest/posts`, { method: "POST", headers: headers(token), body });
  } catch (e) {
    throw unconfirmed(e instanceof Error ? e.message : "network error");
  }
  const data = await readBody(res);
  if (res.status >= 500) throw unconfirmed(`HTTP ${res.status}${typeof data.message === "string" ? ` ${data.message}` : ""}`);
  if (!res.ok) throw mapLinkedInError(res.status, data, "LinkedIn post failed");
  return { res, data };
}

// ---------- platform ----------

async function run(ctx: PlatformCtx, input: PublishInput): Promise<StepResult> {
  const token = ctx.account.tokens.accessToken;
  const owner = `urn:li:person:${ctx.account.platformUserId}`;
  const images = input.media.filter((m) => m.mime.startsWith("image/"));
  const videos = input.media.filter((m) => m.mime.startsWith("video/"));
  if (images.length + videos.length !== input.media.length) throw new PlatformError("LinkedIn only accepts images and video.");
  if (videos.length && images.length) throw new PlatformError("LinkedIn cannot mix a video with images in one post.");
  if (videos.length > 1) throw new PlatformError("LinkedIn allows one video per post.");
  if (images.length > MAX_IMAGES) throw new PlatformError(`LinkedIn allows at most ${MAX_IMAGES} images per post.`);
  const badImage = images.find((m) => !IMAGE_MIMES.has(m.mime));
  if (badImage) throw new PlatformError(`LinkedIn accepts JPG, PNG and GIF images; ${badImage.filename || "an image"} is ${badImage.mime}.`);
  if (videos.length && videos[0].mime !== VIDEO_MIME) throw new PlatformError(`LinkedIn accepts MP4 video only; this video is ${videos[0].mime}.`);
  if (input.text.length > MAX_CHARS) throw new PlatformError(`LinkedIn posts are limited to ${MAX_CHARS} characters.`);

  const st = input.state as { images?: string[]; video?: VideoState };
  let content: Json | undefined;
  if (images.length) {
    const urns = [...(st.images ?? [])];
    const stop = Math.min(images.length, urns.length + IMAGES_PER_STEP);
    for (let i = urns.length; i < stop; i++) urns.push(await uploadImage(token, owner, images[i]));
    if (urns.length < images.length) return { kind: "wait", afterMs: 1000, state: { images: urns } };
    content = urns.length === 1 ? { media: { id: urns[0] } } : { multiImage: { images: urns.map((id) => ({ id })) } };
  } else if (videos.length) {
    const r = await videoStep(token, owner, videos[0], st.video);
    if ("wait" in r) return { kind: "wait", afterMs: r.wait, state: { video: r.v } };
    content = { media: { id: r.urn } };
  }

  await ctx.beforeCreate?.();
  const { res, data } = await createPost(
    token,
    JSON.stringify({
      author: owner,
      commentary: escapeCommentary(input.text),
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(content && { content }),
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    }),
  );
  const urn = res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? (data.id as string | undefined);
  if (!urn) return { kind: "done", platformPostId: "", url: null };
  return { kind: "done", platformPostId: urn, url: `https://www.linkedin.com/feed/update/${urn}` };
}

export const linkedin: Platform = {
  id: "linkedin",
  name: "LinkedIn",
  appFields: [
    { key: "clientId", label: "Client ID" },
    { key: "clientSecret", label: "Client Secret", secret: true },
  ],
  connect: {
    kind: "oauth",
    authorizeUrl: ({ app, redirectUri, state }) => {
      const u = new URL("https://www.linkedin.com/oauth/v2/authorization");
      u.search = new URLSearchParams({
        response_type: "code",
        client_id: app.clientId,
        redirect_uri: redirectUri,
        state,
        scope: "openid profile w_member_social",
      }).toString();
      return u.toString();
    },
    async exchange({ app, redirectUri, code }): Promise<ConnectedAccount[]> {
      if (!app.clientId || !app.clientSecret) throw new PlatformError("Add your LinkedIn Client ID and Client Secret first.");
      const tr = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: app.clientId,
          client_secret: app.clientSecret,
        }),
      });
      const t = (await tr.json().catch(() => ({}))) as Json;
      if (!tr.ok || !t.access_token) {
        throw new PlatformError(`LinkedIn sign-in failed: ${t.error_description ?? t.error ?? tr.status}`, tr.status >= 500);
      }
      const { data: me } = await li(`${API}/v2/userinfo`, { headers: { authorization: `Bearer ${t.access_token}` } }, "LinkedIn profile lookup");
      return [
        {
          platformUserId: String(me.sub),
          username: null,
          displayName: me.name ?? ([me.given_name, me.family_name].filter(Boolean).join(" ") || null),
          avatarUrl: me.picture ?? null,
          tokens: {
            accessToken: t.access_token,
            refreshToken: t.refresh_token ?? null,
            expiresAt: Date.now() + (Number(t.expires_in) || 5_184_000) * 1000,
          },
        },
      ];
    },
  },
  // Only partner apps get refresh tokens; for everyone else an expiring token means reconnect.
  refresh: async ({ app, tokens }) => {
    if (!tokens.refreshToken) throw new PlatformError("LinkedIn access tokens last about 60 days and cannot be refreshed for this app. Reconnect the account.", false, true);
    const r = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: app.clientId,
        client_secret: app.clientSecret,
      }),
    });
    const t = (await r.json().catch(() => ({}))) as Json;
    if (!r.ok || !t.access_token) {
      const transient = r.status === 429 || r.status >= 500;
      throw new PlatformError(`LinkedIn token refresh failed: ${t.error_description ?? t.error ?? r.status}`, transient, !transient);
    }
    return {
      accessToken: t.access_token,
      refreshToken: t.refresh_token ?? tokens.refreshToken,
      expiresAt: Date.now() + (Number(t.expires_in) || 5_184_000) * 1000,
    };
  },
  publish: async (ctx, input) => {
    try {
      return await run(ctx, input);
    } catch (e) {
      if (e instanceof PlatformError) return { kind: "error", message: e.message, retryable: e.retryable, reconnect: e.reconnect || undefined };
      return { kind: "error", message: e instanceof Error ? e.message : "LinkedIn publish failed", retryable: true };
    }
  },
  limits: { maxChars: MAX_CHARS, maxImages: MAX_IMAGES, allowsVideo: true, textOnly: true },
};
