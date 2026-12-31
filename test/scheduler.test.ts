// Scheduling and data integrity: the Delivery Durable Object, post lifecycle
// (create/update/publish/delete), status rollups and account disconnects,
// run against a real SQLite-backed D1 double and in-memory Durable Objects.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform, StepResult, Tokens } from "../src/platforms/types";
import { fakeEnv } from "./helpers/fakes";

const fake = vi.hoisted(() => ({
  publish: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

vi.mock("../src/platforms", () => {
  const limits = { maxChars: 280, maxImages: 4, allowsVideo: true, textOnly: true };
  const make = (id: string): Platform =>
    ({
      id,
      name: id.toUpperCase(),
      appFields: [],
      connect: { kind: "credentials", fields: [], verify: async () => [] },
      limits,
      publish: (...a: unknown[]) => fake.publish(...a),
      refresh: (...a: unknown[]) => fake.refresh(...a),
    }) as unknown as Platform;
  // Like Threads/Instagram: 60-day tokens, refreshed on any post in their last 30 days.
  const threads = { ...make("threads"), refreshAheadMs: 30 * 24 * 3_600_000 } as Platform;
  const all: Record<string, Platform> = { x: make("x"), bluesky: make("bluesky"), threads };
  return { PLATFORMS: all, PLATFORM_ORDER: Object.keys(all), getPlatform: (id: string) => all[id] ?? null };
});

// Imported after the mocks above are registered.
const { createPost, updatePost, deletePost, publishExisting, listPosts, validatePost, disconnectAccount } = await import("../src/lib/posts");
const { upsertAccounts, deliveriesFor, getMediaRows, postDTOs, refreshPostStatus, getPostRow } = await import("../src/lib/store");
const { PlatformError } = await import("../src/platforms/types");

type Env = ReturnType<typeof fakeEnv>;
type Row = Record<string, unknown>;

let env: Env;
const HOUR = 3_600_000;

beforeEach(() => {
  env = fakeEnv();
  fake.publish.mockReset();
  fake.refresh.mockReset();
  fake.publish.mockImplementation(async (): Promise<StepResult> => ({ kind: "done", platformPostId: "p1", url: "https://x.test/p1" }));
});
afterEach(() => vi.useRealTimers());

async function account(platform: "x" | "bluesky" | "threads" = "x", user = "u1", tokens: Tokens = { accessToken: "a" }) {
  const [a] = await upsertAccounts(env, platform, [{ platformUserId: user, username: user, displayName: null, avatarUrl: null, tokens }]);
  return a.id;
}

const deliveries = (postId: string) => env.DB.rows<Row>("SELECT * FROM deliveries WHERE post_id = ? ORDER BY account_id", postId);
const post = (id: string) => env.DB.rows<Row>("SELECT * FROM posts WHERE id = ?", id)[0];
const obj = (deliveryId: string) => env.DELIVERY.get(env.DELIVERY.idFromName(deliveryId)) as unknown as { alarm(): Promise<void> };
const alarmAt = (deliveryId: string) => env.DELIVERY.state(deliveryId)?.alarm ?? null;

describe("Delivery alarm", () => {
  it("publishes once and records it", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    await obj(p.deliveries[0].id).alarm();
    expect(fake.publish).toHaveBeenCalledTimes(1);
    expect(deliveries(p.id)[0]).toMatchObject({ status: "published", platform_post_id: "p1" });
    expect(post(p.id).status).toBe("published");
  });

  it("does not publish again when saving the result fails after the platform accepted the post", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const did = p.deliveries[0].id;
    fake.publish.mockImplementation(async () => {
      env.DB.failNext = /^UPDATE deliveries/; // D1 blips right after the platform said yes
      return { kind: "done", platformPostId: "p1", url: null };
    });
    // The handler must not throw: a thrown alarm is retried by the runtime, which would publish again.
    await expect(obj(did).alarm()).resolves.toBeUndefined();
    expect(alarmAt(did)).not.toBeNull();
    await obj(did).alarm();
    expect(fake.publish).toHaveBeenCalledTimes(1);
    expect(deliveries(p.id)[0]).toMatchObject({ status: "published", platform_post_id: "p1" });
    expect(post(p.id).status).toBe("published");
  });

  it("keeps a wait step's state when saving it fails, instead of restarting the upload", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const did = p.deliveries[0].id;
    fake.publish
      .mockImplementationOnce(async () => {
        env.DB.failNext = /^UPDATE deliveries/;
        return { kind: "wait", afterMs: 5000, state: { uploadId: "u-1" } };
      })
      .mockImplementationOnce(async (_ctx: unknown, input: { state: Row }) => {
        expect(input.state).toEqual({ uploadId: "u-1" });
        return { kind: "done", platformPostId: "p1", url: null };
      });
    await obj(did).alarm(); // publish -> wait, saving fails: replay the saved step next time
    await obj(did).alarm(); // replays the wait (no platform call)
    expect(fake.publish).toHaveBeenCalledTimes(1);
    await obj(did).alarm(); // continues from the saved state
    expect(fake.publish).toHaveBeenCalledTimes(2);
    expect(deliveries(p.id)[0].status).toBe("published");
  });

  it("re-arms itself when D1 is unavailable, instead of leaving the post stuck", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const did = p.deliveries[0].id;
    env.DB.failNext = /^SELECT \* FROM deliveries WHERE id/;
    await expect(obj(did).alarm()).resolves.toBeUndefined();
    expect(fake.publish).not.toHaveBeenCalled();
    expect(alarmAt(did)).toBeGreaterThan(Date.now());
    await obj(did).alarm();
    expect(post(p.id).status).toBe("published");
  });

  it("gives up after repeated infrastructure failures and marks the delivery failed", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const did = p.deliveries[0].id;
    env.DB.beforeExec = (sql) => {
      if (/^SELECT \* FROM deliveries WHERE id/.test(sql)) throw new Error("D1_ERROR: boom");
    };
    let runs = 0;
    while (alarmAt(did) != null && runs < 100) {
      env.DELIVERY.state(did)!.alarm = null;
      await obj(did).alarm();
      runs++;
    }
    expect(runs).toBeLessThan(100);
    env.DB.beforeExec = null;
    expect(fake.publish).not.toHaveBeenCalled();
    expect(deliveries(p.id)[0].status).toBe("failed");
    expect(post(p.id).status).toBe("failed");
  });

  it("does not publish a delivery deleted between the alarm reading it and starting", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const did = p.deliveries[0].id;
    let fired = false;
    env.DB.beforeExec = (sql) => {
      // The post is deleted (or edited) right as the alarm moves the delivery to running.
      if (!fired && /^UPDATE deliveries/.test(sql)) {
        fired = true;
        env.DB.sqlite.prepare("DELETE FROM deliveries WHERE id = ?").run(did);
      }
    };
    await obj(did).alarm();
    expect(fired).toBe(true);
    expect(fake.publish).not.toHaveBeenCalled();
  });
});

