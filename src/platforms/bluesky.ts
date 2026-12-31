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
const POST_NSID = "app.bsky.feed.post";
/** app.bsky.feed.post text: maxGraphemes 300, maxLength 3000 (UTF-8 bytes). */
const MAX_GRAPHEMES = 300;
const MAX_TEXT_BYTES = 3000;
/** app.bsky.embed.images#image maxSize. */
const MAX_IMAGE_BYTES = 2_000_000;
/** app.bsky.embed.video maxSize. */
const MAX_VIDEO_BYTES = 300_000_000;
/** app.bsky.richtext.facet#tag: maxGraphemes 64, maxLength 640 bytes. */
const MAX_TAG_GRAPHEMES = 64;
const MAX_TAG_BYTES = 640;
const MAX_VIDEO_POLLS = 100;
const MAX_MENTIONS = 10;
/**
 * The video service keeps the service token and uses it to upload the processed
 * blob to the PDS, so it must outlive processing (docs recommend 30 minutes; the
 * lexicon default is 60 s).
 */
const SERVICE_AUTH_TTL_S = 30 * 60;
/** createRecord attempts whose outcome we could not confirm before giving up. */
const MAX_CREATE_ATTEMPTS = 3;
const VERIFY_DELAY_MS = 15_000;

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

/** Ends at Chinese and Japanese punctuation too: `https://x.com/a。` linked to an address with the full stop in it. */
const LINK = /https?:\/\/[^\s<>\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f\u2026]+/gi;

