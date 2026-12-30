import { PlatformError, type Platform, type ConnectedAccount, type StepResult, type Tokens } from "./types";
import { truncate } from "./meta-common";

const API = "https://open.tiktokapis.com/v2";
const MB = 1024 * 1024;
const CHUNK = 10 * MB;
const MAX_CHUNKS = 1000;
/** Chunk PUTs per alarm run; keeps well under the ~45 fetch budget. */
const CHUNKS_PER_STEP = 20;
const MAX_POLLS = 120;

/**
 * TikTok chunk rules: 5-64 MB each, the final chunk may absorb the remainder
 * (up to 128 MB), at most 1000 chunks, total_chunk_count = floor(size / chunk_size).
 * Videos under 20 MB go up whole.
 * Chunks are ~10 MB so one buffered chunk stays far below the 128 MB isolate.
 */
export function planChunks(size: number): { chunkSize: number; total: number } {
  // TikTok counts chunks as floor(size / chunk_size). Below two chunks' worth that floor is 0 or 1,
  // so send the file as one chunk (a single chunk under 20 MB is inside the 64 MB per-chunk cap).
  if (size < 2 * CHUNK) return { chunkSize: size, total: 1 };
  let chunkSize = CHUNK;
  while (Math.floor(size / chunkSize) > MAX_CHUNKS) chunkSize *= 2;
  return { chunkSize, total: Math.floor(size / chunkSize) };
}

/** Byte range of chunk `i` (the last one runs to the end of the file). */
export function chunkRange(size: number, chunkSize: number, total: number, i: number): { start: number; end: number } {
  const start = i * chunkSize;
  return { start, end: i === total - 1 ? size - 1 : start + chunkSize - 1 };
}

const FAIL_REASONS: Record<string, string> = {
  picture_size_check_failed: "Video resolution doesn't meet TikTok's requirements. Use a vertical 9:16 video at 720x1280 or higher.",
  video_size_check_failed: "Video file size exceeds TikTok's limit. Please use a smaller video.",
  video_duration_check_failed: "Video duration doesn't meet TikTok's requirements (3 seconds minimum, 10 minutes maximum).",
  video_format_check_failed: "Video format not supported by TikTok. Please use MP4 or MOV.",
  spam: "TikTok flagged this post as spam. Try again later.",
};

export function tiktokFailMessage(reason?: string): string {
  if (reason && FAIL_REASONS[reason]) return FAIL_REASONS[reason];
  return reason ? `TikTok rejected the post: ${reason.replace(/_/g, " ")}` : "TikTok failed to process the video.";
}