describe("token refresh", () => {
  const expired = (): Tokens => ({ accessToken: "old", refreshToken: "r0", expiresAt: Date.now() - 1000 });

  it("retries a transient refresh failure instead of failing the post and asking for a reconnect", async () => {
    const acc = await account("x", "u1", expired());
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    fake.refresh.mockRejectedValue(new PlatformError("LinkedIn token refresh failed: 503", true, false));
    await obj(p.deliveries[0].id).alarm();
    expect(deliveries(p.id)[0]).toMatchObject({ status: "running", attempts: 1 });
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("active");
  });

  it("still asks for a reconnect when the platform rejects the refresh token", async () => {
    const acc = await account("x", "u1", expired());
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    fake.refresh.mockRejectedValue(new PlatformError("invalid_grant", false, true));
    await obj(p.deliveries[0].id).alarm();
    expect(deliveries(p.id)[0]).toMatchObject({ status: "failed" });
    expect(deliveries(p.id)[0].error).toMatch(/Reconnect/);
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("reconnect");
  });

  it("fails at once, asking for a reconnect, when the saved login can't be decrypted", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    env.DB.sqlite.prepare("UPDATE accounts SET tokens_enc = 'garbage'").run();
    await obj(p.deliveries[0].id).alarm();
    expect(deliveries(p.id)[0]).toMatchObject({ status: "failed", attempts: 1 });
    expect(deliveries(p.id)[0].error).toMatch(/ENCRYPTION_KEY/);
    expect(fake.publish).not.toHaveBeenCalled();
  });

  it("refreshes a rotating refresh token once when two deliveries for one account run together", async () => {
    const acc = await account("x", "u1", expired());
    let valid = "r0";
    let n = 0;
    fake.refresh.mockImplementation(async ({ tokens }: { tokens: Tokens }) => {
      // Like X: each refresh token works once and is replaced by a new one.
      if (tokens.refreshToken !== valid) throw new PlatformError("invalid_grant", false, true);
      valid = `r${++n}`;
      await new Promise((r) => setTimeout(r, 5));
      return { accessToken: `a${n}`, refreshToken: valid, expiresAt: Date.now() + HOUR };
    });
    const a = await createPost(env, { text: "one", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const b = await createPost(env, { text: "two", mediaIds: [], accountIds: [acc], scheduledAt: null });
    await Promise.all([obj(a.deliveries[0].id).alarm(), obj(b.deliveries[0].id).alarm()]);
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    expect(fake.publish).toHaveBeenCalledTimes(2);
    expect(post(a.id).status).toBe("published");
    expect(post(b.id).status).toBe("published");
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("active");
  });
});

describe("long-lived token refresh window", () => {
  const DAY = 24 * HOUR;
  const lasting = (ms: number): Tokens => ({ accessToken: "old", expiresAt: Date.now() + ms });
  const publishWith = async (platform: "x" | "threads", tokens: Tokens) => {
    const acc = await account(platform, "u1", tokens);
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    await obj(p.deliveries[0].id).alarm();
    return p;
  };
  const storedExpiry = () => env.DB.rows<Row>("SELECT expires_at FROM accounts")[0].expires_at;

  it("refreshes a token inside the platform's window long before it expires, and saves it", async () => {
    fake.refresh.mockResolvedValue({ accessToken: "new", expiresAt: Date.now() + 60 * DAY });
    const p = await publishWith("threads", lasting(20 * DAY));
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    expect(fake.publish.mock.calls[0][0].account.tokens.accessToken).toBe("new");
    expect(storedExpiry()).toBeGreaterThan(Date.now() + 59 * DAY);
    expect(post(p.id).status).toBe("published");
  });

  it("leaves a token outside the window alone", async () => {
    await publishWith("threads", lasting(40 * DAY));
    expect(fake.refresh).not.toHaveBeenCalled();
    expect(fake.publish).toHaveBeenCalledTimes(1);
  });

  it("platforms without a window still refresh only right before expiry", async () => {
    await publishWith("x", lasting(20 * DAY));
    expect(fake.refresh).not.toHaveBeenCalled();
  });

  it("an early refresh that fails publishes with the still-valid token and keeps the account connected", async () => {
    fake.refresh.mockRejectedValue(new Error("Threads token refresh failed: token too new"));
    const p = await publishWith("threads", lasting(20 * DAY));
    expect(fake.publish.mock.calls[0][0].account.tokens.accessToken).toBe("old");
    expect(post(p.id).status).toBe("published");
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("active");
  });

  it("a failed refresh of a token that is about to expire still fails and asks for a reconnect", async () => {
    fake.refresh.mockRejectedValue(new PlatformError("Threads token refresh failed", false, true));
    const p = await publishWith("threads", lasting(60_000));
    expect(fake.publish).not.toHaveBeenCalled();
    expect(deliveries(p.id)[0]).toMatchObject({ status: "failed" });
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("reconnect");
  });
});

describe("updatePost", () => {
  it("keeps the post's id, created time and tracking id", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "draft", mediaIds: [], accountIds: [acc], scheduledAt: null, draft: true });
    const u = await updatePost(env, p.id, { text: "edited", scheduledAt: Date.now() + HOUR, draft: false });
    expect(u.id).toBe(p.id);
    expect(u.status).toBe("scheduled");
    expect(post(p.id)).toMatchObject({ text: "edited", tracking_id: p.id, created_at: p.createdAt });
    expect(env.DB.rows<Row>("SELECT id FROM posts")).toHaveLength(1);
  });

  it("leaves the post untouched when saving the edit fails halfway", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "original", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR });
    env.DB.failNext = /^INSERT INTO deliveries/;
    await expect(updatePost(env, p.id, { text: "edited" })).rejects.toThrow();
    expect(post(p.id)).toMatchObject({ text: "original", status: "scheduled" });
    const ds = deliveries(p.id);
    expect(ds).toHaveLength(1);
    expect(ds[0].id).toBe(p.deliveries[0].id);
    expect(alarmAt(p.deliveries[0].id)).not.toBeNull(); // still armed
  });

  it("moves the schedule: the old alarm is cancelled and the new one armed at the new time", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR });
    const at = Date.now() + 2 * HOUR;
    const u = await updatePost(env, p.id, { scheduledAt: at });
    expect(alarmAt(p.deliveries[0].id)).toBeNull();
    expect(alarmAt(u.deliveries[0].id)).toBe(at);
    expect(deliveries(p.id)).toHaveLength(1);
  });

  it("never re-sends to accounts a rescheduled post already reached", async () => {
    const a1 = await account("x", "u1");
    const a2 = await account("bluesky", "u2");
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [a1, a2], scheduledAt: null });
    const d1 = p.deliveries.find((d) => d.accountId === a1)!;
    const d2 = p.deliveries.find((d) => d.accountId === a2)!;
    fake.publish.mockImplementation(async (ctx: { account: { id: string } }) =>
      ctx.account.id === a1 ? { kind: "done", platformPostId: "ok", url: null } : { kind: "error", message: "nope", retryable: false },
    );
    await obj(d1.id).alarm();
    await obj(d2.id).alarm();
    expect(post(p.id).status).toBe("partial");
    // Retry the failed one tomorrow, then edit the text.
    await publishExisting(env, p.id, { at: Date.now() + 24 * HOUR });
    expect(post(p.id).status).toBe("scheduled");
    fake.publish.mockClear();
    await updatePost(env, p.id, { text: "t2" });
    const ds = deliveries(p.id);
    expect(ds.filter((d) => d.account_id === a1)).toEqual([expect.objectContaining({ id: d1.id, status: "published" })]);
    expect(ds.filter((d) => d.account_id === a2)).toEqual([expect.objectContaining({ status: "pending" })]);
  });

  it("refuses while a delivery is running", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR });
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'running'").run();
    await expect(updatePost(env, p.id, { text: "x" })).rejects.toThrow(/publishing/);
    expect(post(p.id).text).toBe("t");
  });

  it("two concurrent edits never leave two armed deliveries for one account", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR });
    const r = await Promise.allSettled([updatePost(env, p.id, { text: "a" }), updatePost(env, p.id, { text: "b" })]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(env.DB.rows<Row>("SELECT * FROM deliveries")).toHaveLength(1);
    expect(env.DB.rows<Row>("SELECT * FROM posts")).toHaveLength(1);
    const armed = [...env.DELIVERY.states.values()].filter((s) => s.alarm != null);
    expect(armed).toHaveLength(1);
  });
});

