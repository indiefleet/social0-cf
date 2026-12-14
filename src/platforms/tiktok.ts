import type { Platform, ConnectedAccount, StepResult, Tokens } from "./types";
import { truncate } from "./meta-common";

const API = "https://open.tiktokapis.com/v2";
const MB = 1024 * 1024;
const CHUNK = 10 * MB;
const MAX_CHUNKS = 1000;
/**
 * Chunks per alarm run. Each costs two subrequests (ranged R2 read + PUT), and
 * R2/D1 calls count toward the 50-subrequest Free limit as well as fetch().
 */
const CHUNKS_PER_STEP = 10;
const MAX_POLLS = 120;

/**
 * TikTok chunk rules (https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide):
 * 5-64 MB each, total = floor(size / chunk), the final chunk absorbs the
 * remainder (up to 128 MB), 1-1000 chunks. Under 5 MB must go up whole; up to
 * 64 MB may. Chunks are ~10 MB so one buffered chunk stays far below the
 * 128 MB isolate, and anything under one chunk goes up whole.
 */
export function planChunks(size: number): { chunkSize: number; total: number } {
  if (size < CHUNK) return { chunkSize: size, total: 1 };
  let chunkSize = CHUNK;
  while (Math.floor(size / chunkSize) > MAX_CHUNKS) chunkSize *= 2;
  return { chunkSize, total: Math.floor(size / chunkSize) };
}

/** Byte range of chunk `i` (the last one runs to the end of the file). */
export function chunkRange(size: number, chunkSize: number, total: number, i: number): { start: number; end: number } {
  const start = i * chunkSize;
  return { start, end: i === total - 1 ? size - 1 : start + chunkSize - 1 };
}

const UNAUDITED = "unaudited_client_can_only_post_to_private_accounts";

/** `fail_reason` values from https://developers.tiktok.com/doc/content-posting-api-reference-get-video-status */
const FAIL_REASONS: Record<string, string> = {
  file_format_check_failed: "Video format not supported by TikTok. Please use MP4, MOV or WebM.",
  duration_check_failed: "Video duration doesn't meet TikTok's requirements for this account.",
  frame_rate_check_failed: "Video frame rate doesn't meet TikTok's requirements.",
  picture_size_check_failed: "Video resolution doesn't meet TikTok's requirements.",
  internal: "TikTok had an internal error processing the video.",
  publish_cancelled: "The post was cancelled on TikTok.",
  auth_removed: "The TikTok account removed this app's access. Reconnect the account.",
  spam_risk_too_many_posts: "TikTok's daily posting limit for this account was reached. Try again tomorrow.",
  spam_risk_user_banned_from_posting: "TikTok is not letting this account post right now.",
  spam_risk_text: "TikTok flagged the caption as spam. Edit it and try again.",
  spam_risk: "TikTok flagged this post as spam. Try again later.",
};
/** Failures where nothing was posted and a fresh attempt can succeed. */
const RETRYABLE_FAIL_REASONS = new Set(["internal"]);

export function tiktokFailMessage(reason?: string): string {
  if (reason && FAIL_REASONS[reason]) return FAIL_REASONS[reason];
  return reason ? `TikTok rejected the post: ${reason.replace(/_/g, " ")}` : "TikTok failed to process the video.";
}

/** Map a TikTok API error object to a message and retry hints. */
export function mapTikTokError(status: number, err: { code?: string; message?: string } | undefined): { message: string; retryable: boolean; reconnect: boolean } {
  const code = err?.code ?? "";
  if (code === UNAUDITED) {
    return {
      message:
        "TikTok only lets unaudited apps post to private accounts. Make your TikTok account private and post as Only me (SELF_ONLY), or submit your TikTok app for audit to post publicly.",
      retryable: false,
      reconnect: false,
    };
  }
  if (code === "access_token_invalid" || code === "access_token_expired" || status === 401) {
    return { message: "The TikTok access token expired or was revoked. Reconnect the account.", retryable: false, reconnect: true };
  }
  if (code === "scope_not_authorized" || code === "scope_permission_missed") {
    return { message: "TikTok is missing a permission. Reconnect the account and approve video.publish and video.upload.", retryable: false, reconnect: true };
  }
  if (code === "rate_limit_exceeded" || code === "spam_risk_too_many_posts" || code === "spam_risk_user_banned_from_posting") {
    return { message: err?.message || "TikTok rate limit reached. Try again later.", retryable: code === "rate_limit_exceeded", reconnect: false };
  }
  return { message: err?.message || `TikTok error (HTTP ${status})`, retryable: status >= 500 || status === 429, reconnect: false };
}

