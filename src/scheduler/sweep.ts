import type { Env } from "../env";
import { deliveryStub } from "./delivery";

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