describe("publishExisting", () => {
  it("leaves deliveries that are mid-publish alone", async () => {
    const a1 = await account("x", "u1");
    const a2 = await account("bluesky", "u2");
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [a1, a2], scheduledAt: null });
    const running = p.deliveries.find((d) => d.accountId === a1)!;
    const failed = p.deliveries.find((d) => d.accountId === a2)!;
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'running', state = '{\"uploadId\":\"u-9\"}' WHERE id = ?").run(running.id);
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'failed', attempts = 4, error = 'x' WHERE id = ?").run(failed.id);
    env.DELIVERY.state(running.id)!.alarm = 12345; // its next wait step
    await publishExisting(env, p.id);
    const ds = Object.fromEntries(deliveries(p.id).map((d) => [d.id, d]));
    expect(ds[running.id]).toMatchObject({ status: "running", state: '{"uploadId":"u-9"}' });
    expect(alarmAt(running.id)).toBe(12345);
    expect(ds[failed.id]).toMatchObject({ status: "pending", attempts: 0 });
    expect(post(p.id).status).toBe("publishing");
  });

  it("says so when everything left is already publishing", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [acc], scheduledAt: null });
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'running'").run();
    await expect(publishExisting(env, p.id)).rejects.toThrow(/already publishing/);
  });

  it("re-publishes the rest of a partial post after the account that succeeded was disconnected", async () => {
    const a1 = await account("x", "u1");
    const a2 = await account("bluesky", "u2");
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [a1, a2], scheduledAt: null });
    const d1 = p.deliveries.find((d) => d.accountId === a1)!;
    const d2 = p.deliveries.find((d) => d.accountId === a2)!;
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'published', published_at = 1 WHERE id = ?").run(d1.id);
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'failed' WHERE id = ?").run(d2.id);
    env.DB.sqlite.prepare("DELETE FROM accounts WHERE id = ?").run(a1);
    const out = await publishExisting(env, p.id);
    expect(out.deliveries.find((d) => d.id === d2.id)?.status).toBe("pending");
    expect(out.status).toBe("publishing");
  });
});

