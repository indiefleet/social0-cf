import type { Env } from "../env";
import { getPlatform, PLATFORM_ORDER } from "../platforms";
import { refreshPostStatuses } from "../lib/store";
import { deliveryStub } from "./delivery";

/** Accounts refreshed per run; a run every 15 minutes gets through any number of them. */
const REFRESH_BATCH = 5;

/**
 * Renews logins that die unless they are renewed in time (Threads and Instagram, 60 days).
 * Publishing renews them too, but an account with a long gap between posts would miss the window,
 * and its next scheduled post would fail. Returns how many accounts it tried.
 */
export async function refreshExpiringLogins(env: Env, now = Date.now()): Promise<number> {
  let tried = 0;
  for (const platform of PLATFORM_ORDER) {
    const ahead = getPlatform(platform)?.refreshAheadMs;
    if (!ahead) continue;
    // In random order, so a few that keep failing can't hold up the rest.
    const { results } = await env.DB.prepare(
      "SELECT id FROM accounts WHERE platform = ? AND status = 'active' AND expires_at > ? AND expires_at < ? ORDER BY RANDOM() LIMIT ?",
    )
      .bind(platform, now, now + ahead, REFRESH_BATCH)
      .all<{ id: string }>();
    for (const { id } of results) {
      tried++;
      try {
        await deliveryStub(env, `account:${id}`).refreshAccount(id);
      } catch (e) {
        console.error(`Couldn't refresh the login of account ${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return tried;
}

/** A pending delivery this far past its run time should have been claimed by its alarm. */
export const PENDING_GRACE_MS = 10 * 60_000;
/**
 * A running delivery records every step in D1, and its longest planned pause is the 20-minute
 * retry: one untouched for this long has most likely lost its alarm. (One that is only waiting
 * out a database outage still has its alarm, and is left alone.)
 */
export const RUNNING_STALE_MS = 2 * 60 * 60_000;
/** Deliveries checked per run, to stay well inside one invocation's subrequest budget. */
export const SWEEP_BATCH = 50;

/**
 * Re-arms deliveries whose Durable Object alarm never got set or was lost: for example the
 * request that created the post died between writing D1 and arming the alarms, or an alarm
 * handler crashed past the runtime's retries. Without this such a post sits in "scheduled"
 * or "publishing" forever. Runs from the cron trigger; returns how many it re-armed.
 */
export async function sweepDeliveries(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT d.id FROM deliveries d JOIN posts p ON p.id = d.post_id
     WHERE p.status <> 'draft'
       AND ((d.status = 'pending' AND d.run_at < ?) OR (d.status = 'running' AND d.updated_at < ?))
     ORDER BY d.updated_at LIMIT ?`,
  )
    .bind(now - PENDING_GRACE_MS, now - RUNNING_STALE_MS, SWEEP_BATCH)
    .all<{ id: string }>();
  // Posts whose deliveries are all finished but still read as scheduled: the request that finished them
  // (disconnecting an account, say) stopped before it updated the post. They would never show as failed.
  const stuck = await env.DB.prepare(
    `SELECT id FROM posts WHERE status IN ('scheduled', 'publishing') AND updated_at < ?
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE post_id = posts.id AND status IN ('pending', 'running')) LIMIT ?`,
  )
    .bind(now - PENDING_GRACE_MS, SWEEP_BATCH)
    .all<{ id: string }>();
  await refreshPostStatuses(env, stuck.results.map((p) => p.id));

  let armed = 0;
  for (const { id } of results) {
    try {
      if (await deliveryStub(env, id).ensureArmed(id)) {
        armed++;
        console.warn(`Delivery ${id} had no alarm; re-armed it.`);
      }
    } catch (e) {
      console.error(`Couldn't check delivery ${id}'s alarm: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return armed;
}