/** Map a TikTok API error object to a message and retry hints. */
export function mapTikTokError(status: number, err: { code?: string; message?: string } | undefined): { message: string; retryable: boolean; reconnect: boolean } {
  const code = err?.code ?? "";
  if (code === "unaudited_client_can_only_post_to_private_accounts") {
    return {
      message:
        "TikTok only lets unaudited apps post privately. Set the privacy level to SELF_ONLY (Only me), or submit your TikTok app for audit to post publicly.",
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

/** The privacy level to post with: the composer sends `privacy`, /v1 clients `privacyLevel`. Defaults to SELF_ONLY. */
export function tiktokPrivacy(o: Record<string, unknown>): string {
  for (const v of [o.privacyLevel, o.privacy]) if (typeof v === "string" && v.trim()) return v.trim();
  return "SELF_ONLY";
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
  if (!data?.access_token) {
    const transient = data.status === 429 || data.status >= 500;
    throw new PlatformError(data.error_description || data.error || "TikTok token request failed", transient, !transient);
  }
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
  return { ...parseTikTokJson(await res.text()), status: res.status };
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
    // TikTok verifies code_challenge as the hex-encoded SHA-256 of the verifier, not base64url.
    pkceEncoding: "hex",
    authorizeUrl: ({ app, redirectUri, state, codeChallenge }) => {
      const u = new URL("https://www.tiktok.com/v2/auth/authorize/");
      u.search = new URLSearchParams({
        client_key: app.clientKey,
        scope: "user.info.basic,video.publish,video.upload",
        response_type: "code",
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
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
    if (!tokens.refreshToken) throw new PlatformError("TikTok refresh failed. Reconnect the account.", false, true);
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
        // The runner passes this platform's own options: { privacy } from the composer, or
        // { privacyLevel, title, ... } from /v1 platform_options.tiktok.
        const o = input.options;
        const creator = await tt("/post/publish/creator_info/query/", token, {});
        if (creator.status >= 400 || isErr(creator.data)) return apiError(creator.status, creator.data);
        const allowed: string[] = creator.data?.data?.privacy_level_options ?? [];
        const privacy = tiktokPrivacy(o);
        if (allowed.length && !allowed.includes(privacy)) {
          return { kind: "error", retryable: false, message: `TikTok does not allow privacy level ${privacy} for this account. Allowed: ${allowed.join(", ")}.` };
        }
        const { chunkSize, total } = planChunks(video.size);
        // A video has one text on TikTok, `title`: its caption. (`description` is for photo posts and was
        // dropped, and the post's own text with it.) A title set on its own goes above the text, if both fit.
        const heading = typeof o.title === "string" ? o.title.trim() : "";
        const both = [heading, input.text.trim()].filter(Boolean).join("\n\n");
        const caption = truncate(both.length > 2200 || input.text.trim().startsWith(heading) ? input.text : both, 2200);
        const init = await tt("/post/publish/video/init/", token, {
          post_info: {
            privacy_level: privacy,
            title: caption || undefined,
            // Listed as required in TikTok's reference.
            brand_content_toggle: false,
            brand_organic_toggle: false,
            disable_comment: o.disableComment === true || undefined,
            disable_duet: o.disableDuet === true || undefined,
            disable_stitch: o.disableStitch === true || undefined,
          },
          source_info: { source: "FILE_UPLOAD", video_size: video.size, chunk_size: chunkSize, total_chunk_count: total },
        });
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
        // Once TikTok has the last chunk it publishes the video, even if its answer got lost. Then only
        // the status can tell: starting over would post the video twice.
        const checkStatus = (): StepResult => ({ kind: "wait", afterMs: 5000, state: { phase: "status", publishId: st.publishId, n: 0 } });
        for (; next < stop; next++) {
          const maybeSent = next === total - 1 && (st.fails ?? 0) > 0;
          const { start, end } = chunkRange(size, chunkSize, total, next);
          // One chunk in memory at a time: the PUT needs a known length.
          let body: ArrayBuffer;
          try {
            body = await new Response(await video.open({ offset: start, length: end - start + 1 })).arrayBuffer();
          } catch (e) {
            if (maybeSent) return checkStatus();
            throw e;
          }
          // The last chunk is what publishes the video: if this run stops here, it must not be sent again.
          if (next === total - 1) await ctx.beforeCreate?.();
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
            if (fails > 4) return maybeSent ? checkStatus() : { kind: "error", retryable: true, message: "TikTok upload kept failing. Try again." };
            return { kind: "wait", afterMs: 5000, state: { ...st, next, fails } };
          }
          if (res.status !== 201 && res.status !== 206 && res.status !== 200) {
            if (maybeSent) return checkStatus();
            return { kind: "error", retryable: false, message: `TikTok rejected an upload chunk (HTTP ${res.status}).` };
          }
        }
        if (next < total) return { kind: "wait", afterMs: 200, state: { ...st, next, fails: 0 } };
        return checkStatus();
      }

      // Every chunk is uploaded, so TikTok is already publishing this video. A retryable error here
      // would send the runner back to init with fresh state and post the video a second time, so any
      // failure to read the status just polls again; only a definite answer ends the delivery.
      let r: { status: number; data: any };
      try {
        r = await tt("/post/publish/status/fetch/", token, { publish_id: st.publishId });
      } catch {
        return poll(st);
      }
      const status: string | undefined = r.data?.data?.status;
      if (status === "FAILED") return { kind: "error", retryable: false, message: tiktokFailMessage(r.data?.data?.fail_reason) };
      if (r.status >= 400 || isErr(r.data)) {
        const f = mapTikTokError(r.status, r.data?.error);
        if (f.retryable) return poll(st);
        return { kind: "error", ...f, retryable: false, message: `${f.message} The video may still be published: check your TikTok profile before retrying.` };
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