describe("refreshPostStatus", () => {
  it("reports a partly published post that is waiting for its retry time as scheduled", async () => {
    const t = Date.now();
    env.DB.sqlite.exec(`
      INSERT INTO posts (id, status, scheduled_at, created_at, updated_at) VALUES ('p', 'scheduled', ${t + HOUR}, ${t}, ${t});
      INSERT INTO deliveries (id, post_id, account_id, platform, status, updated_at, published_at) VALUES ('d1', 'p', 'a1', 'x', 'published', ${t}, ${t});
      INSERT INTO deliveries (id, post_id, account_id, platform, status, updated_at) VALUES ('d2', 'p', 'a2', 'x', 'pending', ${t});
    `);
    expect(await refreshPostStatus(env, "p")).toBe("scheduled");
    env.DB.sqlite.exec(`UPDATE deliveries SET status = 'running' WHERE id = 'd2'`);
    expect(await refreshPostStatus(env, "p")).toBe("publishing");
  });
});

describe("two changes at once", () => {
  it("publish now refuses when an edit lands in between, instead of leaving the post stuck", async () => {
    const p = await createPost(env, { text: "old", mediaIds: [], accountIds: [await account()], scheduledAt: Date.now() + 72 * HOUR });
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = (async (s: never) => {
      env.DB.batch = batch;
      await updatePost(env, p.id, { text: "new" });
      return batch(s);
    }) as typeof env.DB.batch;
    await expect(publishExisting(env, p.id)).rejects.toThrow(/changed/);
    expect((await publishExisting(env, p.id)).status).toBe("publishing");
  });

  it("an editor opened on an older version doesn't undo what changed since", async () => {
    const p = await createPost(env, { text: "v1", mediaIds: [], accountIds: [await account()], scheduledAt: Date.now() + HOUR });
    const edited = await updatePost(env, p.id, { text: "v2" });
    await expect(updatePost(env, p.id, { text: "v1!", updatedAt: p.updatedAt })).rejects.toThrow(/changed/);
    expect((await updatePost(env, p.id, { text: "v3", updatedAt: edited.updatedAt })).text).toBe("v3");
  });

  it("finds a long text with quotes, % and _ in it", async () => {
    const text = `100% "sure"_${"é".repeat(80)}`;
    await createPost(env, { text, mediaIds: [], accountIds: [await account()], scheduledAt: Date.now() + HOUR });
    const before = env.DB.log.length;
    expect((await listPosts(env, { search: text.toUpperCase().replace(/É/g, "é") })).total).toBe(1);
    expect((await listPosts(env, { search: "100_" })).total).toBe(0);
    // D1 refuses LIKE patterns over 50 bytes; the SQLite used here does not.
    expect(env.DB.log.slice(before).join()).not.toMatch(/ LIKE /);
  });
});

