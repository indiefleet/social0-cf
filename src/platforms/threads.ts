import { META_REFRESH_AHEAD_MS } from "./meta-common";
import type { Platform, ConnectedAccount, MediaRef } from "./types";
import { containerStep, graph, mapMetaError, refreshError, truncate, type ContainerPlan } from "./meta-common";

const BASE = "https://graph.threads.net/v1.0";
const isVideo = (m: MediaRef) => m.mime.startsWith("video/");
const expiry = (s?: number) => Date.now() + (s ?? 60 * 24 * 3600) * 1000;

/** Container bodies for a post: text, one image/video, or a carousel of up to 10. */
export function threadsPlan(text: string, media: MediaRef[]): ContainerPlan {
  const caption = truncate(text, 500);
  const items = media.slice(0, 10);
  const kind = (m: MediaRef) => ({ media_type: isVideo(m) ? "VIDEO" : "IMAGE", [isVideo(m) ? "video_url" : "image_url"]: m.url });
  if (items.length > 1) {
    return {
      children: items.map((m) => ({ ...kind(m), is_carousel_item: true })),
      main: (ids) => ({ media_type: "CAROUSEL", children: ids.join(","), text: caption }),
    };
  }
  const m = items[0];
  if (m) return { main: () => ({ ...kind(m), text: caption }) };
  return { main: () => ({ media_type: "TEXT", text: caption }) };
}

export const threads: Platform = {
  id: "threads",
  name: "Threads",
  appFields: [
    { key: "appId", label: "Threads App ID" },
    { key: "appSecret", label: "Threads App Secret", secret: true },
  ],
  connect: {
    kind: "oauth",
    authorizeUrl: ({ app, redirectUri, state }) => {
      const u = new URL("https://threads.net/oauth/authorize");
      u.search = new URLSearchParams({
        client_id: app.appId,
        redirect_uri: redirectUri,
        scope: "threads_basic,threads_content_publish",
        response_type: "code",
        state,
      }).toString();
      return u.toString();
    },
    async exchange({ app, redirectUri, code }): Promise<ConnectedAccount[]> {
      const short = await graph("https://graph.threads.net/oauth/access_token", {
        body: { client_id: app.appId, client_secret: app.appSecret, grant_type: "authorization_code", redirect_uri: redirectUri, code },
        form: true,
      });
      if (!short.ok || !short.data.access_token) throw new Error(mapMetaError(short.status, short.data, "Threads token exchange failed").message);
      let token: string = short.data.access_token;
      const long = await graph(
        `https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret=${encodeURIComponent(app.appSecret)}`,
        { token },
      );
      // The first token lasts an hour: an account saved with it would stop working before most scheduled posts.
      if (!long.ok || !long.data.access_token) throw new Error(mapMetaError(long.status, long.data, "Threads did not return a long-lived token").message);
      token = long.data.access_token;
      const me = await graph(`${BASE}/me?fields=id,username,name,threads_profile_picture_url`, { token });
      if (!me.ok || !me.data.id) throw new Error(mapMetaError(me.status, me.data, "Could not load the Threads profile").message);
      return [
        {
          platformUserId: String(me.data.id),
          username: me.data.username ?? null,
          displayName: me.data.name ?? me.data.username ?? null,
          avatarUrl: me.data.threads_profile_picture_url ?? null,
          tokens: { accessToken: token, expiresAt: expiry(long.data.expires_in) },
        },
      ];
    },
  },
  // Long-lived tokens last 60 days and can only be refreshed while still valid (and at least
  // 24 h old): refresh on any post in the last 30 days, so posting monthly keeps the account connected.
  refreshAheadMs: META_REFRESH_AHEAD_MS,
  async refresh({ tokens }) {
    const r = await graph("https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token", { token: tokens.accessToken });
    if (!r.ok || !r.data.access_token) throw refreshError(r, "Threads token refresh failed");
    return { ...tokens, accessToken: r.data.access_token, expiresAt: expiry(r.data.expires_in) };
  },
  async publish(ctx, input) {
    if (!input.text.trim() && input.media.length === 0) return { kind: "error", message: "Threads post must have text, an image, or a video.", retryable: false };
    const token = ctx.account.tokens.accessToken;
    return containerStep(
      {
        label: "Threads",
        base: BASE,
        userId: ctx.account.platformUserId,
        token,
        createPath: "threads",
        publishPath: "threads_publish",
        statusField: "status",
        bearer: false,
        async permalink(id) {
          const r = await graph(`${BASE}/${id}?fields=id,permalink`, { token });
          const p = typeof r.data?.permalink === "string" ? r.data.permalink.trim() : "";
          if (/^https:\/\//i.test(p)) return p;
          const u = ctx.account.username;
          return u ? `https://www.threads.net/@${u.replace(/^@/, "")}` : null;
        },
      },
      threadsPlan(input.text, input.media),
      input.state,
    );
  },
  limits: { maxChars: 500, maxImages: 10, allowsVideo: true, textOnly: true },
};
