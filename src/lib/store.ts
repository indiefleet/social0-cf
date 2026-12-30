import type { Env } from "../env";
import type { AccountRecord, AppCreds, ConnectedAccount, PlatformId, Tokens } from "../platforms/types";
import type { AccountDTO, DeliveryDTO, MediaDTO, PostDTO, PostStatus } from "../shared/api";
import { decryptJson, DecryptError, encryptJson } from "./crypto";
import { signedMediaUrl } from "./media";

const now = () => Date.now();

/** D1 rejects a statement with more than 100 bound parameters. */
export const D1_MAX_PARAMS = 100;

/**
 * `SELECT ... WHERE col IN (...)` for any number of values: one statement per
 * 100 values, sent as a single batch. `sql` gets the placeholder list.
 */
export async function selectIn<T>(env: Env, sql: (placeholders: string) => string, values: string[]): Promise<T[]> {
  if (!values.length) return [];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < values.length; i += D1_MAX_PARAMS) {
    const chunk = values.slice(i, i + D1_MAX_PARAMS);
    stmts.push(env.DB.prepare(sql(chunk.map(() => "?").join(","))).bind(...chunk));
  }
  const results = stmts.length === 1 ? [await stmts[0].all<T>()] : await env.DB.batch<T>(stmts);
  return results.flatMap((r) => r.results);
}

// ---------- settings ----------

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(key, value, now())
    .run();
}

export async function deleteSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

export async function getAppCreds(env: Env, platform: PlatformId): Promise<AppCreds | null> {
  const v = await getSetting(env, `app:${platform}`);
  if (!v) return null;
  try {
    return await decryptJson<AppCreds>(env.ENCRYPTION_KEY, v);
  } catch (e) {
    // Saved with another ENCRYPTION_KEY: gone for good. Read as "not saved", so the dashboard still opens and they can be entered again.
    if (e instanceof DecryptError) return null;
    throw e;
  }
}

export async function setAppCreds(env: Env, platform: PlatformId, creds: AppCreds): Promise<void> {
  await setSetting(env, `app:${platform}`, await encryptJson(env.ENCRYPTION_KEY, creds));
}

export async function instanceUrl(env: Env): Promise<string> {
  return (await getSetting(env, "instance_url")) ?? "";
}

// ---------- accounts ----------

type AccountRow = {
  id: string;
  platform: PlatformId;
  platform_user_id: string;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
  tokens_enc: string;
  expires_at: number | null;
  meta: string;
  status: "active" | "reconnect";
  created_at: number;
};

export function accountDTO(r: AccountRow): AccountDTO {
  return {
    id: r.id,
    platform: r.platform,
    username: r.username,
    displayName: r.display_name,
    avatarUrl: r.avatar_url,
    status: r.status,
    createdAt: r.created_at,
  };
}

export async function listAccountRows(env: Env): Promise<AccountRow[]> {
  const r = await env.DB.prepare("SELECT * FROM accounts ORDER BY created_at").all<AccountRow>();
  return r.results;
}

export async function getAccount(env: Env, id: string): Promise<AccountRecord | null> {
  const r = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();
  if (!r) return null;
  return {
    id: r.id,
    platform: r.platform,
    platformUserId: r.platform_user_id,
    username: r.username,
    displayName: r.display_name,
    avatarUrl: r.avatar_url,
    tokens: await decryptJson<Tokens>(env.ENCRYPTION_KEY, r.tokens_enc),
    meta: JSON.parse(r.meta || "{}"),
  };
}