it("lists the newest draft first, whatever time is planned for an older one", async () => {
  const acc = await account();
  await createPost(env, { text: "older", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR, draft: true });
  await createPost(env, { text: "newest", mediaIds: [], accountIds: [acc], scheduledAt: null, draft: true });
  expect((await listPosts(env, { status: "draft", limit: 1 })).rows[0].text).toBe("newest");
});

describe("disconnectAccount", () => {
  it("a failed post can be sent again, and edited, for the accounts that are left", async () => {
    const [a1, a2] = [await account("x", "u1"), await account("bluesky", "u2")];
    const post = await createPost(env, { text: "x", mediaIds: [], accountIds: [a1, a2], options: {}, scheduledAt: null });
    env.DB.sqlite.exec("UPDATE deliveries SET status = 'failed'; UPDATE posts SET status = 'failed'");
    await disconnectAccount(env, a1);
    const at = Date.now() + 3600_000;
    expect((await publishExisting(env, post.id, { at })).status).toBe("scheduled");
    expect(deliveries(post.id).map((d) => [d.account_id, d.status]).sort()).toEqual([[a1, "failed"], [a2, "pending"]].sort());
    expect((await updatePost(env, post.id, { text: "y" })).text).toBe("y");
    await disconnectAccount(env, a2);
    await expect(publishExisting(env, post.id)).rejects.toThrow(/disconnected/);
  });
  it("fails the account's open deliveries, cancels their alarms and re-rolls the posts", async () => {
    const a1 = await account("x", "u1");
    const a2 = await account("bluesky", "u2");
    const solo = await createPost(env, { text: "solo", mediaIds: [], accountIds: [a1], scheduledAt: Date.now() + HOUR });
    const both = await createPost(env, { text: "both", mediaIds: [], accountIds: [a1, a2], scheduledAt: Date.now() + HOUR });
    const draft = await createPost(env, { text: "d", mediaIds: [], accountIds: [a1, a2], scheduledAt: null, draft: true });
    expect(await disconnectAccount(env, a1)).toBe(true);
    expect(alarmAt(solo.deliveries[0].id)).toBeNull();
    expect(post(solo.id).status).toBe("failed");
    expect(deliveries(solo.id)[0]).toMatchObject({ status: "failed", error: "Account disconnected" });
    expect(post(both.id).status).toBe("scheduled");
    // A draft simply loses that target.
    expect(deliveries(draft.id).map((d) => d.account_id)).toEqual([a2]);
    expect(post(draft.id).status).toBe("draft");
    // A scheduled post with another target drops this one; the rest still publishes.
    expect(deliveries(both.id).map((d) => d.account_id)).toEqual([a2]);
    env.DB.sqlite.prepare("UPDATE deliveries SET run_at = ?").run(Date.now());
    await obj(both.deliveries.find((d) => d.accountId === a2)!.id).alarm();
    expect(post(both.id).status).toBe("published");
    expect(await disconnectAccount(env, a1)).toBe(false);
  });
});

