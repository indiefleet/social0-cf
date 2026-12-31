import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { decryptJson, DecryptError, encryptJson } from "../lib/crypto";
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
  type PostRow,
} from "../lib/store";
import { getPlatform } from "../platforms";
import { PlatformError, type AccountRecord, type AppCreds, type Platform, type PublishInput, type StepResult, type Tokens } from "../platforms/types";

/** Backoff for retryable failures: 1 min, 5 min, 20 min. A 4th failure is final. */
export const RETRY_DELAYS = [60_000, 5 * 60_000, 20 * 60_000];
/** Guard against a platform that keeps answering "wait" forever (e.g. a stuck video). */
const MAX_STEPS = 240;
/**
 * When a step throws (D1 or another binding is unavailable) the alarm re-arms itself with
 * this backoff (30 s doubling to 30 min) instead of relying on the runtime's few quick retries.
 */
const INFRA_RETRY_BASE_MS = 30_000;
export const INFRA_RETRY_MAX_MS = 30 * 60_000;
/** Consecutive failed steps (about 5 hours of retrying) before the delivery is marked failed. */
export const MAX_INFRA_FAILURES = 16;
/** Tokens this close to expiry are refreshed before publishing. */
const REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * A step's outcome, saved in the Durable Object's own storage before it is written to D1.
 * If writing it to D1 fails, the next alarm records the saved outcome instead of calling
 * the platform again: a post the platform already accepted is never sent twice.
 */
export type StepOutcome = { result: StepResult; attempts: number; at: number };
export type StepJournal = {
  load(): Promise<StepOutcome | undefined>;
  save(o: StepOutcome): Promise<void>;
  /** Note that the request creating the post is about to go out. */
  markCreate(): Promise<void>;
  /** True when such a request went out in an earlier run whose outcome was never saved. */
  createUnconfirmed(): Promise<boolean>;
  clear(): Promise<void>;
};
const NO_JOURNAL: StepJournal = {
  load: async () => undefined,
  save: async () => {},
  markCreate: async () => {},
  createUnconfirmed: async () => false,
  clear: async () => {},
};

export type RefreshOutcome = { ok: true; tokens: Tokens } | { ok: false; message: string; retryable: boolean; reconnect: boolean };

/**
 * One Durable Object per delivery (post x account). Its alarm is the schedule:
 * durable, no cron needed, and each run gets the DO's 30 s CPU budget.
 * Objects named `account:<id>` serialize that account's token refreshes.
 */
export class Delivery extends DurableObject<Env> {
  async schedule(deliveryId: string, runAt: number): Promise<void> {
    // Start clean: no step count, saved outcome or failure count from an earlier run.
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put("id", deliveryId);
    await this.ctx.storage.put("steps", 0);
    await this.ctx.storage.setAlarm(Math.max(runAt, Date.now()));
  }

  /**
   * Re-arm a delivery whose alarm went missing (see sweep.ts). A no-op when an alarm is set.
   * Never resets saved progress: the step count, saved outcome and failure count are kept,
   * and the delivery's own claim in D1 still guarantees it publishes at most once.
   */
  async ensureArmed(deliveryId: string): Promise<boolean> {
    if ((await this.ctx.storage.getAlarm()) != null) return false;
    const id = await this.ctx.storage.get<string>("id");
    if (id && id !== deliveryId) return false;
    if (!id) {
      await this.ctx.storage.put("id", deliveryId);
      await this.ctx.storage.put("steps", 0);
    }
    await this.ctx.storage.setAlarm(Date.now());
    return true;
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
    let next: number | null;
    try {
      next = await runDelivery(this.env, id, steps, this.journal());
      if (await this.ctx.storage.get("failures")) await this.ctx.storage.delete("failures");
    } catch (e) {
      // Never throw from here: the runtime would retry the alarm a few times within
      // seconds and then drop it, leaving the post in "publishing" for good.
      next = await this.afterFailedStep(id, e);
    }
    // Cancelled while this step ran (post deleted or edited): don't re-arm.
    if (next != null && (await this.ctx.storage.get<string>("id")) === id) await this.ctx.storage.setAlarm(Date.now() + next);
  }

  /** Refresh an account's tokens, one caller at a time (rotating refresh tokens work only once). */
  async refreshAccount(accountId: string): Promise<RefreshOutcome> {
    const s = this.ctx.storage;
    return this.ctx.blockConcurrencyWhile(() =>
      refreshAccountTokens(this.env, accountId, {
        load: () => s.get<string>("tokens"),
        save: (sealed) => s.put("tokens", sealed),
        clear: async () => void (await s.delete("tokens")),
      }),
    );
  }