/** Insert or refresh accounts returned by a connect flow (reconnecting keeps the same id). */
export async function upsertAccounts(env: Env, platform: PlatformId, accounts: ConnectedAccount[]): Promise<AccountDTO[]> {
  const out: AccountDTO[] = [];
  for (const a of accounts) {
    const t = now();
    const tokensEnc = await encryptJson(env.ENCRYPTION_KEY, a.tokens);
    const row = await env.DB.prepare(
      `INSERT INTO accounts (id, platform, platform_user_id, username, display_name, avatar_url, tokens_enc, expires_at, meta, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(platform, platform_user_id) DO UPDATE SET username = excluded.username, display_name = excluded.display_name,
         avatar_url = excluded.avatar_url, tokens_enc = excluded.tokens_enc, expires_at = excluded.expires_at, meta = excluded.meta,
         status = 'active', updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        crypto.randomUUID(),
        platform,
        a.platformUserId,
        a.username,
        a.displayName,
        a.avatarUrl,
        tokensEnc,
        a.tokens.expiresAt ?? null,
        JSON.stringify(a.meta ?? {}),
        t,
        t,
      )
      .first<AccountRow>();
    if (row) out.push(accountDTO(row));
  }
  return out;
}

export async function saveAccountTokens(env: Env, id: string, tokens: Tokens): Promise<void> {
  await env.DB.prepare("UPDATE accounts SET tokens_enc = ?, expires_at = ?, status = 'active', updated_at = ? WHERE id = ?")
    .bind(await encryptJson(env.ENCRYPTION_KEY, tokens), tokens.expiresAt ?? null, now(), id)
    .run();
}

export async function markReconnect(env: Env, id: string): Promise<void> {
  await env.DB.prepare("UPDATE accounts SET status = 'reconnect', updated_at = ? WHERE id = ?").bind(now(), id).run();
}

// ---------- media ----------

type MediaRow = { id: string; r2_key: string; filename: string; mime: string; size: number; created_at: number };

export async function getMediaRows(env: Env, ids: string[]): Promise<MediaRow[]> {
  const rows = await selectIn<MediaRow>(env, (q) => `SELECT * FROM media WHERE id IN (${q})`, [...new Set(ids)]);
  const byId = new Map(rows.map((m) => [m.id, m]));
  return ids.map((id) => byId.get(id)).filter((m): m is MediaRow => !!m);
}

export async function mediaDTO(env: Env, m: MediaRow, base?: string): Promise<MediaDTO> {
  return { id: m.id, filename: m.filename, mime: m.mime, size: m.size, url: await signedMediaUrl(env, m.id, base) };
}

// ---------- posts ----------

export type PostRow = {
  id: string;
  text: string;
  media_ids: string;
  options: string;
  status: PostStatus;
  scheduled_at: number | null;
  published_at: number | null;
  tracking_id: string | null;
  created_at: number;
  updated_at: number;
};

export type DeliveryRow = {
  id: string;
  post_id: string;
  account_id: string;
  platform: PlatformId;
  status: DeliveryDTO["status"];
  attempts: number;
  state: string;
  platform_post_id: string | null;
  url: string | null;
  error: string | null;
  run_at: number | null;
  published_at: number | null;
  updated_at: number;
};

export async function getPostRow(env: Env, id: string): Promise<PostRow | null> {
  return env.DB.prepare("SELECT * FROM posts WHERE id = ?").bind(id).first<PostRow>();
}

export async function deliveriesFor(env: Env, postIds: string[]): Promise<DeliveryRow[]> {
  return selectIn<DeliveryRow>(env, (q) => `SELECT * FROM deliveries WHERE post_id IN (${q})`, [...new Set(postIds)]);
}

export async function postDTOs(env: Env, rows: PostRow[], base?: string): Promise<PostDTO[]> {
  const dels = await deliveriesFor(env, rows.map((r) => r.id));
  const mediaIds = [...new Set(rows.flatMap((r) => JSON.parse(r.media_ids) as string[]))];
  const media = new Map<string, MediaDTO>();
  for (const m of await getMediaRows(env, mediaIds)) media.set(m.id, await mediaDTO(env, m, base));
  return rows.map((r) => ({
    id: r.id,
    text: r.text,
    media: (JSON.parse(r.media_ids) as string[]).map((id) => media.get(id)).filter((m): m is MediaDTO => !!m),
    options: JSON.parse(r.options || "{}"),
    status: r.status,
    scheduledAt: r.scheduled_at,
    publishedAt: r.published_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deliveries: dels
      .filter((d) => d.post_id === r.id)
      .map((d) => ({
        id: d.id,
        accountId: d.account_id,
        platform: d.platform,
        status: d.status,
        url: d.url,
        error: d.error,
        attempts: d.attempts,
      })),
  }));
}

export async function addEvent(env: Env, postId: string, type: string, message: string | null, deliveryId?: string) {
  await env.DB.prepare("INSERT INTO events (post_id, delivery_id, type, message, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(postId, deliveryId ?? null, type, message, now())
    .run();
}

/** Derive the post's status from its deliveries. */
export function rollupStatus(statuses: DeliveryDTO["status"][]): PostStatus {
  if (!statuses.length) return "failed";
  if (statuses.some((s) => s === "pending" || s === "running")) return "publishing";
  const ok = statuses.filter((s) => s === "published").length;
  if (ok === statuses.length) return "published";
  return ok > 0 ? "partial" : "failed";
}

export async function refreshPostStatus(env: Env, postId: string): Promise<PostStatus> {
  for (;;) {
    const status = await tryRefreshPostStatus(env, postId);
    if (status) return status;
  }
}

/** The same for many posts, in a few queries: one by one, some 330 posts used up the Free plan's 1,000 per invocation. */
export async function refreshPostStatuses(env: Env, postIds: string[]): Promise<void> {
  let left = [...new Set(postIds)];
  while (left.length) {
    const posts = (await selectIn<PostRow>(env, (q) => `SELECT * FROM posts WHERE id IN (${q})`, left)).filter((p) => p.status !== "draft");
    if (!posts.length) return;
    const dels = await deliveriesFor(env, posts.map((p) => p.id));
    const results = await env.DB.batch(posts.map((p) => statusUpdate(env, p, dels.filter((d) => d.post_id === p.id)).stmt));
    left = posts.filter((_, i) => !results[i].meta.changes).map((p) => p.id);
  }
}

/** One attempt; null when the post changed since it was read, so an older view never overwrites a newer one. */
async function tryRefreshPostStatus(env: Env, postId: string): Promise<PostStatus | null> {
  const post = await getPostRow(env, postId);
  if (!post || post.status === "draft") return post?.status ?? "failed";
  const { status, stmt } = statusUpdate(env, post, await deliveriesFor(env, [postId]));
  return (await stmt.run()).meta.changes ? status : null;
}

/** The status `dels` give this post, and the update that saves it unless the post changed meanwhile. */
function statusUpdate(env: Env, post: PostRow, dels: DeliveryRow[]): { status: PostStatus; stmt: D1PreparedStatement } {
  let status = rollupStatus(dels.map((d) => d.status));
  // Not due yet and nothing in flight: still scheduled, not publishing. Finished deliveries don't
  // count, so a partly published post waiting for its rescheduled retry reads as scheduled.
  if (status === "publishing" && post.scheduled_at && post.scheduled_at > now() && !dels.some((d) => d.status === "running"))
    status = "scheduled";
  const publishedAt = status === "published" || status === "partial" ? Math.max(...dels.map((d) => d.published_at ?? 0)) || now() : null;
  const stmt = env.DB.prepare("UPDATE posts SET status = ?, published_at = ?, updated_at = ? WHERE id = ? AND updated_at = ?").bind(
    status,
    publishedAt,
    Math.max(now(), post.updated_at + 1),
    post.id,
    post.updated_at,
  );
  return { status, stmt };
}