describe("D1's 100 bound-parameter cap", () => {
  it("loads deliveries and media for more than 100 posts (the dashboard lists 200)", async () => {
    const t = Date.now();
    const ins = env.DB.sqlite.prepare("INSERT INTO posts (id, media_ids, status, created_at, updated_at) VALUES (?, ?, 'draft', ?, ?)");
    const insM = env.DB.sqlite.prepare("INSERT INTO media (id, r2_key, filename, mime, size, created_at) VALUES (?, 'k', 'f', 'image/png', 1, ?)");
    const insD = env.DB.sqlite.prepare("INSERT INTO deliveries (id, post_id, account_id, platform, status, updated_at) VALUES (?, ?, 'a', 'x', 'pending', ?)");
    for (let i = 0; i < 150; i++) {
      ins.run(`p${i}`, JSON.stringify([`m${i}`]), t + i, t);
      insM.run(`m${i}`, t);
      insD.run(`d${i}`, `p${i}`, t);
    }
    const { rows, total } = await listPosts(env, { limit: 200 });
    expect(total).toBe(150);
    const dtos = await postDTOs(env, rows, "https://h.test");
    expect(dtos).toHaveLength(150);
    expect(dtos.every((d) => d.deliveries.length === 1 && d.media.length === 1)).toBe(true);
    expect((await deliveriesFor(env, rows.map((r) => r.id))).length).toBe(150);
    const mediaIds = rows.map((r) => (JSON.parse(r.media_ids) as string[])[0]);
    expect((await getMediaRows(env, mediaIds)).map((m) => m.id)).toEqual(mediaIds);
  });

  it("rejects a status filter with too many or unknown values instead of erroring", async () => {
    const many = Array.from({ length: 150 }, (_, i) => `s${i}`).join(",");
    await expect(listPosts(env, { status: many })).resolves.toEqual({ rows: [], total: 0 });
    await expect(listPosts(env, { status: "draft,published" })).resolves.toMatchObject({ total: 0 });
  });

  it("answers a post with too many accounts with a user error", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `acc${i}`);
    await expect(validatePost(env, { text: "t", mediaIds: [], accountIds: ids, scheduledAt: null })).rejects.toThrow(/account/);
  });
});