  private async afterFailedStep(id: string, e: unknown): Promise<number | null> {
    const failures = ((await this.ctx.storage.get<number>("failures")) ?? 0) + 1;
    await this.ctx.storage.put("failures", failures);
    console.error(`Delivery ${id}: step failed (${failures}/${MAX_INFRA_FAILURES}): ${msg(e)}`);
    if (failures < MAX_INFRA_FAILURES) return infraRetryDelay(failures);
    // A saved outcome means the platform already answered: keep trying to record it, never mark it failed.
    if (await this.ctx.storage.get("outcome")) return INFRA_RETRY_MAX_MS;
    try {
      await abandonDelivery(this.env, id, "Couldn't reach the database to publish this. Use Retry.");
      return null;
    } catch (e2) {
      console.error(`Delivery ${id}: couldn't mark it failed: ${msg(e2)}`);
      return INFRA_RETRY_MAX_MS;
    }
  }

  private journal(): StepJournal {
    const s = this.ctx.storage;
    return {
      load: () => s.get<StepOutcome>("outcome"),
      save: (o) => s.put("outcome", o),
      markCreate: () => s.put("creating", true),
      createUnconfirmed: async () => !!(await s.get("creating")),
      clear: async () => {
        await s.delete("creating");
        await s.delete("outcome");
      },
    };
  }
}

