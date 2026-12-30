import type { Env } from "../env";

export type PlatformId =
  | "bluesky"
  | "x"
  | "linkedin"
  | "threads"
  | "instagram"
  | "facebook"
  | "tiktok";

/** Keys the self-hoster pastes for their own developer app (stored encrypted in D1). */
export type AppCreds = Record<string, string>;

export type Tokens = {
  accessToken: string;
  refreshToken?: string | null;
  /** Epoch ms. */
  expiresAt?: number | null;
  /** Second secret some platforms use (Bluesky app password, OAuth1 secret). */
  secret?: string | null;
};

/** What a connect flow returns: one entry per postable identity (a Facebook user can return several Pages). */
export type ConnectedAccount = {
  platformUserId: string;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  tokens: Tokens;
  meta?: Record<string, unknown>;
};

export type AccountRecord = ConnectedAccount & {
  id: string;
  platform: PlatformId;
  meta: Record<string, unknown>;
};

export type MediaRef = {
  id: string;
  mime: string;
  size: number;
  filename: string;
  /** Public, signed, time-limited URL served by this Worker (for platforms that pull by URL). */
  url: string;
  /** Stream the object (or a byte range) straight from R2. Never buffer whole videos: 128 MB isolate cap. */
  open(range?: { offset: number; length: number }): Promise<ReadableStream<Uint8Array>>;
};

export type PublishInput = {
  text: string;
  media: MediaRef[];
  /** Per-platform options from the composer (e.g. tiktok privacy level). */
  options: Record<string, unknown>;
  /** Whatever the previous step returned in `wait.state` (empty on the first run). */
  state: Record<string, unknown>;
};

/**
 * One alarm run = one step. Each run has 30 s CPU and at most ~45 outbound
 * fetches (Workers Free), so long jobs (container polling, chunked uploads)
 * return `wait` and are called again with the saved state.
 */
export type StepResult =
  /** `warning`: the post is live, but something that belongs to it is missing. */
  | { kind: "done"; platformPostId: string; url: string | null; warning?: string }
  | { kind: "wait"; afterMs: number; state: Record<string, unknown> }
  /** `keepState`: retry from the saved state instead of from the beginning. */
  | { kind: "error"; message: string; retryable: boolean; reconnect?: boolean; keepState?: boolean };

export type PlatformCtx = {
  env: Env;
  app: AppCreds;
  account: AccountRecord;
  /** Persist refreshed tokens. */
  saveTokens(t: Tokens): Promise<void>;
  /**
   * Call right before a request that creates the post and can't be safely repeated. If this step
   * is then cut off before its outcome is saved, the runner stops instead of sending it again.
   */
  beforeCreate?(): Promise<void>;
};

export type AppField = {
  key: string;
  label: string;
  secret?: boolean;
  help?: string;
  // The form won't require it.
  optional?: boolean;
};

export type OAuthConnect = {
  kind: "oauth";
  /** How `codeChallenge` encodes the verifier's SHA-256: RFC 7636 base64url (default), or hex for TikTok. */
  pkceEncoding?: "base64url" | "hex";
  /** Build the consent URL. `codeChallenge` is S256 of a verifier we keep server side. */
  authorizeUrl(a: { app: AppCreds; redirectUri: string; state: string; codeChallenge: string }): string;
  exchange(a: {
    app: AppCreds;
    redirectUri: string;
    code: string;
    codeVerifier: string;
    /** All query params of the callback (some platforms send extras). */
    params: URLSearchParams;
  }): Promise<ConnectedAccount[]>;
};

export type CredentialsConnect = {
  kind: "credentials";
  fields: AppField[];
  verify(values: Record<string, string>): Promise<ConnectedAccount[]>;
};

export type Platform = {
  id: PlatformId;
  name: string;
  /** Keys pasted on the Connections drawer. Empty for Bluesky. */
  appFields: AppField[];
  connect: OAuthConnect | CredentialsConnect;
  /** Called before publish when tokens.expiresAt is within `refreshAheadMs` (default 5 minutes). */
  refresh?(ctx: { app: AppCreds; tokens: Tokens; account: AccountRecord }): Promise<Tokens>;
  /**
   * How long before expiry to refresh. Long-lived tokens that can only be refreshed while
   * still valid (Threads, Instagram: 60 days) set this wide, so any post in that window
   * extends them; a failed early refresh then publishes with the still-valid token.
   */
  refreshAheadMs?: number;
  publish(ctx: PlatformCtx, input: PublishInput): Promise<StepResult>;
  limits: {
    maxChars: number;
    maxImages: number;
    allowsVideo: boolean;
    /** Text-only posts allowed? (Instagram/TikTok need media.) */
    textOnly: boolean;
  };
};

/** Thrown inside publishers for clean error mapping. */
export class PlatformError extends Error {
  constructor(
    message: string,
    public retryable = false,
    public reconnect = false,
  ) {
    super(message);
  }
}
