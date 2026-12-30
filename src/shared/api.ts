/**
 * Dashboard API contract (cookie auth, same origin). Shared by the Worker
 * (src/routes/api.ts) and the SPA (web/). Keep it the only place shapes live.
 *
 * POST   /api/login            {password}                -> 204 + cookie
 * POST   /api/logout                                     -> 204
 * GET    /api/session                                    -> {authed: boolean}
 * GET    /api/bootstrap                                  -> Bootstrap
 * PUT    /api/settings         {timezone}                -> 204
 * PUT    /api/platforms/:id/app {values}                 -> PlatformInfo   (save developer-app keys)
 * DELETE /api/platforms/:id/app                          -> 204
 * POST   /api/platforms/:id/connect {values?}            -> {redirectUrl} (oauth) | {accounts: AccountDTO[]} (credentials)
 * DELETE /api/accounts/:id                               -> 204 (drafts/scheduled posts drop it; others fail it)
 * GET    /api/posts?status=&from=&to=                    -> PostDTO[]  (from/to epoch ms)
 * POST   /api/posts            CreatePost                -> PostDTO
 * GET    /api/posts/:id                                  -> PostDTO (+ events)
 * PATCH  /api/posts/:id        Partial<CreatePost>       -> PostDTO (drafts/scheduled only)
 * DELETE /api/posts/:id                                  -> 204
 * POST   /api/posts/:id/retry                            -> PostDTO (re-runs failed deliveries)
 * POST   /api/posts/:id/publish                          -> PostDTO (publish now; 409 while already publishing)
 * POST   /api/media            raw body, headers content-type + x-filename -> MediaDTO  (max 100 MB)
 * GET    /api/keys                                       -> ApiKeyDTO[]
 * POST   /api/keys             {name}                    -> ApiKeyDTO & {key}  (key shown once)
 * DELETE /api/keys/:id                                   -> 204
 *
 * OAuth callback: GET /oauth/:platform/callback -> redirects to /connections?connected=<platform> or ?error=
 * Errors: non-2xx with {error: string}.
 */

export type PlatformId = "bluesky" | "x" | "linkedin" | "threads" | "instagram" | "facebook" | "tiktok";

export type AppFieldDTO = { key: string; label: string; secret?: boolean; help?: string; optional?: boolean };

export type PlatformInfo = {
  id: PlatformId;
  name: string;
  connectKind: "oauth" | "credentials";
  /** Developer-app keys to paste (empty for Bluesky). */
  appFields: AppFieldDTO[];
  /** Fields asked at connect time for credentials platforms (Bluesky handle + app password). */
  credentialFields: AppFieldDTO[];
  /** Exact URL to paste into the platform's developer console. */
  callbackUrl: string;
  appConfigured: boolean;
  accountCount: number;
  limits: { maxChars: number; maxImages: number; allowsVideo: boolean; textOnly: boolean };
  docsUrl: string;
};

export type AccountDTO = {
  id: string;
  platform: PlatformId;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  status: "active" | "reconnect";
  createdAt: number;
};

export type Bootstrap = {
  instanceUrl: string;
  showSocial0Link: boolean;
  timezone: string;
  platforms: PlatformInfo[];
  accounts: AccountDTO[];
  setup: { platformsConnected: number; apiKeyCreated: boolean; postScheduled: boolean };
};

export type MediaDTO = { id: string; filename: string; mime: string; size: number; url: string };

export type DeliveryDTO = {
  id: string;
  accountId: string;
  platform: PlatformId;
  status: "pending" | "running" | "published" | "failed";
  url: string | null;
  error: string | null;
  attempts: number;
};

export type PostStatus = "draft" | "scheduled" | "publishing" | "published" | "partial" | "failed";

export type PostDTO = {
  id: string;
  text: string;
  media: MediaDTO[];
  options: Record<string, unknown>;
  status: PostStatus;
  scheduledAt: number | null;
  publishedAt: number | null;
  createdAt: number;
  /** Version of the post: an edit sends back the one it started from. */
  updatedAt: number;
  deliveries: DeliveryDTO[];
  events?: { type: string; message: string | null; createdAt: number }[];
};

export type CreatePost = {
  /** Chosen by the composer: sending the same new post again, after an error, doesn't make a second one. */
  id?: string;
  text: string;
  mediaIds: string[];
  accountIds: string[];
  /** Keyed by platform id, e.g. {tiktok: {privacy: "SELF_ONLY"}}. */
  options?: Record<string, unknown>;
  /** Epoch ms. null + draft false = publish now. */
  scheduledAt: number | null;
  draft?: boolean;
};

export type ApiKeyDTO = { id: string; name: string; prefix: string; createdAt: number; lastUsedAt: number | null };