export function infraRetryDelay(failures: number): number {
  return Math.min(INFRA_RETRY_BASE_MS * 2 ** (failures - 1), INFRA_RETRY_MAX_MS);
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

const expiresWithin = (t: Tokens, ms: number) => !!t.expiresAt && t.expiresAt < Date.now() + ms;
/** The token is (nearly) dead: it must be refreshed before it can be used. */
const expiresSoon = (t: Tokens) => expiresWithin(t, REFRESH_MARGIN_MS);
/** Time to refresh: inside the platform's refresh window, which can open long before expiry. */
const refreshDue = (p: Platform, t: Tokens) => expiresWithin(t, Math.max(p.refreshAheadMs ?? 0, REFRESH_MARGIN_MS));

/**
 * New tokens, encrypted, in the account object's own storage until D1 has them. A refresh token of X
 * works once: with only the used one left in D1, every later post failed until the account was reconnected.
 */
export type SpareTokens = { load(): Promise<string | undefined>; save(sealed: string): Promise<void>; clear(): Promise<void> };
const NO_SPARE: SpareTokens = { load: async () => undefined, save: async () => {}, clear: async () => {} };

/**
 * Refresh an account's tokens if they are about to expire, and save them. Runs inside the
 * account's Durable Object, so concurrent deliveries for one account refresh once: the
 * second caller finds the fresh tokens already saved.
 */
export async function refreshAccountTokens(env: Env, accountId: string, spare: SpareTokens = NO_SPARE): Promise<RefreshOutcome> {
  const account = await getAccount(env, accountId);
  if (!account) {
    await spare.clear();
    return { ok: false, message: "This account was disconnected.", retryable: false, reconnect: false };
  }
  let inD1 = account.tokens.accessToken;
  const sealed = await spare.load();
  if (sealed) {
    const kept = await decryptJson<{ replaces: string; tokens: Tokens }>(env.ENCRYPTION_KEY, sealed).catch(() => null);
    // Only while D1 still has the tokens they replace: reconnecting the account makes them old.
    if (kept?.replaces === inD1) {
      account.tokens = kept.tokens;
      try {
        await saveAccountTokens(env, account.id, kept.tokens);
        inD1 = kept.tokens.accessToken;
        await spare.clear();
      } catch {
        // D1 is still not writable: the copy stays.
      }
    } else await spare.clear();
  }
  const platform = getPlatform(account.platform);
  if (!platform?.refresh || !refreshDue(platform, account.tokens)) return { ok: true, tokens: account.tokens };
  let tokens: Tokens;
  try {
    const app = (await getAppCreds(env, account.platform)) ?? {};
    tokens = await platform.refresh({ app, tokens: account.tokens, account });
  } catch (e) {
    // An early refresh (the token still has time left) that fails costs nothing: publish with the
    // current token and try again on the next post, rather than failing this one or asking for a reconnect.
    if (!expiresSoon(account.tokens)) {
      console.warn(`Early ${platform.name} token refresh for account ${account.id} failed; using the current token: ${msg(e)}`);
      return { ok: true, tokens: account.tokens };
    }
    // The publisher says when the login is gone; anything else (a network error) is worth retrying.
    const retryable = e instanceof PlatformError ? e.retryable : true;
    const reconnect = e instanceof PlatformError ? e.reconnect : false;
    const message = `Couldn't refresh the ${platform.name} login: ${msg(e)}${reconnect ? ". Reconnect the account." : ""}`;
    return { ok: false, message, retryable, reconnect };
  }
  try {
    await spare.save(await encryptJson(env.ENCRYPTION_KEY, { replaces: inD1, tokens }));
  } catch (e) {
    console.error(`Couldn't keep a copy of the refreshed ${platform.name} tokens: ${msg(e)}`);
  }
  try {
    await saveAccountTokens(env, account.id, tokens);
    await spare.clear();
  } catch (e) {
    // The old refresh token may already be spent: still publish with the new tokens rather than lose this post too.
    console.error(`Couldn't save refreshed ${platform.name} tokens for account ${account.id}: ${msg(e)}`);
  }
  return { ok: true, tokens };
}

/** Runs one step. Returns ms until the next step, or null when the delivery is finished. */
export async function runDelivery(env: Env, deliveryId: string, steps = 1, journal: StepJournal = NO_JOURNAL): Promise<number | null> {
  const d = await env.DB.prepare("SELECT * FROM deliveries WHERE id = ?").bind(deliveryId).first<DeliveryRow>();
  if (!d || d.status === "published" || d.status === "failed") {
    // An earlier run may have recorded the delivery and then failed to update its post.
    if (d) await refreshPostStatus(env, d.post_id);
    await journal.clear();
    return null;
  }
  const post = await getPostRow(env, d.post_id);
  if (!post || post.status === "draft") return null;

  let outcome = await journal.load();
  if (!outcome) {
    // Rescheduled for later while this alarm was already on its way.
    if (d.status === "pending" && d.run_at && d.run_at > Date.now() + 1000) return d.run_at - Date.now();
    if (d.status === "pending") {
      // Claim it. No row changed means it was deleted, edited or re-armed since we read it.
      const claimed = await env.DB.prepare("UPDATE deliveries SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'")
        .bind(Date.now(), d.id)
        .run();
      if (!claimed.meta.changes) return null;
      await refreshPostStatus(env, post.id);
    }
    // A create request went out and this object stopped before saving the answer (a deploy, a crash):
    // the post may be live, so sending it again could publish it twice.
    let result: StepResult = (await journal.createUnconfirmed())
      ? {
          kind: "error",
          message: "Publishing was interrupted before the platform confirmed the post. It may have been published: check your profile before retrying, so it isn't posted twice.",
          retryable: false,
        }
      : await attempt(env, d, post, journal);
    if (result.kind === "wait" && steps >= MAX_STEPS)
      result = { kind: "error", message: "The platform kept processing for too long. Try again later.", retryable: false };
    outcome = { result, attempts: d.attempts + (result.kind === "error" ? 1 : 0), at: Date.now() };
    await journal.save(outcome);
  }
  const next = await record(env, d, outcome);
  await journal.clear();
  return next;
}

/**
 * Call the platform; its failures become error steps. Throws when D1 or another binding is
 * unavailable before the platform was called: the alarm then runs this same step again with
 * its saved state, so a post that is already uploaded or processing is not started over.
 */
async function attempt(env: Env, d: DeliveryRow, post: PostRow, journal: StepJournal): Promise<StepResult> {
  let platform: Platform | null;
  let account: AccountRecord | null;
  let app: AppCreds;
  let input: PublishInput;
  try {
    platform = getPlatform(d.platform);
    if (!platform) throw new PlatformError(`Unknown platform ${d.platform}`);
    account = await getAccount(env, d.account_id);
    if (!account) throw new PlatformError(`This account was disconnected.${d.status === "running" && !sentNote(d.state) ? SENT_NOTE : ""}`);
    app = (await getAppCreds(env, d.platform)) ?? {};

    if (platform.refresh && refreshDue(platform, account.tokens)) {
      const r = await deliveryStub(env, `account:${account.id}`).refreshAccount(account.id);
      if (!r.ok) throw new PlatformError(r.message, r.retryable, r.reconnect);
      account.tokens = r.tokens;
    }

    const mediaIds = JSON.parse(post.media_ids) as string[];
    const media = await mediaRefs(env, await getMediaRows(env, mediaIds));
    const options = (JSON.parse(post.options || "{}") as Record<string, unknown>)[d.platform] as Record<string, unknown> | undefined;
    input = { text: post.text, media, options: options ?? {}, state: JSON.parse(d.state || "{}") };
  } catch (e) {
    // The saved login can't be decrypted (ENCRYPTION_KEY changed or lost): retrying can't help.
    if (e instanceof DecryptError)
      return { kind: "error", message: "Can't read this account's saved login (was ENCRYPTION_KEY changed?). Reconnect the account.", retryable: false, reconnect: true };
    if (e instanceof PlatformError) return { kind: "error", message: `${e.message}${sentNote(d.state)}`, retryable: e.retryable, reconnect: e.reconnect, keepState: true };
    throw e;
  }

  const target = account;
  try {
    return await platform.publish(
      {
        env,
        app,
        account: target,
        saveTokens: async (t) => {
          target.tokens = t;
          await saveAccountTokens(env, target.id, t);
        },
        beforeCreate: () => journal.markCreate(),
      },
      input,
    );
  } catch (e) {
    return e instanceof PlatformError
      ? { kind: "error", message: e.message, retryable: e.retryable, reconnect: e.reconnect }
      : { kind: "error", message: msg(e), retryable: true };
  }
}

/** Write a step's outcome to D1. Safe to repeat with the same outcome. */
async function record(env: Env, d: DeliveryRow, { result, attempts, at }: StepOutcome): Promise<number | null> {
  const finish = async (patch: Partial<DeliveryRow>) => {
    const sets = Object.keys(patch).map((k) => `${k} = ?`);
    await env.DB.prepare(`UPDATE deliveries SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...Object.values(patch), Date.now(), d.id)
      .run();
  };

  switch (result.kind) {
    case "done":
      await finish({
        status: "published",
        platform_post_id: result.platformPostId,
        url: result.url,
        error: result.warning ?? null,
        state: "{}",
        published_at: at,
      });
      await refreshPostStatus(env, d.post_id);
      await addEvent(env, d.post_id, "published", `${d.platform}: ${result.url ?? result.platformPostId}`, d.id);
      if (result.warning) await addEvent(env, d.post_id, "warning", `${d.platform}: ${result.warning}`, d.id);
      return null;
    case "wait":
      await finish({ state: JSON.stringify(result.state) });
      return Math.max(1000, result.afterMs);
    case "error": {
      if (result.reconnect) await markReconnect(env, d.account_id);
      const retry = result.retryable && attempts <= RETRY_DELAYS.length;
      await finish({
        attempts,
        error: result.message,
        state: retry && result.keepState ? d.state : "{}",
        status: retry ? "running" : "failed",
      });
      if (!retry) await refreshPostStatus(env, d.post_id);
      await addEvent(env, d.post_id, retry ? "retry" : "failed", `${d.platform}: ${result.message}`, d.id);
      return retry ? RETRY_DELAYS[attempts - 1] : null;
    }
  }
}

/** Its saved state shows the platform already has the post: a video being processed, or a post awaiting confirmation. */
const SENT_STATES = ['"phase":"status"', '"pub":', '"rkey":'];
export const SENT_NOTE = " It may have been published: check your profile before retrying, so it isn't posted twice.";
const sentNote = (state: string) => (SENT_STATES.some((s) => state.includes(s)) ? SENT_NOTE : "");

/** Give up on a delivery that couldn't run at all, so its post doesn't wait forever. */
export async function abandonDelivery(env: Env, deliveryId: string, message: string): Promise<void> {
  const d = await env.DB.prepare(
    `UPDATE deliveries SET status = 'failed', error = ? || CASE WHEN ${SENT_STATES.map(() => "instr(state, ?) > 0").join(" OR ")} THEN ? ELSE '' END, state = '{}', updated_at = ?
     WHERE id = ? AND status IN ('pending', 'running') RETURNING post_id, platform`,
  )
    .bind(message, ...SENT_STATES, SENT_NOTE, Date.now(), deliveryId)
    .first<{ post_id: string; platform: string }>();
  if (!d) return;
  await refreshPostStatus(env, d.post_id);
  await addEvent(env, d.post_id, "failed", `${d.platform}: ${message}`, deliveryId);
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
