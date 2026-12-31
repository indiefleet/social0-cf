import type { Env } from "../env";
import { getPlatform } from "../platforms";
import type { CreatePost, PostDTO, PostStatus } from "../shared/api";
import { abandonDelivery, SENT_NOTE, cancelDelivery, deliveryStub, scheduleDelivery } from "../scheduler/delivery";
import { countFor, mediaProblem } from "../shared/limits";
import { addEvent, D1_MAX_PARAMS, deliveriesFor, getMediaRows, getPostRow, postDTOs, refreshPostStatus, refreshPostStatuses, selectIn, type PostRow } from "./store";

export class InputError extends Error {}

const CHANGED = "This post changed while you were editing it, or started publishing. Reload and try again.";

type AccountLite = { id: string; platform: string; status: string };

async function connectedIds(env: Env, accountIds: string[]): Promise<Set<string>> {
  return new Set((await selectIn<{ id: string }>(env, (q) => `SELECT id FROM accounts WHERE id IN (${q})`, [...new Set(accountIds)])).map((a) => a.id));
}

/** Checks text and media against each target platform before anything is saved. */
export async function validatePost(env: Env, input: CreatePost): Promise<AccountLite[]> {
  if (!input.draft && !input.accountIds.length) throw new InputError("Pick at least one account.");
  const ids = [...new Set(input.accountIds)];
  const accounts = await selectIn<AccountLite>(env, (q) => `SELECT id, platform, status FROM accounts WHERE id IN (${q})`, ids);
  if (accounts.length !== ids.length) throw new InputError("One of the accounts doesn't exist.");
  const media = await getMediaRows(env, input.mediaIds);
  if (media.length !== input.mediaIds.length) throw new InputError("One of the media files doesn't exist.");
  if (input.draft) return accounts;
  if (!input.text.trim() && !media.length) throw new InputError("Write something or attach media.");
  const images = media.filter((m) => m.mime.startsWith("image/")).length;
  const videos = media.length - images;
  for (const a of accounts) {
    const p = getPlatform(a.platform);
    if (!p) continue;
    const chars = countFor(p.id, input.text);
    if (chars > p.limits.maxChars) throw new InputError(`${p.name} allows ${p.limits.maxChars} characters; this post has ${chars}.`);
    if (p.id === "bluesky" && new TextEncoder().encode(input.text).length > 3000) throw new InputError("Bluesky allows 3000 bytes of text; this post has more (an emoji can take 25). Shorten it.");
    if (!p.limits.textOnly && !media.length) throw new InputError(`${p.name} needs an image or video.`);
    if (images > p.limits.maxImages) throw new InputError(`${p.name} allows up to ${p.limits.maxImages} images.`);
    if (videos && !p.limits.allowsVideo) throw new InputError(`${p.name} can't post video here.`);
    if (videos > 1 || (videos && images)) throw new InputError("Attach one video, or images only.");
    const problem = mediaProblem(p.id, media);
    if (problem) throw new InputError(`${p.name} ${problem}`);
  }
  if (input.scheduledAt != null && input.scheduledAt < Date.now() - 60_000) throw new InputError("That time is in the past.");
  return accounts;
}

/** The post an earlier, unanswered request already saved, unless it was changed before being sent again. */
async function alreadySaved(env: Env, saved: PostRow, input: CreatePost, base?: string): Promise<PostDTO> {
  const targets = (await deliveriesFor(env, [saved.id])).map((d) => d.account_id).sort();
  const same =
    saved.text === input.text &&
    saved.media_ids === JSON.stringify(input.mediaIds) &&
    saved.options === JSON.stringify(input.options ?? {}) &&
    (saved.status === "draft") === !!input.draft &&
    // "Now" was saved with the time it was made.
    saved.scheduled_at === (input.draft ? input.scheduledAt : Math.max(input.scheduledAt ?? 0, saved.created_at)) &&
    JSON.stringify(targets) === JSON.stringify([...new Set(input.accountIds)].sort());
  if (!same) throw new InputError("Your first try was saved, without the changes you made since. Find it under Posts and check it there before you post again.");
  await armMissing(env, saved);
  return (await postDTOs(env, [saved], base))[0];
}

