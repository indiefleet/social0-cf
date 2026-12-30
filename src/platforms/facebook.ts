import type { Platform, ConnectedAccount, StepResult } from "./types";
import { failFrom, graph, GRAPH_VERSION, mapMetaError } from "./meta-common";

const V = GRAPH_VERSION;
const BASE = `https://graph.facebook.com/${V}`;
const SCOPES = "pages_show_list,pages_manage_posts,pages_read_engagement";

const unconfirmed = (why: string) =>
  `Facebook did not confirm the post (${why}). It may have been published: check your Page before retrying, so it isn't posted twice.`;

/**
 * Did the request that creates the post fail in a way that doesn't say whether it was created?
 * Codes 1 and 2 are Meta's "unknown" and "temporary" errors, which also come with a 4xx status.
 * Rate limits (4, 17, 32, 341, 613) are refusals: nothing was posted and a retry is safe.
 */
function outcomeUnknown(status: number, data: any): boolean {
  const code = Number(data?.error?.code);
  return status >= 500 || code === 1 || code === 2;
}

const VIDEO_POLL_MS = 10_000;
const MAX_VIDEO_POLLS = 90;

/**
 * Facebook answers a video upload with its id at once and processes it afterwards: until `video_status`
 * is "ready" it isn't on the Page, and with "error" it never will be.
 */
async function videoStep(token: string, st: { id: string; post: string; url: string; n?: number }): Promise<StepResult> {
  const done = (warning?: string): StepResult => ({ kind: "done", platformPostId: st.post, url: st.url, ...(warning ? { warning } : {}) });
  const n = (st.n ?? 0) + 1;
  const r = await graph(`${BASE}/${encodeURIComponent(st.id)}?fields=status`, { token, bearer: true }).catch(() => null);
  const status = r?.ok ? r.data?.status?.video_status : undefined;
  if (status === "ready") return done();
  if (status === "error") return { kind: "error", message: "Facebook could not process the video, so it was not published. Check the file format (MP4 or MOV works best) and try again.", retryable: false };
  // Never an error: the video was accepted, and trying again could post it twice.
  const refused = r && !r.ok && r.status < 500 && !mapMetaError(r.status, r.data).retryable;
  if (refused || n >= MAX_VIDEO_POLLS) return done("Facebook accepted the video but did not confirm that it is live. Check your Page.");
  return { kind: "wait", afterMs: VIDEO_POLL_MS, state: { phase: "status", ...st, n } };
}

/** `<pageId>_<postId>` the way Graph addresses a post. */
export function facebookPostId(pageId: string, data: { post_id?: string; id?: string }): string | null {
  const raw = data.post_id ?? data.id;
  if (!raw) return null;
  return raw.includes("_") ? raw : `${pageId}_${raw}`;
}

