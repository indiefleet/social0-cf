import type { Env } from "../env";
import { cancelDelivery } from "../scheduler/delivery";
import { addEvent, getPostRow, refreshPostStatus } from "./store";

type OpenDelivery = { id: string; post_id: string; platform: string; others: number };

/**
 * Removes an account and settles every delivery still waiting on it, so no post
 * is left "scheduled" or "publishing" forever:
 * - drafts, and scheduled posts that still target other accounts, simply drop it;
 * - anything else (in flight, or its only target) fails with "Account disconnected".
 * Returns false when there was no such account.
 */
export async function disconnectAccount(env: Env, accountId: string): Promise<boolean> {
  const open = await env.DB.prepare(
    `SELECT d.id, d.post_id, d.platform,
       (SELECT COUNT(*) FROM deliveries o WHERE o.post_id = d.post_id AND o.account_id != d.account_id) AS others
     FROM deliveries d WHERE d.account_id = ? AND d.status IN ('pending','running')`,
  )
    .bind(accountId)
    .all<OpenDelivery>();

  // Stop the alarms first so nothing publishes while we rewrite the rows.
  for (const d of open.results) await cancelDelivery(env, d.id);

  const now = Date.now();
  const affected = new Set<string>();
  for (const d of open.results) {
    const post = await getPostRow(env, d.post_id);
    if (!post) continue;
    affected.add(post.id);
    const drop = post.status === "draft" || (post.status === "scheduled" && d.others > 0);
    if (drop) await env.DB.prepare("DELETE FROM deliveries WHERE id = ?").bind(d.id).run();
    else
      await env.DB.prepare("UPDATE deliveries SET status = 'failed', error = 'Account disconnected', updated_at = ? WHERE id = ?")
        .bind(now, d.id)
        .run();
    await addEvent(env, post.id, "account_disconnected", d.platform, d.id);
  }

  const r = await env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId).run();
  for (const id of affected) await refreshPostStatus(env, id);
  return (r.meta.changes ?? 0) > 0;
}