/** Find links, @mentions and #hashtags. Offsets are UTF-16 code units; value is the uri / handle / tag. */
export function findSpans(text: string): Span[] {
  const spans: Span[] = [];
  const overlaps = (s: number, e: number) => spans.some((p) => s < p.end && e > p.start);

  for (const m of text.matchAll(LINK)) {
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
    if (tag && graphemeLength(tag) <= MAX_TAG_GRAPHEMES && byteLen(tag) <= MAX_TAG_BYTES && !overlaps(start, end)) spans.push({ start, end, kind: "tag", value: tag });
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

// ---------- record keys ----------

const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

/**
 * A record key in atproto TID syntax: 64 bits (top bit 0, 53 bits of microseconds
 * since the epoch, 10-bit random clock id) as 13 base32-sortable characters.
 * Choosing the rkey ourselves makes createRecord idempotent: a repo holds at most
 * one record per key, so a retried create can never produce a second post.
 */
export function newTid(nowMs = Date.now()): string {
  const [subMs, clock] = crypto.getRandomValues(new Uint16Array(2));
  const micros = (BigInt(Math.floor(nowMs)) * 1000n + BigInt(subMs % 1000)) & ((1n << 53n) - 1n);
  let v = (micros << 10n) | BigInt(clock & 0x3ff);
  let out = "";
  for (let i = 0; i < 13; i++) {
    out = TID_ALPHABET[Number(v & 31n)] + out;
    v >>= 5n;
  }
  return out;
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
      `Image ${n} is ${(m.size / 1000).toFixed(0)} KB; Bluesky accepts at most ${MAX_IMAGE_BYTES / 1_000_000} MB per image. Resize or compress it and try again.`,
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
    throw new PlatformError(`Video is ${(m.size / 1_000_000).toFixed(1)} MB; Bluesky accepts at most ${MAX_VIDEO_BYTES / 1_000_000} MB.`);
  }
  const pds = await resolvePds(did);
  if (!pds) throw new PlatformError("Could not resolve your Bluesky account's server for video upload.", true);
  const q = new URLSearchParams({
    aud: pds.did,
    lxm: "com.atproto.repo.uploadBlob",
    exp: String(Math.floor(Date.now() / 1000) + SERVICE_AUTH_TTL_S),
  });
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
  const status = (data.jobStatus ?? data) as Json;
  // 409 already_exists still carries the job (and the blob once processed): use it whenever present.
  if (!res.ok && data.error !== "already_exists" && !status.blob) {
    throw new PlatformError(
      VIDEO_ERRORS[data.error] ?? `Bluesky video upload failed: ${data.message ?? data.error ?? res.status}`,
      res.status === 429 || res.status >= 500,
    );
  }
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
  const js = (data.jobStatus ?? data) as Json;
  // A job for a video the service already processed reports already_exists but still carries its blob.
  if (js.blob) return { done: true, blob: js.blob };
  if (js.state === "JOB_STATE_COMPLETED") {
    if (!js.blob) throw new PlatformError("Bluesky finished the video but returned no blob. Try again.", true);
    return { done: true, blob: js.blob };
  }
  if (js.state === "JOB_STATE_FAILED" || js.error) {
    throw new PlatformError(VIDEO_ERRORS[js.error] ?? `Bluesky video processing failed: ${js.message ?? js.error ?? "unknown error"}`);
  }
  return { done: false };
}

// ---------- create the post (idempotent) ----------

/** A post whose createRecord outcome is not yet confirmed. Kept in wait state so the retry sends the same rkey and record. */
type PendingPost = { rkey: string; record: Record<string, unknown>; tries: number };

type Session = { jwt: string; did: string; base: string };

/** One createRecord. Returns the uri, or null when the outcome is unknown (5xx, network error, malformed 2xx). */
async function createPost(s: Session, p: PendingPost): Promise<string | null> {
  let r: { res: Response; data: Json };
  try {
    r = await call(`${s.base}/xrpc/com.atproto.repo.createRecord`, {
      method: "POST",
      headers: { ...auth(s.jwt), "content-type": "application/json" },
      body: JSON.stringify({ repo: s.did, collection: POST_NSID, rkey: p.rkey, record: p.record }),
    });
  } catch {
    return null;
  }
  if (r.res.ok && typeof r.data.uri === "string") return r.data.uri;
  if (r.res.ok || r.res.status >= 500) return null;
  throw bskyError(r.res.status, r.data, "Bluesky post failed");
}

/** Look the post up by rkey: its uri if it exists, null if the PDS says it does not, undefined if we can't tell. */
async function findPost(s: Session, rkey: string): Promise<string | null | undefined> {
  const q = new URLSearchParams({ repo: s.did, collection: POST_NSID, rkey });
  try {
    const { res, data } = await call(`${s.base}/xrpc/com.atproto.repo.getRecord?${q}`);
    if (res.ok && typeof data.uri === "string") return data.uri;
    if (data.error === "RecordNotFound") return null;
  } catch {
    // Network failure: unknown.
  }
  return undefined;
}

/**
 * Create the post exactly once. When a create's outcome is unknown, wait and check
 * for the record by its rkey before sending it again; never hand an unconfirmed
 * create back to the runner as a retryable error (that retry would mint a new rkey).
 */
async function publishRecord(ctx: PlatformCtx, s: Session, p: PendingPost): Promise<StepResult> {
  const done = (uri: string): StepResult => {
    const rkey = uri.split("/").pop();
    return { kind: "done", platformPostId: uri, url: rkey ? `https://bsky.app/profile/${ctx.account.username || s.did}/post/${rkey}` : null };
  };

  let uri: string | null = null;
  const existing = p.tries > 0 ? await findPost(s, p.rkey) : null;
  if (existing) return done(existing);
  if (existing === null) {
    try {
      uri = await createPost(s, p);
    } catch (e) {
      // A rejected re-send may mean the earlier attempt landed in the meantime.
      if (p.tries > 0 && !(e instanceof SessionExpired)) {
        const again = await findPost(s, p.rkey);
        if (again) return done(again);
      }
      throw e;
    }
    if (uri) return done(uri);
  }

  const tries = p.tries + 1;
  if (tries >= MAX_CREATE_ATTEMPTS) {
    throw new PlatformError(
      "Bluesky did not confirm whether the post was created. Check your profile before retrying, so it isn't posted twice.",
    );
  }
  return { kind: "wait", afterMs: VERIFY_DELAY_MS * tries, state: { post: { ...p, tries } } };
}

// ---------- publish ----------

async function run(ctx: PlatformCtx, input: PublishInput, force: boolean): Promise<StepResult> {
  const session = await ensureSession(ctx, force);
  const { jwt, did, base } = session;
  const pending = (input.state as { post?: PendingPost }).post;
  if (pending) return publishRecord(ctx, session, pending);
  const wait = (afterMs: number, state: Record<string, unknown>): StepResult => ({ kind: "wait", afterMs, state });

  const images = input.media.filter((m) => m.mime.startsWith("image/"));
  const videos = input.media.filter((m) => m.mime.startsWith("video/"));
  if (videos.length > 1) throw new PlatformError("Bluesky allows one video per post.");
  if (videos.length && images.length) throw new PlatformError("Bluesky cannot mix a video with images in one post.");
  if (images.length > 4) throw new PlatformError("Bluesky allows at most 4 images per post.");
  if (graphemeLength(input.text) > MAX_GRAPHEMES) throw new PlatformError(`Bluesky posts are limited to ${MAX_GRAPHEMES} characters.`);
  if (byteLen(input.text) > MAX_TEXT_BYTES) {
    throw new PlatformError(`This post is ${byteLen(input.text)} bytes; Bluesky limits post text to ${MAX_TEXT_BYTES} bytes. Shorten it (emoji take several bytes each).`);
  }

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
  const record: Record<string, unknown> = { $type: POST_NSID, text: input.text, createdAt: new Date().toISOString() };
  if (facets.length) record.facets = facets;
  if (embed) record.embed = embed;

  await ctx.beforeCreate?.();
  return publishRecord(ctx, session, { rkey: newTid(), record, tries: 0 });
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
      // An unconfirmed post must be retried under the same rkey: starting over could post it twice.
      const keepState = !!(input.state as { post?: PendingPost }).post || undefined;
      if (e instanceof PlatformError) return { kind: "error", message: e.message, retryable: e.retryable, reconnect: e.reconnect || undefined, keepState };
      return { kind: "error", message: e instanceof Error ? e.message : "Bluesky publish failed", retryable: true, keepState };
    }
  },
  limits: { maxChars: MAX_GRAPHEMES, maxImages: 4, allowsVideo: true, textOnly: true },
};