describe("deletePost", () => {
  it("cancels armed alarms and removes everything", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR });
    expect(await deletePost(env, p.id)).toBe(true);
    expect(alarmAt(p.deliveries[0].id)).toBeNull();
    expect(await getPostRow(env, p.id)).toBeNull();
    expect(env.DB.rows("SELECT * FROM deliveries")).toHaveLength(0);
  });
});

describe("scheduling failures", () => {
  it("a delivery whose alarm can't be armed is marked failed, not left pending forever", async () => {
    const acc = await account();
    // Arming any delivery fails (the Durable Object is unreachable).
    const get = env.DELIVERY.get.bind(env.DELIVERY);
    env.DELIVERY.get = () => {
      throw new Error("DO unavailable");
    };
    const p = await createPost(env, { text: "t", mediaIds: [], accountIds: [acc], scheduledAt: Date.now() + HOUR });
    env.DELIVERY.get = get;
    expect(p.status).toBe("failed");
    expect(deliveries(p.id)[0]).toMatchObject({ status: "failed" });
    expect(deliveries(p.id)[0].error).toMatch(/Retry/);
  });
});

describe("refreshAccountTokens", () => {
  it("publishes with refreshed tokens even if saving them fails", async () => {
    const acc = await account("x", "u1", { accessToken: "old", refreshToken: "r0", expiresAt: Date.now() - 1000 });
    fake.refresh.mockResolvedValue({ accessToken: "new", refreshToken: "r1", expiresAt: Date.now() + HOUR });
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    env.DB.failNext = /^UPDATE accounts SET tokens_enc/;
    await obj(p.deliveries[0].id).alarm();
    expect(fake.publish.mock.calls[0][0].account.tokens.accessToken).toBe("new");
    expect(post(p.id).status).toBe("published");
  });
});

describe("a step that is interrupted or can't start", () => {
  const upload = (state: Record<string, unknown>): StepResult => ({ kind: "wait", afterMs: 5000, state });

  it("does not send the post again when the object restarts after the create request went out", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const id = p.deliveries[0].id;
    let sent = 0;
    fake.publish.mockImplementation(async (ctx: { beforeCreate?: () => Promise<void> }) => {
      await ctx.beforeCreate?.();
      if (++sent > 1) return { kind: "done", platformPostId: "p2", url: null };
      return new Promise(() => {}); // the platform took it, but this object died before the answer
    });
    void obj(id).alarm();
    await vi.waitFor(() => expect(sent).toBe(1));
    await obj(id).alarm(); // the runtime re-runs the alarm
    expect(sent).toBe(1);
    expect(deliveries(p.id)[0]).toMatchObject({ status: "failed" });
    expect(deliveries(p.id)[0].error).toMatch(/may have been published/);
  });

  it("a create the platform refused is still retried", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const id = p.deliveries[0].id;
    fake.publish.mockImplementationOnce(async (ctx: { beforeCreate?: () => Promise<void> }) => {
      await ctx.beforeCreate?.();
      return { kind: "error", message: "429", retryable: true };
    });
    await obj(id).alarm();
    expect(deliveries(p.id)[0].status).toBe("running");
    await obj(id).alarm();
    expect(deliveries(p.id)[0].status).toBe("published");
  });

  it("keeps the saved progress when D1 fails before the platform is called", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const id = p.deliveries[0].id;
    fake.publish.mockResolvedValueOnce(upload({ phase: "status", publishId: "v1" }));
    await obj(id).alarm();
    env.DB.failNext = /^SELECT value FROM settings/; // app keys
    await obj(id).alarm();
    await obj(id).alarm();
    expect(fake.publish.mock.calls.at(-1)![1].state).toEqual({ phase: "status", publishId: "v1" });
  });

  it("keeps the saved progress when a token refresh fails for now", async () => {
    const acc = await account("x", "u1", { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + HOUR });
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const id = p.deliveries[0].id;
    fake.publish.mockResolvedValueOnce(upload({ phase: "status", publishId: "v1" }));
    await obj(id).alarm();
    vi.useFakeTimers({ now: Date.now() + HOUR, toFake: ["Date"] });
    fake.refresh.mockRejectedValueOnce(new PlatformError("X is down", true));
    await obj(id).alarm();
    fake.refresh.mockResolvedValue({ accessToken: "b", refreshToken: "r2", expiresAt: Date.now() + HOUR });
    await obj(id).alarm();
    expect(fake.publish.mock.calls.at(-1)![1].state).toEqual({ phase: "status", publishId: "v1" });
  });

  it("a D1 error while loading the account is retried, not reported as a lost ENCRYPTION_KEY", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    env.DB.failNext = /^SELECT \* FROM accounts WHERE id/;
    await obj(p.deliveries[0].id).alarm();
    expect(deliveries(p.id)[0].status).toBe("running");
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("active");
    await obj(p.deliveries[0].id).alarm();
    expect(deliveries(p.id)[0].status).toBe("published");
  });

  it("a network error during a token refresh is retried and keeps the account connected", async () => {
    const acc = await account("x", "u1", { accessToken: "a", refreshToken: "r", expiresAt: Date.now() - 1000 });
    fake.refresh.mockRejectedValueOnce(new TypeError("fetch failed"));
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    await obj(p.deliveries[0].id).alarm();
    expect(deliveries(p.id)[0].status).toBe("running");
    expect(env.DB.rows<Row>("SELECT status FROM accounts")[0].status).toBe("active");
  });
});

