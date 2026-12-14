import type { Platform, ConnectedAccount, MediaRef } from "./types";
import { GRAPH_VERSION, containerStep, graph, mapMetaError, truncate, type ContainerPlan } from "./meta-common";

const BASE = `https://graph.instagram.com/${GRAPH_VERSION}`;
const isVideo = (m: MediaRef) => m.mime.startsWith("video/");
const expiry = (s?: number) => Date.now() + (s ?? 60 * 24 * 3600) * 1000;

/** Up to 3 public usernames, "@" stripped (Instagram's limit for collab invites). */
export function instagramCollaborators(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = [
    ...new Set(
      raw
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().replace(/^@/, "").toLowerCase())
        .filter((v) => /^[a-z0-9._]{1,30}$/.test(v)),
    ),
  ].slice(0, 3);
  return names.length ? names : undefined;
}

type IgOptions = { collaborators?: unknown; coverImageUrl?: unknown; isTrialReel?: unknown; firstComment?: unknown };

/** Image post, Reel (any single video) or a carousel of up to 10 mixed items. */
export function instagramPlan(text: string, media: MediaRef[], o: IgOptions = {}): ContainerPlan {
  const caption = truncate(text, 2200) || undefined;
  const collaborators = instagramCollaborators(o.collaborators);
  const items = media.slice(0, 10);
  if (items.length > 1) {
    return {
      children: items.map((m) => ({ is_carousel_item: true, media_type: isVideo(m) ? "VIDEO" : "IMAGE", [isVideo(m) ? "video_url" : "image_url"]: m.url })),
      main: (ids) => ({ media_type: "CAROUSEL", children: ids.join(","), caption, collaborators }),
    };
  }
  const m = items[0];
  if (isVideo(m)) {
    return {
      main: () => ({
        media_type: "REELS",
        video_url: m.url,
        caption,
        collaborators,
        cover_url: typeof o.coverImageUrl === "string" && o.coverImageUrl ? o.coverImageUrl : undefined,
        // Trial reel: shown to non-followers first.
        share_to_feed: o.isTrialReel === true ? false : undefined,
      }),
    };
  }
  return { main: () => ({ image_url: m.url, caption, collaborators }) };
}

export const instagram: Platform = {
  id: "instagram",
  name: "Instagram",
  appFields: [
    { key: "appId", label: "Instagram App ID" },
    { key: "appSecret", label: "Instagram App Secret", secret: true },
  ],
  connect: {
    kind: "oauth",
    authorizeUrl: ({ app, redirectUri, state }) => {
      const u = new URL("https://www.instagram.com/oauth/authorize");
      u.search = new URLSearchParams({
        client_id: app.appId,
        redirect_uri: redirectUri,
        // manage_comments: POST /{media-id}/comments, used for the optional first comment.
        scope: "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments",
        response_type: "code",
        state,
      }).toString();
      return u.toString();
    },
    async exchange({ app, redirectUri, code }): Promise<ConnectedAccount[]> {
      const short = await graph("https://api.instagram.com/oauth/access_token", {
        body: {
          client_id: app.appId,
          client_secret: app.appSecret,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
          code: code.replace(/#_$/, ""),
        },
        form: true,
      });
      // Instagram Login answers either flat or as { data: [{ access_token, user_id }] }.
      const row = Array.isArray(short.data?.data) ? short.data.data[0] : short.data;
      if (!short.ok || !row?.access_token) throw new Error(mapMetaError(short.status, short.data, "Instagram token exchange failed").message);
      let token: string = row.access_token;
      let expiresIn: number | undefined = 3600;
      const long = await graph(
        `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(app.appSecret)}`,
        { token },
      );
      if (long.ok && long.data.access_token) {
        token = long.data.access_token;
        expiresIn = long.data.expires_in;
      }
      const me = await graph("https://graph.instagram.com/me?fields=user_id,id,username,name,profile_picture_url", { token, bearer: true });
      const id = me.data?.user_id ?? row.user_id ?? me.data?.id;
      if (!me.ok || !id) throw new Error(mapMetaError(me.status, me.data, "Could not load the Instagram profile").message);
      return [
        {
          platformUserId: String(id),
          username: me.data.username ?? null,
          displayName: me.data.name ?? me.data.username ?? null,
          avatarUrl: me.data.profile_picture_url ?? null,
          tokens: { accessToken: token, expiresAt: expiry(expiresIn) },
        },
      ];
    },
  },
  async refresh({ tokens }) {
    const r = await graph("https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token", { token: tokens.accessToken });
    if (!r.ok || !r.data.access_token) throw new Error(mapMetaError(r.status, r.data, "Instagram token refresh failed").message);
    return { ...tokens, accessToken: r.data.access_token, expiresAt: expiry(r.data.expires_in) };
  },
  async publish(ctx, input) {
    if (input.media.length === 0) {
      return { kind: "error", message: "Instagram requires at least one image or video.", retryable: false };
    }
    // The runner already narrows options to this platform's entry.
    const o = input.options as IgOptions;
    const token = ctx.account.tokens.accessToken;
    const firstComment = typeof o.firstComment === "string" ? o.firstComment.trim() : "";
    const profileUrl = () => {
      const u = ctx.account.username;
      return u ? `https://www.instagram.com/${u.replace(/^@/, "")}/` : null;
    };
    return containerStep(
      {
        label: "Instagram",
        base: BASE,
        userId: ctx.account.platformUserId,
        token,
        createPath: "media",
        publishPath: "media_publish",
        statusField: "status_code",
        bearer: true,
        republishReturnsExisting: false,
        async permalink(id) {
          const r = await graph(`${BASE}/${encodeURIComponent(id)}?fields=permalink`, { token, bearer: true });
          const p = typeof r.data?.permalink === "string" ? r.data.permalink.trim() : "";
          return /^https:\/\//i.test(p) ? p : profileUrl();
        },
        profileUrl,
        afterPublish: firstComment
          ? (id) => graph(`${BASE}/${id}/comments`, { token, bearer: true, body: { message: firstComment.slice(0, 2200) } })
          : undefined,
      },
      instagramPlan(input.text, input.media, o),
      input.state,
    );
  },
  limits: { maxChars: 2200, maxImages: 10, allowsVideo: true, textOnly: false },
};
