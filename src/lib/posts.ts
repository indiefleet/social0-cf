import type { Env } from "../env";
import { getPlatform } from "../platforms";
import type { CreatePost, PostDTO } from "../shared/api";
import { cancelDelivery, scheduleDelivery } from "../scheduler/delivery";
import { addEvent, deliveriesFor, getMediaRows, getPostRow, postDTOs, refreshPostStatus, type PostRow } from "./store";

export class InputError extends Error {}

type AccountLite = { id: string; platform: string; status: string };

/** Checks text and media against each target platform before anything is saved. */
export async function validatePost(env: Env, input: CreatePost): Promise<AccountLite[]> {
  if (!input.draft && !input.accountIds.length) throw new InputError("Pick at least one account.");
  const ids = [...new Set(input.accountIds)];
  const accounts = ids.length
    ? (
        await env.DB.prepare(`SELECT id, platform, status FROM accounts WHERE id IN (${ids.map(() => "?").join(",")})`)
          .bind(...ids)
          .all<AccountLite>()
      ).results
    : [];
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
    const graphemes = [...new Intl.Segmenter().segment(input.text)].length;
    if (graphemes > p.limits.maxChars) throw new InputError(`${p.name} allows ${p.limits.maxChars} characters; this post has ${graphemes}.`);
    if (!p.limits.textOnly && !media.length) throw new InputError(`${p.name} needs an image or video.`);
    if (images > p.limits.maxImages) throw new InputError(`${p.name} allows up to ${p.limits.maxImages} images.`);
    if (videos && !p.limits.allowsVideo) throw new InputError(`${p.name} can't post video here.`);
    if (videos > 1 || (videos && images)) throw new InputError("Attach one video, or images only.");
  }
  if (input.scheduledAt != null && input.scheduledAt < Date.now() - 60_000) throw new InputError("That time is in the past.");
  return accounts;
}

export async function createPost(env: Env, input: CreatePost, base?: string): Promise<PostDTO> {
  const accounts = await validatePost(env, input);
  const id = crypto.randomUUID();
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
  await env.DB.batch(stmts);
  await addEvent(env, id, input.draft ? "draft" : status, null);
  if (!input.draft) for (const did of deliveryIds) await scheduleDelivery(env, did, runAt);
  return (await postDTOs(env, [(await getPostRow(env, id))!], base))[0];
}

/** Edit a draft or a scheduled post: replace content and targets, re-arm the alarms. */
export async function updatePost(env: Env, id: string, patch: Partial<CreatePost>, base?: string): Promise<PostDTO> {
  const post = await getPostRow(env, id);
  if (!post) throw new InputError("Post not found.");
  if (post.status !== "draft" && post.status !== "scheduled") throw new InputError("Only drafts and scheduled posts can be edited.");
  const old = await deliveriesFor(env, [id]);
  const merged: CreatePost = {
    text: patch.text ?? post.text,
    mediaIds: patch.mediaIds ?? JSON.parse(post.media_ids),
    accountIds: patch.accountIds ?? old.map((d) => d.account_id),
    options: patch.options ?? JSON.parse(post.options),
    scheduledAt: patch.scheduledAt !== undefined ? patch.scheduledAt : post.scheduled_at,
    draft: patch.draft ?? post.status === "draft",
  };
  await validatePost(env, merged);
  for (const d of old) await cancelDelivery(env, d.id);
  await env.DB.prepare("DELETE FROM deliveries WHERE post_id = ?").bind(id).run();
  await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
  // Recreate under the same id so links and the CLI keep working.
  const fresh = await createPost(env, merged, base);
  await env.DB.batch([
    env.DB.prepare("UPDATE posts SET id = ?, created_at = ? WHERE id = ?").bind(id, post.created_at, fresh.id),
    env.DB.prepare("UPDATE deliveries SET post_id = ? WHERE post_id = ?").bind(id, fresh.id),
    env.DB.prepare("UPDATE events SET post_id = ? WHERE post_id = ?").bind(id, fresh.id),
  ]);
  return (await postDTOs(env, [(await getPostRow(env, id))!], base))[0];
}

export async function deletePost(env: Env, id: string): Promise<boolean> {
  const dels = await deliveriesFor(env, [id]);
  for (const d of dels) if (d.status === "pending" || d.status === "running") await cancelDelivery(env, d.id);
  const r = await env.DB.batch([
    env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id),
    env.DB.prepare("DELETE FROM deliveries WHERE post_id = ?").bind(id),
    env.DB.prepare("DELETE FROM events WHERE post_id = ?").bind(id),
  ]);
  return (r[0].meta.changes ?? 0) > 0;
}

/** Publish a draft/scheduled post now, or re-run a post's failed deliveries. */
export async function publishExisting(env: Env, id: string, opts: { onlyFailed?: boolean; at?: number } = {}, base?: string) {
  const post = await getPostRow(env, id);
  if (!post) throw new InputError("Post not found.");
  const dels = await deliveriesFor(env, [id]);
  const targets = dels.filter((d) => (opts.onlyFailed ? d.status === "failed" : d.status !== "published"));
  if (!targets.length) throw new InputError(opts.onlyFailed ? "Nothing failed." : "Nothing left to publish.");
  if (!opts.onlyFailed)
    await validatePost(env, {
      text: post.text,
      mediaIds: JSON.parse(post.media_ids),
      accountIds: dels.map((d) => d.account_id),
      scheduledAt: opts.at ?? null,
    });
  const runAt = opts.at && opts.at > Date.now() ? opts.at : Date.now();
  await env.DB.prepare("UPDATE posts SET status = ?, scheduled_at = ?, updated_at = ? WHERE id = ?")
    .bind(runAt > Date.now() ? "scheduled" : "publishing", runAt, Date.now(), id)
    .run();
  for (const d of targets) {
    await env.DB.prepare("UPDATE deliveries SET status = 'pending', attempts = 0, error = NULL, state = '{}', run_at = ?, updated_at = ? WHERE id = ?")
      .bind(runAt, Date.now(), d.id)
      .run();
    await scheduleDelivery(env, d.id, runAt);
  }
  await addEvent(env, id, opts.onlyFailed ? "retry" : runAt > Date.now() ? "scheduled" : "publishing", null);
  await refreshPostStatus(env, id);
  return (await postDTOs(env, [(await getPostRow(env, id))!], base))[0];
}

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
    const s = q.status === "failed" ? ["failed", "partial"] : q.status === "scheduled" ? ["scheduled", "publishing"] : q.status.split(",");
    where.push(`status IN (${s.map(() => "?").join(",")})`);
    args.push(...s);
  }
  if (q.from) where.push("COALESCE(scheduled_at, created_at) >= ?"), args.push(q.from);
  if (q.to) where.push("COALESCE(scheduled_at, created_at) < ?"), args.push(q.to);
  if (q.accountId) where.push("id IN (SELECT post_id FROM deliveries WHERE account_id = ?)"), args.push(q.accountId);
  if (q.platform) where.push("id IN (SELECT post_id FROM deliveries WHERE platform = ?)"), args.push(q.platform);
  if (q.search) where.push("text LIKE ? ESCAPE '\\'"), args.push(`%${q.search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const order = q.status === "scheduled" ? "scheduled_at ASC" : "COALESCE(published_at, scheduled_at, created_at) DESC";
  const [rows, count] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM posts ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...args, q.limit ?? 100, q.offset ?? 0),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM posts ${w}`).bind(...args),
  ]);
  return { rows: rows.results as PostRow[], total: (count.results[0] as { n: number }).n };
}