describe("post status after a delivery finishes", () => {
  it("catches up when the status update failed right after the delivery was recorded", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const id = p.deliveries[0].id;
    let done = false;
    env.DB.beforeExec = (sql) => {
      if (/^UPDATE deliveries SET status = \?, platform_post_id/.test(sql)) done = true;
      else if (done && /^UPDATE posts SET status/.test(sql)) {
        env.DB.beforeExec = null;
        throw new Error("D1_ERROR: boom");
      }
    };
    await obj(id).alarm();
    expect(deliveries(p.id)[0].status).toBe("published");
    await obj(id).alarm();
    expect(post(p.id).status).toBe("published");
    expect(fake.publish).toHaveBeenCalledTimes(1);
  });

  it("two deliveries finishing together can't leave the post publishing", async () => {
    const t = Date.now();
    env.DB.sqlite.exec(`
      INSERT INTO posts (id, status, created_at, updated_at) VALUES ('p', 'publishing', ${t}, ${t});
      INSERT INTO deliveries (id, post_id, account_id, platform, status, updated_at, published_at) VALUES ('d1', 'p', 'a1', 'x', 'published', ${t}, ${t});
      INSERT INTO deliveries (id, post_id, account_id, platform, status, updated_at) VALUES ('d2', 'p', 'a2', 'bluesky', 'running', ${t});
    `);
    // d2 finishes and updates the post between d1 reading the deliveries and writing the post.
    let other: Promise<unknown> | null = null;
    const prepare = env.DB.prepare.bind(env.DB);
    (env.DB as { prepare: unknown }).prepare = (sql: string) => {
      const s = prepare(sql) as any;
      if (other || !/^UPDATE posts SET status/.test(sql)) return s;
      const bind = s.bind.bind(s);
      s.bind = (...a: unknown[]) => {
        const b = bind(...a);
        const run = b.run.bind(b);
        b.run = async () => {
          env.DB.sqlite.exec(`UPDATE deliveries SET status = 'published', published_at = ${t} WHERE id = 'd2'`);
          other = refreshPostStatus(env, "p");
          await other;
          return run();
        };
        return b;
      };
      other = Promise.resolve();
      return s;
    };
    await refreshPostStatus(env, "p");
    expect(post("p").status).toBe("published");
  });
});

describe("createPost", () => {
  it("saves nothing when it fails, so a client that tries again doesn't post twice", async () => {
    const acc = await account();
    env.DB.failNext = /^INSERT INTO events/;
    await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null }).catch(() => {});
    expect(env.DB.rows("SELECT * FROM posts")).toHaveLength(0);
  });
});