/** The request that saved the post may have stopped before setting its alarms. Without this it waited for the sweep, up to 25 minutes. */
export async function armMissing(env: Env, post: { id: string; status: PostStatus }): Promise<void> {
  if (post.status === "draft") return;
  for (const d of await deliveriesFor(env, [post.id])) {
    if (d.status !== "pending") continue;
    try {
      await deliveryStub(env, d.id).ensureArmed(d.id);
    } catch (e) {
      console.error(`Couldn't check delivery ${d.id}'s alarm: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** `alsoSave` adds a statement to the transaction that saves the post. */
export async function createPost(env: Env, input: CreatePost, base?: string, alsoSave?: (postId: string) => D1PreparedStatement): Promise<PostDTO> {
  if (input.id) {
    const saved = await getPostRow(env, input.id);
    if (saved) return alreadySaved(env, saved, input, base);
  }
  const accounts = await validatePost(env, input);
  const id = input.id ?? crypto.randomUUID();
  const t = Date.now();
  const status = input.draft ? "draft" : input.scheduledAt && input.scheduledAt > t ? "scheduled" : "publishing";
  const runAt = input.scheduledAt && input.scheduledAt > t ? input.scheduledAt : t;
  const stmts = [
    env.DB.prepare(
      "INSERT INTO posts (id, text, media_ids, options, status, scheduled_at, tracking_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, input.text, JSON.stringify(input.mediaIds), JSON.stringify(input.options ?? {}), status, input.draft ? input.scheduledAt : runAt, id, t, t),
  ];
  const deliveryIds: string[] = [];
  for (const a of accounts) {
    const did = crypto.randomUUID();
    deliveryIds.push(did);
    stmts.push(
      env.DB.prepare("INSERT INTO deliveries (id, post_id, account_id, platform, status, run_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)").bind(
        did,
        id,
        a.id,
        a.platform,
        runAt,
        t,
      ),
    );
  }
  // In the same transaction: once the post is saved it will publish, so a later failure here would
  // make the client send it again.
  stmts.push(env.DB.prepare("INSERT INTO events (post_id, type, created_at) VALUES (?, ?, ?)").bind(id, status, t));
  if (alsoSave) stmts.push(alsoSave(id));
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    // Two presses at once: the other one saved it.
    const saved = input.id ? await getPostRow(env, id) : null;
    if (saved) return alreadySaved(env, saved, input, base);
    throw e;
  }
  if (!input.draft) await armDeliveries(env, deliveryIds, runAt);
  return (await postDTOs(env, [(await getPostRow(env, id))!], base))[0];
}

/**
 * Arm each delivery's alarm. One that can't be armed is marked failed, so the user sees it
 * and can retry, instead of sitting in "pending" with no alarm forever.
 */
async function armDeliveries(env: Env, deliveryIds: string[], runAt: number): Promise<void> {
  for (const id of deliveryIds) {
    try {
      await scheduleDelivery(env, id, runAt);
    } catch (e) {
      console.error(`Couldn't arm delivery ${id}: ${e instanceof Error ? e.message : String(e)}`);
      await abandonDelivery(env, id, "Couldn't schedule this delivery. Use Retry to publish it now.");
    }
  }
}

/** Tidy up alarms whose deliveries are gone or failed in D1. Best effort: a stale alarm finds nothing to run and stops. */
async function cancelQuietly(env: Env, deliveryIds: string[]): Promise<void> {
  for (const id of deliveryIds) {
    try {
      await cancelDelivery(env, id);
    } catch (e) {
      console.error(`Couldn't cancel delivery ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Edit a draft or a scheduled post in place: replace content and targets, re-arm the alarms.
 * Accounts that already have the post (a partly published post rescheduled for a retry) keep
 * their delivery and are never sent it again.
 */
export async function updatePost(env: Env, id: string, patch: Partial<CreatePost> & { updatedAt?: number }, base?: string): Promise<PostDTO> {
  const post = await getPostRow(env, id);
  if (!post) throw new InputError("Post not found.");
  if (post.status !== "draft" && post.status !== "scheduled") throw new InputError("Only drafts and scheduled posts can be edited.");
  // The editor was opened on an older version: saving it would undo what changed since.
  if (patch.updatedAt !== undefined && patch.updatedAt !== post.updated_at) throw new InputError(CHANGED);
  const old = await deliveriesFor(env, [id]);
  if (old.some((d) => d.status === "running")) throw new InputError("This post is already publishing.");
  const merged: CreatePost = {
    text: patch.text ?? post.text,
    mediaIds: patch.mediaIds ?? JSON.parse(post.media_ids),
    accountIds: patch.accountIds ?? [...(await connectedIds(env, old.map((d) => d.account_id)))],
    options: patch.options ?? JSON.parse(post.options),
    scheduledAt: patch.scheduledAt !== undefined ? patch.scheduledAt : post.scheduled_at,
    draft: patch.draft ?? post.status === "draft",
  };
  const accounts = await validatePost(env, merged);

  const t = Date.now();
  const scheduled = !merged.draft && merged.scheduledAt != null && merged.scheduledAt > t;
  const status: PostStatus = merged.draft ? "draft" : scheduled ? "scheduled" : "publishing";
  const runAt = scheduled ? merged.scheduledAt! : t;
  const reached = new Set(old.filter((d) => d.status === "published").map((d) => d.account_id));
  const fresh = accounts.filter((a) => !reached.has(a.id)).map((a) => ({ id: crypto.randomUUID(), account: a }));
  const replaced = old.filter((d) => d.status !== "published").map((d) => d.id);

  // One transaction, every statement behind the same guard: the post is unchanged since we read
  // it, still editable, and no delivery has started. Either all of it applies or none does, so a
  // concurrent edit, an alarm that just fired, or a failure halfway can't lose or duplicate anything.
  const guard = `EXISTS (SELECT 1 FROM posts WHERE id = ? AND updated_at = ? AND status IN ('draft', 'scheduled'))
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE post_id = ? AND status = 'running')`;
  const g = [id, post.updated_at, id];
  const results = await env.DB.batch([
    env.DB.prepare(`DELETE FROM deliveries WHERE post_id = ? AND status <> 'published' AND ${guard}`).bind(id, ...g),
    ...fresh.map((f) =>
      env.DB.prepare(
        `INSERT INTO deliveries (id, post_id, account_id, platform, status, run_at, updated_at) SELECT ?, ?, ?, ?, 'pending', ?, ? WHERE ${guard}`,
      ).bind(f.id, id, f.account.id, f.account.platform, runAt, t, ...g),
    ),
    env.DB.prepare(`UPDATE posts SET text = ?, media_ids = ?, options = ?, status = ?, scheduled_at = ?, updated_at = ? WHERE id = ? AND ${guard}`).bind(
      merged.text,
      JSON.stringify(merged.mediaIds),
      JSON.stringify(merged.options ?? {}),
      status,
      merged.draft ? merged.scheduledAt : runAt,
      // Strictly newer, so a second edit that read the same version can't pass the guard.
      Math.max(t, post.updated_at + 1),
      id,
      ...g,
    ),
  ]);
  if (!results[results.length - 1].meta.changes)
    throw new InputError(CHANGED);

  if (post.status === "scheduled") await cancelQuietly(env, replaced);
  await addEvent(env, id, status, null);
  if (!merged.draft) {
    await armDeliveries(env, fresh.map((f) => f.id), runAt);
    await refreshPostStatus(env, id);
  }
  return (await postDTOs(env, [(await getPostRow(env, id))!], base))[0];
}

export async function deletePost(env: Env, id: string): Promise<boolean> {
  return (await deletePosts(env, [id])).length > 0;
}

/**
 * Deletes posts in a few queries however many there are.
 * `unpublishedOnly` keeps posts that are live on a network or going out right now. Returns the ids deleted.
 */
export async function deletePosts(env: Env, ids: string[], opts: { unpublishedOnly?: boolean } = {}): Promise<string[]> {
  const dels = await deliveriesFor(env, ids);
  const only = opts.unpublishedOnly ? " AND status IN ('draft', 'scheduled', 'failed')" : "";
  const deleted: string[] = [];
  for (let i = 0; i < ids.length; i += D1_MAX_PARAMS) {
    const chunk = ids.slice(i, i + D1_MAX_PARAMS);
    const q = chunk.map(() => "?").join(",");
    const orphans = (table: string) =>
      env.DB.prepare(`DELETE FROM ${table} WHERE post_id IN (${q}) AND NOT EXISTS (SELECT 1 FROM posts WHERE posts.id = ${table}.post_id)`).bind(...chunk);
    const [gone] = await env.DB.batch<{ id: string }>([
      env.DB.prepare(`DELETE FROM posts WHERE id IN (${q})${only} RETURNING id`).bind(...chunk),
      orphans("deliveries"),
      orphans("events"),
    ]);
    deleted.push(...gone.results.map((r) => r.id));
  }
  // Rows first: an alarm that fires before its cancel lands finds nothing to publish and stops.
  await cancelQuietly(env, dels.filter((d) => deleted.includes(d.post_id) && (d.status === "pending" || d.status === "running")).map((d) => d.id));
  return deleted;
}

/** Publish a draft/scheduled post now, or re-run a post's failed deliveries. */
export async function publishExisting(env: Env, id: string, opts: { onlyFailed?: boolean; at?: number } = {}, base?: string) {
  const post = await getPostRow(env, id);
  if (!post) throw new InputError("Post not found.");
  const dels = await deliveriesFor(env, [id]);
  // Running deliveries are mid-publish (uploading, processing or waiting to retry) and are left
  // alone: restarting one could send the post twice.
  const open = dels.filter((d) => (opts.onlyFailed ? d.status === "failed" : d.status === "pending" || d.status === "failed"));
  // An account disconnected since can't get the post; it must not keep the others from getting it.
  const connected = await connectedIds(env, open.map((d) => d.account_id));
  const targets = open.filter((d) => connected.has(d.account_id));
  if (!targets.length) {
    if (open.length) throw new InputError("The accounts this post is for are disconnected. Create a new post for the accounts you have now.");
    if (opts.onlyFailed) throw new InputError("Nothing failed.");
    throw new InputError(dels.some((d) => d.status === "running") ? "This post is already publishing." : "Nothing left to publish.");
  }
  if (!opts.onlyFailed)
    await validatePost(env, {
      text: post.text,
      mediaIds: JSON.parse(post.media_ids),
      accountIds: targets.map((d) => d.account_id),
      scheduledAt: opts.at ?? null,
    });
  const t = Date.now();
  const runAt = opts.at && opts.at > t ? opts.at : t;
  const scheduled = runAt > t;
  const results = await env.DB.batch([
    // Only if it's still in the state we read: an alarm may have just claimed a pending delivery,
    // or an edit replaced them all, which left the post "publishing" with nothing on its way.
    ...targets.map((d) =>
      env.DB.prepare(
        "UPDATE deliveries SET status = 'pending', attempts = 0, error = NULL, state = '{}', run_at = ?, updated_at = ? WHERE id = ? AND status = ? AND EXISTS (SELECT 1 FROM posts WHERE id = ? AND updated_at = ?)",
      ).bind(runAt, t, d.id, d.status, id, post.updated_at),
    ),
    env.DB.prepare("UPDATE posts SET status = ?, scheduled_at = ?, updated_at = ? WHERE id = ? AND updated_at = ?").bind(
      scheduled ? "scheduled" : "publishing",
      runAt,
      Math.max(t, post.updated_at + 1),
      id,
      post.updated_at,
    ),
  ]);
  if (!results[results.length - 1].meta.changes) throw new InputError("This post changed at the same moment. Check it, then try again.");
  const reset = targets.filter((_, i) => results[i].meta.changes);
  await addEvent(env, id, opts.onlyFailed ? "retry" : scheduled ? "scheduled" : "publishing", null);
  await armDeliveries(env, reset.map((d) => d.id), runAt);
  await refreshPostStatus(env, id);
  return (await postDTOs(env, [(await getPostRow(env, id))!], base))[0];
}

/**
 * Remove an account. Its queued deliveries fail with "Account disconnected" (drafts just lose
 * that target), their alarms are cancelled and the affected posts' statuses are re-derived.
 */
export async function disconnectAccount(env: Env, accountId: string): Promise<boolean> {
  const open = await env.DB.prepare(
    "SELECT d.id, d.post_id, p.status AS post_status FROM deliveries d JOIN posts p ON p.id = d.post_id WHERE d.account_id = ? AND d.status IN ('pending', 'running')",
  )
    .bind(accountId)
    .all<{ id: string; post_id: string; post_status: PostStatus }>();
  const r = await env.DB.batch([
    // Drafts, and scheduled posts that still have other targets, just lose this account.
    env.DB.prepare(
      `DELETE FROM deliveries WHERE account_id = ? AND status = 'pending' AND (
         post_id IN (SELECT id FROM posts WHERE status = 'draft')
         OR (post_id IN (SELECT id FROM posts WHERE status = 'scheduled')
             AND EXISTS (SELECT 1 FROM deliveries o WHERE o.post_id = deliveries.post_id AND o.account_id != deliveries.account_id)))`,
    ).bind(accountId),
    env.DB.prepare(
      // One that had started may be live already, for example a video being processed.
      `UPDATE deliveries SET status = 'failed', error = 'Account disconnected' || CASE status WHEN 'running' THEN ? ELSE '' END, state = '{}', updated_at = ?
       WHERE account_id = ? AND status IN ('pending', 'running')`,
    ).bind(`.${SENT_NOTE}`, Date.now(), accountId),
    env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId),
  ]);
  const queued = open.results.filter((d) => d.post_status !== "draft");
  await cancelQuietly(env, queued.map((d) => d.id)); // dropped scheduled targets had alarms too
  await refreshPostStatuses(env, queued.map((d) => d.post_id));
  return (r[2].meta.changes ?? 0) > 0;
}

const POST_STATUSES: readonly PostStatus[] = ["draft", "scheduled", "publishing", "published", "partial", "failed"];
const isPostStatus = (s: string): s is PostStatus => (POST_STATUSES as readonly string[]).includes(s);

export async function listPosts(
  env: Env,
  q: {
    status?: string | null;
    from?: number;
    to?: number;
    limit?: number;
    offset?: number;
    accountId?: string | null;
    platform?: string | null;
    search?: string | null;
  },
): Promise<{ rows: PostRow[]; total: number }> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.status) {
    // Known values only: an arbitrary list would also run into D1's bound-parameter cap.
    const s =
      q.status === "failed" ? ["failed", "partial"] : q.status === "scheduled" ? ["scheduled", "publishing"] : [...new Set(q.status.split(","))].filter(isPostStatus);
    if (!s.length) return { rows: [], total: 0 };
    where.push(`status IN (${s.map(() => "?").join(",")})`);
    args.push(...s);
  }
  if (q.from) where.push("COALESCE(scheduled_at, created_at) >= ?"), args.push(q.from);
  if (q.to) where.push("COALESCE(scheduled_at, created_at) < ?"), args.push(q.to);
  if (q.accountId) where.push("id IN (SELECT post_id FROM deliveries WHERE account_id = ?)"), args.push(q.accountId);
  if (q.platform) where.push("id IN (SELECT post_id FROM deliveries WHERE platform = ?)"), args.push(q.platform);
  // Not LIKE: D1 refuses a pattern over 50 bytes.
  if (q.search) where.push("instr(lower(text), lower(?)) > 0"), args.push(q.search);
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  // A draft's planned time says nothing about its age: `social0 publish latest` takes the first one.
  const order = q.status === "scheduled" ? "scheduled_at ASC" : q.status === "draft" ? "created_at DESC, rowid DESC" : "COALESCE(published_at, scheduled_at, created_at) DESC";
  const [rows, count] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM posts ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...args, q.limit ?? 100, q.offset ?? 0),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM posts ${w}`).bind(...args),
  ]);
  return { rows: rows.results as PostRow[], total: (count.results[0] as { n: number }).n };
}
