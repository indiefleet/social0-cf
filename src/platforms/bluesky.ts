import {
  PlatformError,
  type AccountRecord,
  type ConnectedAccount,
  type Platform,
  type PlatformCtx,
  type PublishInput,
  type StepResult,
  type Tokens,
} from "./types";

const DEFAULT_SERVICE = "https://bsky.social";
const VIDEO_SERVICE = "https://video.bsky.app";
const MAX_GRAPHEMES = 300;
const MAX_IMAGE_BYTES = 1_000_000;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_VIDEO_POLLS = 100;
const MAX_MENTIONS = 10;

/** Thrown when the PDS says the session JWT is dead, so publish can mint a new one and retry once. */
class SessionExpired extends PlatformError {}

// ---------- rich text ----------

export type Span = { start: number; end: number; kind: "link" | "mention" | "tag"; value: string };

const enc = new TextEncoder();
const byteLen = (s: string) => enc.encode(s).length;

export function graphemeLength(text: string): number {
  let n = 0;
  for (const _ of new Intl.Segmenter().segment(text)) n++;
  return n;
}

function trimUrl(url: string): string {
  let u = url;
  for (;;) {
    const last = u[u.length - 1];
    if (last && ".,;:!?'\"".includes(last)) u = u.slice(0, -1);
    else if (last === ")" && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) u = u.slice(0, -1);
    else if (last === "]" && (u.match(/\[/g)?.length ?? 0) < (u.match(/\]/g)?.length ?? 0)) u = u.slice(0, -1);
    else return u;
  }
}

