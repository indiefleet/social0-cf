import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { mediaRefs } from "../lib/media";
import {
  addEvent,
  getAccount,
  getAppCreds,
  getMediaRows,
  getPostRow,
  markReconnect,
  refreshPostStatus,
  saveAccountTokens,
  type DeliveryRow,
} from "../lib/store";
import { getPlatform } from "../platforms";
import { PlatformError, type StepResult } from "../platforms/types";

/** Backoff for retryable failures: 1 min, 5 min, 20 min. A 4th failure is final. */
export const RETRY_DELAYS = [60_000, 5 * 60_000, 20 * 60_000];
/** Guard against a platform that keeps answering "wait" forever (e.g. a stuck video). */
const MAX_STEPS = 240;

/**
 * One Durable Object per delivery (post x account). Its alarm is the schedule:
 * durable, no cron needed, and each run gets the DO's 30 s CPU budget.
 */
export class Delivery extends DurableObject<Env> {
  async schedule(deliveryId: string, runAt: number): Promise<void> {
    await this.ctx.storage.put("id", deliveryId);
    await this.ctx.storage.put("steps", 0);
    await this.ctx.storage.setAlarm(Math.max(runAt, Date.now()));
  }

  async cancel(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm(): Promise<void> {
    const id = await this.ctx.storage.get<string>("id");
    if (!id) return;
    const steps = ((await this.ctx.storage.get<number>("steps")) ?? 0) + 1;
    await this.ctx.storage.put("steps", steps);
    const next = await runDelivery(this.env, id, steps);
    if (next != null) await this.ctx.storage.setAlarm(Date.now() + next);
  }
}

export function deliveryStub(env: Env, deliveryId: string) {
  return env.DELIVERY.get(env.DELIVERY.idFromName(deliveryId)) as DurableObjectStub<Delivery>;
}

export async function scheduleDelivery(env: Env, deliveryId: string, runAt: number) {
  await deliveryStub(env, deliveryId).schedule(deliveryId, runAt);
}

export async function cancelDelivery(env: Env, deliveryId: string) {
  await deliveryStub(env, deliveryId).cancel();
}

/** Runs one step. Returns ms until the next step, or null when the delivery is finished. */
export async function runDelivery(env: Env, deliveryId: string, steps = 1): Promise<number | null> {
  const d = await env.DB.prepare("SELECT * FROM deliveries WHERE id = ?").bind(deliveryId).first<DeliveryRow>();
  if (!d || d.status === "published" || d.status === "failed") return null;
  const post = await getPostRow(env, d.post_id);
  if (!post || post.status === "draft") return null;

  const finish = async (patch: Partial<DeliveryRow>) => {
    const sets = Object.keys(patch).map((k) => `${k} = ?`);
    await env.DB.prepare(`UPDATE deliveries SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...Object.values(patch), Date.now(), d.id)
      .run();
  };

  if (d.status === "pending") {
    await finish({ status: "running" });
    await refreshPostStatus(env, post.id);
  }

  let result: StepResult;
  try {
    const platform = getPlatform(d.platform);
    if (!platform) throw new PlatformError(`Unknown platform ${d.platform}`);
    const account = await getAccount(env, d.account_id);
    if (!account) throw new PlatformError("This account was disconnected.");
    const app = (await getAppCreds(env, d.platform)) ?? {};

    if (platform.refresh && account.tokens.expiresAt && account.tokens.expiresAt < Date.now() + 5 * 60_000) {
      try {
        account.tokens = await platform.refresh({ app, tokens: account.tokens, account });
        await saveAccountTokens(env, account.id, account.tokens);
      } catch (e) {
        throw new PlatformError(`Couldn't refresh the ${platform.name} login: ${msg(e)}. Reconnect the account.`, false, true);
      }
    }

    const mediaIds = JSON.parse(post.media_ids) as string[];
    const media = await mediaRefs(env, await getMediaRows(env, mediaIds));
    const options = (JSON.parse(post.options || "{}") as Record<string, unknown>)[d.platform] as Record<string, unknown> | undefined;

    result = await platform.publish(
      {
        env,
        app,
        account,
        saveTokens: async (t) => {
          account.tokens = t;
          await saveAccountTokens(env, account.id, t);
        },
      },
      { text: post.text, media, options: options ?? {}, state: JSON.parse(d.state || "{}") },
    );
  } catch (e) {
    result =
      e instanceof PlatformError
        ? { kind: "error", message: e.message, retryable: e.retryable, reconnect: e.reconnect }
        : { kind: "error", message: msg(e), retryable: true };
  }

  if (result.kind === "wait" && steps >= MAX_STEPS)
    result = { kind: "error", message: "The platform kept processing for too long. Try again later.", retryable: false };

  switch (result.kind) {
    case "done":
      await finish({
        status: "published",
        platform_post_id: result.platformPostId,
        url: result.url,
        error: null,
        state: "{}",
        published_at: Date.now(),
      });
      await addEvent(env, post.id, "published", `${d.platform}: ${result.url ?? result.platformPostId}`, d.id);
      await refreshPostStatus(env, post.id);
      return null;
    case "wait":
      await finish({ state: JSON.stringify(result.state) });
      return Math.max(1000, result.afterMs);
    case "error": {
      const attempts = d.attempts + 1;
      if (result.reconnect) await markReconnect(env, d.account_id);
      const retry = result.retryable && attempts <= RETRY_DELAYS.length;
      await finish({
        attempts,
        error: result.message,
        state: "{}",
        status: retry ? "running" : "failed",
      });
      await addEvent(env, post.id, retry ? "retry" : "failed", `${d.platform}: ${result.message}`, d.id);
      if (!retry) {
        await refreshPostStatus(env, post.id);
        return null;
      }
      return RETRY_DELAYS[attempts - 1];
    }
  }
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