/** Video ids are 64-bit; quote 16+ digit integers so JSON.parse keeps them exact. */
export function parseTikTokJson(text: string): any {
  if (!text) return {};
  try {
    return JSON.parse(text.replace(/([:[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"'));
  } catch {
    return {};
  }
}

async function tt(path: string, token: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${API}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: parseTikTokJson(await res.text()) };
}

const apiError = (status: number, data: any): StepResult => ({
  kind: "error",
  ...mapTikTokError(status, data?.error),
});
const isErr = (data: any) => !!data?.error?.code && data.error.code !== "ok";

function tokensFrom(data: any, prev?: Tokens): Tokens {
  if (!data?.access_token) throw new Error(data?.error_description || data?.error || "TikTok token request failed");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? prev?.refreshToken ?? null,
    expiresAt: Date.now() + (Number(data.expires_in) || 86400) * 1000,
  };
}

async function tokenCall(app: Record<string, string>, extra: Record<string, string>): Promise<any> {
  const res = await fetch(`${API}/oauth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: app.clientKey, client_secret: app.clientSecret, ...extra }),
  });
  return parseTikTokJson(await res.text());
}

/**
 * TikTok wants the PKCE challenge as the HEX of SHA-256(verifier), not
 * base64url as RFC 7636 says (https://developers.tiktok.com/doc/login-kit-desktop).
 * We are handed the RFC form, which holds the same digest bytes.
 */
export function tiktokCodeChallenge(b64urlChallenge: string): string {
  // 32 digest bytes = 43 unpadded base64url characters.
  if (!/^[A-Za-z0-9_-]{43}$/.test(b64urlChallenge)) throw new Error("Expected an S256 PKCE challenge in base64url form.");
  const b64 = b64urlChallenge.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  let hex = "";
  for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
  return hex;
}

/** Privacy level from the composer (`privacy`) or API callers (`privacyLevel`). */
export function tiktokPrivacy(o: Record<string, unknown>): string {
  const v = typeof o.privacy === "string" && o.privacy ? o.privacy : o.privacyLevel;
  return typeof v === "string" && v ? v : "SELF_ONLY";
}

type UploadState = {
  phase?: "upload" | "status";
  publishId?: string;
  uploadUrl?: string;
  size?: number;
  mime?: string;
  chunkSize?: number;
  total?: number;
  next?: number;
  fails?: number;
  /** Chunk whose last PUT failed without an answer (it may have landed). */
  failedChunk?: number;
  n?: number;
};

export const tiktok: Platform = {
  id: "tiktok",
  name: "TikTok",
  appFields: [
    { key: "clientKey", label: "Client key" },
    { key: "clientSecret", label: "Client secret", secret: true },
  ],
  connect: {
    kind: "oauth",
    authorizeUrl: ({ app, redirectUri, state, codeChallenge }) => {
      const u = new URL("https://www.tiktok.com/v2/auth/authorize/");
      u.search = new URLSearchParams({
        client_key: app.clientKey,
        scope: "user.info.basic,video.publish,video.upload",
        response_type: "code",
        redirect_uri: redirectUri,
        state,
        code_challenge: tiktokCodeChallenge(codeChallenge),
        code_challenge_method: "S256",
      }).toString();
      return u.toString();
    },
    async exchange({ app, redirectUri, code, codeVerifier }): Promise<ConnectedAccount[]> {
      const data = await tokenCall(app, { code, grant_type: "authorization_code", redirect_uri: redirectUri, code_verifier: codeVerifier });
      const tokens = tokensFrom(data);
      const info = await tt("/user/info/?fields=open_id,avatar_url,display_name", tokens.accessToken);
      const user = info.data?.data?.user ?? {};
      const openId = String(user.open_id ?? data.open_id ?? "");
      if (!openId) throw new Error("TikTok did not return an account id");
      return [
        {
          platformUserId: openId,
          username: null,
          displayName: user.display_name ?? null,
          avatarUrl: user.avatar_url ?? null,
          tokens,
          meta: { refreshExpiresAt: Date.now() + (Number(data.refresh_expires_in) || 365 * 86400) * 1000 },
        },
      ];
    },
  },
  async refresh({ app, tokens }) {
    if (!tokens.refreshToken) throw new Error("TikTok refresh failed. Reconnect the account.");
    const data = await tokenCall(app, { grant_type: "refresh_token", refresh_token: tokens.refreshToken });
    return tokensFrom(data, tokens);
  },
  async publish(ctx, input): Promise<StepResult> {
    const token = ctx.account.tokens.accessToken;
    const st = input.state as UploadState;
    try {
      if (!st.phase) {
        const video = input.media.find((m) => m.mime.startsWith("video/"));
        if (!video) {
          const hasImages = input.media.some((m) => m.mime.startsWith("image/"));
          return {
            kind: "error",
            retryable: false,
            message: hasImages
              ? "TikTok photo posts are not supported yet: TikTok only pulls photos from a verified domain, which workers.dev does not have. Attach a video instead."
              : "TikTok requires a video.",
          };
        }
        // The runner already narrows options to this platform's entry.
        const o = input.options;
        const creator = await tt("/post/publish/creator_info/query/", token, {});
        if (creator.status >= 400 || isErr(creator.data)) return apiError(creator.status, creator.data);
        const allowed: string[] = creator.data?.data?.privacy_level_options ?? [];
        const privacy = tiktokPrivacy(o);
        if (allowed.length && !allowed.includes(privacy)) {
          return { kind: "error", retryable: false, message: `TikTok does not allow privacy level ${privacy} for this account. Allowed: ${allowed.join(", ")}.` };
        }
        const { chunkSize, total } = planChunks(video.size);
        // A video post has no description: `title` is the caption (up to 2200 UTF-16 units).
        const caption = truncate(input.text, 2200) || (typeof o.title === "string" ? truncate(o.title, 2200) : "");
        const initWith = (privacyLevel: string) =>
          tt("/post/publish/video/init/", token, {
            post_info: {
              privacy_level: privacyLevel,
              title: caption || undefined,
              disable_comment: o.disableComment === true || undefined,
              disable_duet: o.disableDuet === true || undefined,
              disable_stitch: o.disableStitch === true || undefined,
            },
            source_info: { source: "FILE_UPLOAD", video_size: video.size, chunk_size: chunkSize, total_chunk_count: total },
          });
        let init = await initWith(privacy);
        // Unaudited apps can only post privately; the composer promises "Only me" in that case.
        if (init.data?.error?.code === UNAUDITED && privacy !== "SELF_ONLY" && (!allowed.length || allowed.includes("SELF_ONLY"))) {
          init = await initWith("SELF_ONLY");
        }
        const publishId = init.data?.data?.publish_id;
        const uploadUrl = init.data?.data?.upload_url;
        if (init.status >= 400 || isErr(init.data) || !publishId || !uploadUrl) return apiError(init.status, init.data);
        return { kind: "wait", afterMs: 500, state: { phase: "upload", publishId, uploadUrl, size: video.size, mime: video.mime, chunkSize, total, next: 0, fails: 0 } };
      }

      if (st.phase === "upload") {
        const video = input.media.find((m) => m.mime.startsWith("video/"));
        if (!video) return { kind: "error", retryable: false, message: "TikTok video is no longer available." };
        const { size, chunkSize, total, uploadUrl } = st as Required<UploadState>;
        let next = st.next ?? 0;
        const stop = Math.min(total, next + CHUNKS_PER_STEP);
        for (; next < stop; next++) {
          const { start, end } = chunkRange(size, chunkSize, total, next);
          // One chunk in memory at a time: the PUT needs a known length.
          const body = await new Response(await video.open({ offset: start, length: end - start + 1 })).arrayBuffer();
          let res: Response | null = null;
          try {
            res = await fetch(uploadUrl, {
              method: "PUT",
              headers: { "Content-Type": st.mime ?? video.mime, "Content-Range": `bytes ${start}-${end}/${size}` },
              body,
            });
          } catch {
            /* handled below as a transient failure */
          }
          if (!res || res.status >= 500 || res.status === 429) {
            const fails = (st.fails ?? 0) + 1;
            if (fails > 4) {
              // A lost final chunk may still have completed the upload: never start over from there.
              if (next === total - 1) return { kind: "wait", afterMs: 5000, state: { phase: "status", publishId: st.publishId, n: 0 } };
              return { kind: "error", retryable: true, message: "TikTok upload kept failing. Try again." };
            }
            return { kind: "wait", afterMs: 5000, state: { ...st, next, fails, failedChunk: next } };
          }
          if (res.status !== 201 && res.status !== 206 && res.status !== 200) {
            // The final chunk may have landed before its response was lost: TikTok then refuses the
            // re-send, and the post is already processing. Check its status instead of starting over.
            if (next === total - 1 && st.failedChunk === next) return { kind: "wait", afterMs: 5000, state: { phase: "status", publishId: st.publishId, n: 0 } };
            // Expired URL (403), lost upload task (404) or out-of-sync range (416): nothing was
            // posted, so a fresh init is safe. Anything else is a request we got wrong.
            const restart = res.status === 403 || res.status === 404 || res.status === 416;
            return { kind: "error", retryable: restart, message: `TikTok rejected an upload chunk (HTTP ${res.status}).` };
          }
        }
        if (next < total) return { kind: "wait", afterMs: 200, state: { ...st, next, fails: 0 } };
        return { kind: "wait", afterMs: 5000, state: { phase: "status", publishId: st.publishId, n: 0 } };
      }

      // From here on the video is with TikTok. A retryable error would make the runner
      // start over and upload it a second time, so transient trouble keeps polling.
      let r: { status: number; data: any };
      try {
        r = await tt("/post/publish/status/fetch/", token, { publish_id: st.publishId });
      } catch {
        return poll(st);
      }
      const status: string | undefined = r.data?.data?.status;
      if (status === "FAILED") {
        const reason: string | undefined = r.data?.data?.fail_reason;
        return {
          kind: "error",
          retryable: !!reason && RETRYABLE_FAIL_REASONS.has(reason),
          reconnect: reason === "auth_removed",
          message: tiktokFailMessage(reason),
        };
      }
      if (r.status >= 400 || isErr(r.data)) {
        const e = mapTikTokError(r.status, r.data?.error);
        if (e.retryable) return poll(st);
        return { kind: "error", ...e, retryable: false };
      }
      if (status === "PUBLISH_COMPLETE") {
        const ids = r.data?.data?.publicaly_available_post_id;
        const id = Array.isArray(ids) ? ids[0] : ids;
        const vid = typeof id === "string" && /^\d{10,}$/.test(id) ? id : null;
        // Private (SELF_ONLY) posts have no public id.
        return { kind: "done", platformPostId: vid ?? `ttpub:${st.publishId}`, url: vid ? `https://www.tiktok.com/@/video/${vid}` : null };
      }
      return poll(st);
    } catch (e) {
      return { kind: "error", retryable: true, message: e instanceof Error ? e.message : String(e) };
    }
  },
  limits: { maxChars: 2200, maxImages: 0, allowsVideo: true, textOnly: false },
};

function poll(st: UploadState): StepResult {
  const n = (st.n ?? 0) + 1;
  if (n > MAX_POLLS) {
    return { kind: "error", retryable: false, message: "TikTok was still processing this video after 10 minutes. Check your TikTok profile before retrying: it may still appear." };
  }
  return { kind: "wait", afterMs: 5000, state: { ...st, n } };
}