/** Find links, @mentions and #hashtags. Offsets are UTF-16 code units; value is the uri / handle / tag. */
export function findSpans(text: string): Span[] {
  const spans: Span[] = [];
  const overlaps = (s: number, e: number) => spans.some((p) => s < p.end && e > p.start);

  for (const m of text.matchAll(/https?:\/\/[^\s<>]+/gi)) {
    const url = trimUrl(m[0]);
    if (url.length > "https://".length) spans.push({ start: m.index!, end: m.index! + url.length, kind: "link", value: url });
  }
  for (const m of text.matchAll(/(^|[\s(])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)/gi)) {
    const start = m.index! + m[1].length;
    const end = start + 1 + m[2].length;
    if (!overlaps(start, end)) spans.push({ start, end, kind: "mention", value: m[2].toLowerCase() });
  }
  for (const m of text.matchAll(/(^|\s)#([^\d\s#][^\s#]*)/gu)) {
    const tag = m[2].replace(/\p{P}+$/u, "");
    const start = m.index! + m[1].length;
    const end = start + 1 + tag.length;
    if (tag && graphemeLength(tag) <= 64 && !overlaps(start, end)) spans.push({ start, end, kind: "tag", value: tag });
  }
  return spans.sort((a, b) => a.start - b.start);
}

type Facet = { index: { byteStart: number; byteEnd: number }; features: Array<Record<string, string>> };

/** Spans -> app.bsky.richtext.facet records with UTF-8 byte offsets. Mentions whose handle does not resolve are left as plain text. */
export async function buildFacets(
  text: string,
  resolveHandle: (handle: string) => Promise<string | null>,
): Promise<Facet[]> {
  const facets: Facet[] = [];
  const dids = new Map<string, string | null>();
  let lookups = 0;
  for (const s of findSpans(text)) {
    let feature: Record<string, string> | null = null;
    if (s.kind === "link") feature = { $type: "app.bsky.richtext.facet#link", uri: s.value };
    else if (s.kind === "tag") feature = { $type: "app.bsky.richtext.facet#tag", tag: s.value };
    else {
      if (!dids.has(s.value)) dids.set(s.value, lookups++ < MAX_MENTIONS ? await resolveHandle(s.value) : null);
      const did = dids.get(s.value);
      if (did) feature = { $type: "app.bsky.richtext.facet#mention", did };
    }
    if (!feature) continue;
    const byteStart = byteLen(text.slice(0, s.start));
    facets.push({ index: { byteStart, byteEnd: byteStart + byteLen(text.slice(s.start, s.end)) }, features: [feature] });
  }
  return facets;
}

// ---------- http + session ----------

export function jwtExpiry(jwt: string): number | null {
  try {
    const payload = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function normalizeService(v?: string | null): string {
  const s = (v ?? "").trim().replace(/\/+$/, "");
  if (!s) return DEFAULT_SERVICE;
  if (!/^https:\/\/[^\s/]+$/i.test(s)) throw new PlatformError("The PDS URL must look like https://bsky.social");
  return s;
}

type Json = Record<string, any>;

async function call(url: string, init: RequestInit = {}): Promise<{ res: Response; data: Json }> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as Json;
  return { res, data };
}

const auth = (jwt: string) => ({ authorization: `Bearer ${jwt}` });

/** Map a failed XRPC response to a PlatformError. */
export function bskyError(status: number, data: Json, what: string): PlatformError {
  const code = typeof data.error === "string" ? data.error : "";
  const detail = typeof data.message === "string" && data.message ? data.message : code || `HTTP ${status}`;
  const msg = `${what}: ${detail}`;
  if (code === "ExpiredToken" || code === "InvalidToken" || (status === 401 && code !== "AuthenticationRequired")) {
    return new SessionExpired(msg, true);
  }
  if (status === 401 || code === "AuthenticationRequired" || code === "AccountTakedown") return new PlatformError(msg, false, true);
  if (status === 429 || status >= 500) return new PlatformError(msg, true);
  return new PlatformError(msg);
}

async function createSession(base: string, identifier: string, password: string) {
  const { res, data } = await call(`${base}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier, password }),
  });
  if (!res.ok) {
    if (data.error === "AuthFactorTokenRequired") {
      throw new PlatformError("This account needs an email code to sign in. Create an app password in Bluesky settings and use that instead.");
    }
    if (res.status === 400 || res.status === 401) {
      throw new PlatformError(`Bluesky rejected the identifier or app password: ${data.message ?? data.error ?? res.status}`, false, true);
    }
    throw bskyError(res.status, data, "Bluesky login failed");
  }
  return data as { accessJwt: string; refreshJwt: string; did: string; handle: string };
}

function toTokens(s: { accessJwt: string; refreshJwt: string }, secret: string | null | undefined): Tokens {
  return { accessToken: s.accessJwt, refreshToken: s.refreshJwt, expiresAt: jwtExpiry(s.accessJwt), secret: secret ?? null };
}

const serviceOf = (a: AccountRecord) => normalizeService(a.meta?.service as string | undefined);
const identifierOf = (a: AccountRecord) => (a.meta?.identifier as string | undefined) ?? a.username ?? a.platformUserId;

/** New tokens for an account: refreshSession first, then a fresh login with the stored app password. */
async function renew(account: AccountRecord, tokens: Tokens, useRefresh: boolean): Promise<Tokens> {
  const base = serviceOf(account);
  if (useRefresh && tokens.refreshToken) {
    const { res, data } = await call(`${base}/xrpc/com.atproto.server.refreshSession`, {
      method: "POST",
      headers: auth(tokens.refreshToken),
    });
    if (res.ok && data.accessJwt) return toTokens(data as { accessJwt: string; refreshJwt: string }, tokens.secret);
  }
  if (!tokens.secret) throw new PlatformError("Bluesky session expired and no app password is stored. Reconnect the account.", false, true);
  return toTokens(await createSession(base, identifierOf(account), tokens.secret), tokens.secret);
}

async function ensureSession(ctx: PlatformCtx, force: boolean) {
  let t = ctx.account.tokens;
  const exp = jwtExpiry(t.accessToken);
  if (force || !exp || exp - Date.now() < 120_000) {
    t = await renew(ctx.account, t, !force);
    await ctx.saveTokens(t);
  }
  return { jwt: t.accessToken, did: ctx.account.platformUserId, base: serviceOf(ctx.account) };
}

// ---------- media ----------

async function uploadImage(base: string, jwt: string, m: PublishInputMedia, n: number): Promise<unknown> {
  if (m.size > MAX_IMAGE_BYTES) {
    throw new PlatformError(
      `Image ${n} is ${(m.size / 1000).toFixed(0)} KB; Bluesky accepts at most 1 MB per image. Resize or compress it and try again.`,
    );
  }
  const { res, data } = await call(`${base}/xrpc/com.atproto.repo.uploadBlob`, {
    method: "POST",
    headers: { ...auth(jwt), "content-type": m.mime, "content-length": String(m.size) },
    body: await m.open(),
    duplex: "half",
  } as RequestInit);
  if (!res.ok) throw bskyError(res.status, data, `Bluesky rejected image ${n}`);
  if (!data.blob) throw new PlatformError(`Bluesky did not return image ${n}'s blob.`, true);
  return data.blob;
}

type PublishInputMedia = PublishInput["media"][number];

async function resolvePds(did: string): Promise<{ url: string; did: string } | null> {
  const docUrl = did.startsWith("did:plc:")
    ? `https://plc.directory/${encodeURIComponent(did)}`
    : did.startsWith("did:web:")
      ? `https://${did.slice("did:web:".length).replace(/:/g, "%3A")}/.well-known/did.json`
      : null;
  if (!docUrl) return null;
  const { res, data } = await call(docUrl);
  if (!res.ok) return null;
  const svc = (data.service as Array<{ id?: string; type?: string; serviceEndpoint?: string }> | undefined)?.find(
    (s) => s.type === "AtprotoPersonalDataServer" && s.id?.endsWith("#atproto_pds"),
  );
  if (!svc?.serviceEndpoint?.startsWith("https://")) return null;
  return { url: svc.serviceEndpoint.replace(/\/$/, ""), did: `did:web:${new URL(svc.serviceEndpoint).hostname}` };
}

const VIDEO_ERRORS: Record<string, string> = {
  unconfirmed_email: "Bluesky requires a confirmed email to upload videos. Verify it at bsky.app/settings.",
  video_too_large: "Video exceeds Bluesky's size limit. Use a smaller video.",
  invalid_format: "Bluesky does not support this video format. Use MP4 or MOV.",
  processing_failed: "Bluesky failed to process the video. Try a different or shorter video.",
};

/** Start the video-service upload; returns the job to poll. Uses one streamed request, no buffering. */
async function startVideo(base: string, jwt: string, did: string, m: PublishInputMedia): Promise<{ jobId: string; blob?: unknown }> {
  if (m.size > MAX_VIDEO_BYTES) {
    throw new PlatformError(`Video is ${(m.size / 1024 / 1024).toFixed(1)} MB; Bluesky accepts at most 100 MB.`);
  }
  const pds = await resolvePds(did);
  if (!pds) throw new PlatformError("Could not resolve your Bluesky account's server for video upload.", true);
  const q = new URLSearchParams({ aud: pds.did, lxm: "com.atproto.repo.uploadBlob" });
  const sa = await call(`${base}/xrpc/com.atproto.server.getServiceAuth?${q}`, { headers: auth(jwt) });
  if (!sa.res.ok || !sa.data.token) throw bskyError(sa.res.status, sa.data, "Bluesky video service auth failed");

  const name = m.filename || "video.mp4";
  const { res, data } = await call(
    `${VIDEO_SERVICE}/xrpc/app.bsky.video.uploadVideo?did=${encodeURIComponent(did)}&name=${encodeURIComponent(name)}`,
    {
      method: "POST",
      headers: { ...auth(sa.data.token), "content-type": m.mime || "video/mp4", "content-length": String(m.size) },
      body: await m.open(),
      duplex: "half",
    } as RequestInit,
  );
  // 409 already_exists still carries the job (and blob once it completed).
  if (!res.ok && data.error !== "already_exists") {
    throw new PlatformError(
      VIDEO_ERRORS[data.error] ?? `Bluesky video upload failed: ${data.message ?? data.error ?? res.status}`,
      res.status === 429 || res.status >= 500,
    );
  }
  const status = data.jobStatus ?? data;
  const jobId = status.jobId ?? data.jobId;
  if (!jobId && !status.blob) throw new PlatformError("Bluesky did not return a video job.", true);
  return { jobId, blob: status.blob };
}

/** One poll of the (public) job status endpoint. */
async function pollVideo(jobId: string): Promise<{ done: true; blob: unknown } | { done: false }> {
  const { res, data } = await call(
    `${VIDEO_SERVICE}/xrpc/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(jobId)}`,
  );
  if (!res.ok) {
    if (res.status === 429 || res.status >= 500) return { done: false };
    throw new PlatformError(`Bluesky video status check failed: ${data.message ?? data.error ?? res.status}`);
  }
  const js = data.jobStatus ?? data;
  if (js.state === "JOB_STATE_COMPLETED") {
    if (!js.blob) throw new PlatformError("Bluesky finished the video but returned no blob. Try again.", true);
    return { done: true, blob: js.blob };
  }
  if (js.state === "JOB_STATE_FAILED" || js.error) {
    throw new PlatformError(VIDEO_ERRORS[js.error] ?? `Bluesky video processing failed: ${js.message ?? js.error ?? "unknown error"}`);
  }
  return { done: false };
}

// ---------- publish ----------

async function run(ctx: PlatformCtx, input: PublishInput, force: boolean): Promise<StepResult> {
  const { jwt, did, base } = await ensureSession(ctx, force);
  const wait = (afterMs: number, state: Record<string, unknown>): StepResult => ({ kind: "wait", afterMs, state });

  const images = input.media.filter((m) => m.mime.startsWith("image/"));
  const videos = input.media.filter((m) => m.mime.startsWith("video/"));
  if (videos.length > 1) throw new PlatformError("Bluesky allows one video per post.");
  if (videos.length && images.length) throw new PlatformError("Bluesky cannot mix a video with images in one post.");
  if (images.length > 4) throw new PlatformError("Bluesky allows at most 4 images per post.");
  if (graphemeLength(input.text) > MAX_GRAPHEMES) throw new PlatformError(`Bluesky posts are limited to ${MAX_GRAPHEMES} characters.`);

  let embed: Record<string, unknown> | undefined;
  if (videos.length) {
    const st = input.state as { jobId?: string; polls?: number };
    let blob: unknown;
    if (!st.jobId) {
      const job = await startVideo(base, jwt, did, videos[0]);
      if (!job.blob) return wait(3000, { jobId: job.jobId, polls: 0 });
      blob = job.blob;
    } else {
      const r = await pollVideo(st.jobId);
      if (!r.done) {
        const polls = (st.polls ?? 0) + 1;
        if (polls > MAX_VIDEO_POLLS) throw new PlatformError("Bluesky video processing timed out. Try a shorter or smaller video.", true);
        return wait(3000, { jobId: st.jobId, polls });
      }
      blob = r.blob;
    }
    embed = { $type: "app.bsky.embed.video", video: blob, alt: "" };
  } else if (images.length) {
    const out: Array<{ alt: string; image: unknown }> = [];
    for (let i = 0; i < images.length; i++) out.push({ alt: "", image: await uploadImage(base, jwt, images[i], i + 1) });
    embed = { $type: "app.bsky.embed.images", images: out };
  }

  const facets = await buildFacets(input.text, async (handle) => {
    const { res, data } = await call(`${base}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`);
    return res.ok && typeof data.did === "string" ? data.did : null;
  });
  const record: Record<string, unknown> = { $type: "app.bsky.feed.post", text: input.text, createdAt: new Date().toISOString() };
  if (facets.length) record.facets = facets;
  if (embed) record.embed = embed;

  const { res, data } = await call(`${base}/xrpc/com.atproto.repo.createRecord`, {
    method: "POST",
    headers: { ...auth(jwt), "content-type": "application/json" },
    body: JSON.stringify({ repo: did, collection: "app.bsky.feed.post", record }),
  });
  if (!res.ok || !data.uri) throw bskyError(res.status, data, "Bluesky post failed");
  const rkey = String(data.uri).split("/").pop();
  return { kind: "done", platformPostId: data.uri, url: rkey ? `https://bsky.app/profile/${ctx.account.username || did}/post/${rkey}` : null };
}

export const bluesky: Platform = {
  id: "bluesky",
  name: "Bluesky",
  appFields: [],
  connect: {
    kind: "credentials",
    fields: [
      { key: "identifier", label: "Handle or email", help: "For example you.bsky.social" },
      { key: "appPassword", label: "App password", secret: true, help: "Create one at bsky.app/settings/app-passwords. Never use your main password." },
      { key: "service", label: "PDS URL (optional)", help: "Leave empty for bsky.social.", optional: true },
    ],
    async verify(values): Promise<ConnectedAccount[]> {
      const identifier = values.identifier?.trim().replace(/^@/, "");
      const appPassword = values.appPassword?.trim();
      if (!identifier || !appPassword) throw new PlatformError("Enter your handle and an app password.");
      const base = normalizeService(values.service);
      const s = await createSession(base, identifier, appPassword);
      const p = await call(`${base}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(s.did)}`, { headers: auth(s.accessJwt) });
      return [
        {
          platformUserId: s.did,
          username: s.handle,
          displayName: (p.data.displayName as string | undefined) || s.handle,
          avatarUrl: (p.data.avatar as string | undefined) ?? null,
          tokens: toTokens(s, appPassword),
          meta: { service: base, identifier },
        },
      ];
    },
  },
  refresh: ({ tokens, account }) => renew(account, tokens, true),
  publish: async (ctx, input) => {
    try {
      try {
        return await run(ctx, input, false);
      } catch (e) {
        if (!(e instanceof SessionExpired)) throw e;
        return await run(ctx, input, true);
      }
    } catch (e) {
      if (e instanceof PlatformError) return { kind: "error", message: e.message, retryable: e.retryable, reconnect: e.reconnect || undefined };
      return { kind: "error", message: e instanceof Error ? e.message : "Bluesky publish failed", retryable: true };
    }
  },
  limits: { maxChars: MAX_GRAPHEMES, maxImages: 4, allowsVideo: true, textOnly: true },
};