export const facebook: Platform = {
  id: "facebook",
  name: "Facebook Pages",
  appFields: [
    { key: "appId", label: "App ID" },
    { key: "appSecret", label: "App Secret", secret: true },
  ],
  connect: {
    kind: "oauth",
    authorizeUrl: ({ app, redirectUri, state }) => {
      const u = new URL(`https://www.facebook.com/${V}/dialog/oauth`);
      u.search = new URLSearchParams({ client_id: app.appId, redirect_uri: redirectUri, scope: SCOPES, response_type: "code", state }).toString();
      return u.toString();
    },
    async exchange({ app, redirectUri, code }): Promise<ConnectedAccount[]> {
      const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
      const short = await graph(`${BASE}/oauth/access_token?${q({ client_id: app.appId, client_secret: app.appSecret, redirect_uri: redirectUri, code })}`);
      if (!short.ok || !short.data.access_token) throw new Error(mapMetaError(short.status, short.data, "Facebook token exchange failed").message);
      const long = await graph(
        `${BASE}/oauth/access_token?${q({ grant_type: "fb_exchange_token", client_id: app.appId, client_secret: app.appSecret, fb_exchange_token: short.data.access_token })}`,
      );
      // Page tokens made from the short-lived token would stop working within hours.
      if (!long.ok || !long.data.access_token) throw new Error(mapMetaError(long.status, long.data, "Facebook did not return a long-lived token").message);
      const userToken: string = long.data.access_token;
      const pages = await graph(`${BASE}/me/accounts?fields=id,name,access_token,picture.type(large){url}&limit=100`, { token: userToken });
      if (!pages.ok) throw new Error(mapMetaError(pages.status, pages.data, "Could not list your Facebook Pages").message);
      const list: any[] = (pages.data.data ?? []).filter((p: any) => p?.id && p?.access_token);
      if (list.length === 0) throw new Error("No Facebook Pages found. Make sure you are an admin of a Page and granted access to it.");
      // Page tokens derived from a long-lived user token do not expire.
      return list.map((p) => ({
        platformUserId: String(p.id),
        username: null,
        displayName: p.name ?? null,
        avatarUrl: p.picture?.data?.url ?? null,
        tokens: { accessToken: p.access_token, expiresAt: null },
        meta: { pageId: String(p.id) },
      }));
    },
  },
  async publish(ctx, input): Promise<StepResult> {
    const pageId = ctx.account.platformUserId;
    const token = ctx.account.tokens.accessToken;
    const message = input.text.trim();
    const images = input.media.filter((m) => m.mime.startsWith("image/")).slice(0, 10);
    const video = input.media.find((m) => m.mime.startsWith("video/"));
    if (!message && input.media.length === 0) return { kind: "error", message: "Post content is empty", retryable: false };

    const sent = input.state as { phase?: string; id: string; post: string; url: string; n?: number };
    if (sent.phase === "status") return videoStep(token, sent);

    let creating = false;
    const beforeCreate = async () => {
      await ctx.beforeCreate?.();
      creating = true;
    };
    try {
      let res;
      if (images.length > 1) {
        const attached: { media_fbid: string }[] = [];
        for (const img of images) {
          const r = await graph(`${BASE}/${pageId}/photos`, { token, bearer: true, body: { url: img.url, published: false } });
          if (!r.ok || !r.data.id) return failFrom(r.status, r.data, "Facebook rejected a photo. Nothing was posted.");
          attached.push({ media_fbid: r.data.id });
        }
        await beforeCreate();
        res = await graph(`${BASE}/${pageId}/feed`, { token, bearer: true, body: { message, attached_media: attached } });
      } else if (images.length === 1) {
        await beforeCreate();
        res = await graph(`${BASE}/${pageId}/photos`, { token, bearer: true, body: { url: images[0].url, caption: message } });
      } else if (video) {
        await beforeCreate();
        res = await graph(`https://graph-video.facebook.com/${V}/${pageId}/videos`, { token, body: { file_url: video.url, description: message }, form: true });
      } else {
        // The runner passes this platform's own options (platform_options.facebook on /v1).
        const link = typeof input.options.link === "string" && /^https?:\/\//i.test(input.options.link.trim()) ? input.options.link.trim() : undefined;
        await beforeCreate();
        res = await graph(`${BASE}/${pageId}/feed`, { token, bearer: true, body: { message, link } });
      }
      // This request creates the post and has no idempotency key: if Facebook errored on its side,
      // the post may exist, and the runner's automatic retry would publish it a second time.
      creating = false;
      if (outcomeUnknown(res.status, res.data)) return { kind: "error", message: unconfirmed(`HTTP ${res.status} ${mapMetaError(res.status, res.data).message}`), retryable: false };
      if (!res.ok) return failFrom(res.status, res.data);
      const postId = facebookPostId(pageId, res.data);
      if (!postId) return { kind: "error", message: unconfirmed("no post id in the response"), retryable: false };

      if (video && images.length === 0) {
        const id = String(res.data.id ?? postId.split("_").pop());
        return { kind: "wait", afterMs: VIDEO_POLL_MS, state: { phase: "status", id, post: postId, url: `https://www.facebook.com/${pageId}/videos/${id}/` } };
      }
      let url: string | null = `https://www.facebook.com/${postId}`;
      const p = await graph(`${BASE}/${encodeURIComponent(postId)}?fields=permalink_url`, { token, bearer: true }).catch(() => null);
      const link = typeof p?.data?.permalink_url === "string" ? p.data.permalink_url : "";
      if (/^https:\/\//i.test(link)) url = link;
      else if (link.startsWith("/")) url = `https://www.facebook.com${link}`;
      return { kind: "done", platformPostId: postId, url };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      // The create request may have reached Facebook: do not auto-retry and risk a duplicate post.
      // Before it, only unpublished photos were sent, so starting over is safe.
      return creating ? { kind: "error", message: unconfirmed(why), retryable: false } : { kind: "error", message: why, retryable: true };
    }
  },
  limits: { maxChars: 63206, maxImages: 10, allowsVideo: true, textOnly: true },
};
