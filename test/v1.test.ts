import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/scheduler/delivery", () => ({
  scheduleDelivery: vi.fn(async () => {}),
  cancelDelivery: vi.fn(async () => {}),
  deliveryStub: () => ({ ensureArmed: async () => false }),
  SENT_NOTE: " (sent)",
}));

import { v1 } from "../src/routes/v1";
import { createApiKey } from "../src/lib/auth";
import { setSetting, upsertAccounts } from "../src/lib/store";
import type { Env } from "../src/env";
import type { PlatformId } from "../src/shared/api";
import { FakeFixedLengthStream, testEnv } from "./helpers/env";

vi.stubGlobal("FixedLengthStream", FakeFixedLengthStream);

const app = new Hono<{ Bindings: Env }>().route("/v1", v1);
const BASE = "https://s0.test";

let env: Env;
let media: ReturnType<typeof testEnv>["media"];
let key: string;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(
    `${BASE}/v1${path}`,
    {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as any };
}

async function connect(platform: PlatformId, username: string) {
  const [a] = await upsertAccounts(env, platform, [
    { platformUserId: `${platform}-${username}`, username, displayName: username, avatarUrl: null, tokens: { accessToken: "t" } },
  ]);
  return a.id;
}

beforeEach(async () => {
  ({ env, media } = testEnv());
  key = (await createApiKey(env, "test")).key;
});

describe("/v1 auth and errors", () => {
  it("answers 401 in Social0's error shape without a key", async () => {
    const res = await app.request(`${BASE}/v1/posts`, {}, env);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
  });
  it("answers 400 validation_error for bad JSON", async () => {
    const r = await call("POST", "/posts", "{nope");
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_error");
  });
});

describe("/v1/me and accounts", () => {
  it("reports the instance timezone for `social0 whoami`", async () => {
    await setSetting(env, "timezone", "Europe/Berlin");
    const r = await call("GET", "/me");
    expect(r.body).toMatchObject({ plan: "self-hosted", timezone: "Europe/Berlin" });
  });
  it("lists X as twitter_x", async () => {
    await connect("x", "me");
    const r = await call("GET", "/accounts");
    expect(r.body.data[0]).toMatchObject({ platform: "twitter_x", username: "me", is_active: true, token_status: "active" });
  });
  it("returns authorization_url from connect, and rejects unknown platforms", async () => {
    const ok = await call("POST", "/accounts/connect", { platform: "twitter_x" });
    expect(ok.body.authorization_url).toBe(`${BASE}/connections?platform=x`);
    const bad = await call("POST", "/accounts/connect", { platform: "myspace" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("validation_error");
  });
});

describe("/v1 scheduling times", () => {
  beforeEach(async () => {
    await connect("bluesky", "me.bsky.social");
    await setSetting(env, "timezone", "America/New_York");
  });

  it("reads the CLI's `+default` wall clock in the instance timezone", async () => {
    const r = await call("POST", "/posts/schedule", { content: "hi", platforms: ["bluesky"], scheduledAt: "2030-07-01T09:00:00+default", timezone: "default" });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ post_id: expect.any(String), scheduled_at: "2030-07-01T13:00:00.000Z", status: "scheduled" });
  });
  it("reads a wall clock in the `timezone` the CLI sends", async () => {
    const r = await call("POST", "/posts/schedule", { content: "hi", platforms: ["bluesky"], scheduledAt: "2030-01-15T09:00:00", timezone: "Asia/Kolkata" });
    expect(r.body.scheduled_at).toBe("2030-01-15T03:30:00.000Z");
  });
  it("keeps explicit offsets exact (the MCP sends Z)", async () => {
    const r = await call("POST", "/posts/schedule", { content: "hi", platforms: ["bluesky"], scheduled_at: "2030-01-15T09:00:00.000Z" });
    expect(r.body.scheduled_at).toBe("2030-01-15T09:00:00.000Z");
    const o = await call("POST", "/posts/schedule", { content: "hi", platforms: ["bluesky"], scheduledAt: "2030-01-15T09:00:00-0800" });
    expect(o.body.scheduled_at).toBe("2030-01-15T17:00:00.000Z");
  });
  it("rejects unknown timezones, bad dates and past times", async () => {
    for (const body of [
      { scheduledAt: "2030-01-15T09:00:00", timezone: "Mars/Olympus" },
      { scheduledAt: "2030-02-30T09:00:00Z" },
      { scheduledAt: "tomorrow" },
      { scheduledAt: "2001-01-01T00:00:00Z" },
    ]) {
      const r = await call("POST", "/posts/schedule", { content: "hi", platforms: ["bluesky"], ...body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe("validation_error");
    }
  });
  it("schedules an existing draft and moves a scheduled one", async () => {
    const draft = await call("POST", "/posts", { content: "draft", platforms: ["bluesky"] });
    expect(draft.status).toBe(201);
    const s1 = await call("POST", `/posts/${draft.body.id}/schedule`, { scheduledAt: "2030-03-01T10:00:00+default" });
    expect(s1.body).toEqual({ post_id: draft.body.id, scheduled_at: "2030-03-01T15:00:00.000Z", status: "scheduled" });
    const s2 = await call("POST", `/posts/${draft.body.id}/schedule`, { scheduledAt: "2030-03-02T10:00:00Z" });
    expect(s2.body.scheduled_at).toBe("2030-03-02T10:00:00.000Z");
    expect((await call("GET", `/posts/${draft.body.id}`)).body).toMatchObject({ status: "scheduled", scheduled_at: "2030-03-02T10:00:00.000Z" });
  });
  it("404s scheduling a post that does not exist", async () => {
    const r = await call("POST", `/posts/${crypto.randomUUID()}/schedule`, { scheduledAt: "2030-03-01T10:00:00Z" });
    expect(r.status).toBe(404);
  });
});

describe("/v1 posts", () => {
  it("resolves platform names and lowercased account ids", async () => {
    const xId = await connect("x", "me");
    const byName = await call("POST", "/posts", { content: "a", platforms: ["twitter_x"] });
    expect(byName.body.platforms).toEqual([expect.objectContaining({ platform: "twitter_x", connected_account_id: xId, status: "draft" })]);
    const byId = await call("POST", "/posts", { content: "a", platforms: [xId.toUpperCase()] });
    expect(byId.body.platforms[0].connected_account_id).toBe(xId);
    const unknown = await call("POST", "/posts", { content: "a", platforms: ["linkedin"] });
    expect(unknown.status).toBe(400);
  });

  it("validates body types instead of failing with 500", async () => {
    for (const body of [{ content: 5 }, { media: "m1" }, { platforms: "bluesky" }, { platform_options: [] }, []]) {
      expect((await call("POST", "/posts", body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("filters by search and platform in SQL, so totals and pages are right", async () => {
    await connect("bluesky", "b");
    await connect("x", "x1");
    await connect("x", "x2");
    for (let i = 0; i < 5; i++) await call("POST", "/posts", { content: `launch ${i}`, platforms: ["bluesky"] });
    await call("POST", "/posts", { content: "other 100%", platforms: ["twitter_x"] });

    const page2 = await call("GET", "/posts?search=LAUNCH&limit=2&page=2");
    expect(page2.body.pagination).toEqual({ page: 2, limit: 2, total: 5, total_pages: 3 });
    expect(page2.body.data).toHaveLength(2);

    // Two X accounts: the filter still applies (it used to return every post).
    const x = await call("GET", "/posts?platform=twitter_x");
    expect(x.body.data.map((p: { content: string }) => p.content)).toEqual(["other 100%"]);
    // LIKE wildcards in the search are literal.
    expect((await call("GET", "/posts?search=%25")).body.pagination.total).toBe(1);
  });

  it("returns bulk-delete results in Social0's {deleted: ids, failed} shape", async () => {
    await connect("bluesky", "b");
    const a = await call("POST", "/posts", { content: "a", platforms: ["bluesky"] });
    const missing = crypto.randomUUID();
    const r = await call("POST", "/posts/bulk-delete", { ids: [a.body.id, missing] });
    expect(r.body).toEqual({ deleted: [a.body.id], failed: [{ id: missing, error: "Post not found." }] });
  });

  it("returns events in the {postId, events: [{phase, platform}]} shape", async () => {
    await connect("bluesky", "b");
    const a = await call("POST", "/posts", { content: "a", platforms: ["bluesky"] });
    const r = await call("GET", `/posts/${a.body.id}/events`);
    expect(r.body).toEqual({ postId: a.body.id, events: [{ id: expect.any(String), phase: "draft", platform: null, message: null, created_at: expect.any(String) }] });
    expect((await call("GET", `/posts/${crypto.randomUUID()}/events`)).status).toBe(404);
  });

  it("404s PATCH, duplicate and post-again for unknown posts", async () => {
    const id = crypto.randomUUID();
    expect((await call("PATCH", `/posts/${id}`, { content: "x" })).status).toBe(404);
    expect((await call("POST", `/posts/${id}/duplicate`)).status).toBe(404);
    expect((await call("POST", `/posts/${id}/post-again`)).status).toBe(404);
  });

  it("duplicates onto accounts that are still connected", async () => {
    const b = await connect("bluesky", "b");
    const x = await connect("x", "x");
    const a = await call("POST", "/posts", { content: "a", platforms: [b, x] });
    await call("DELETE", `/accounts/${x}`);
    const copy = await call("POST", `/posts/${a.body.id}/duplicate`);
    expect(copy.status).toBe(201);
    expect(copy.body.platforms.map((p: { connected_account_id: string }) => p.connected_account_id)).toEqual([b]);
  });
});

describe("/v1 publish and jobs", () => {
  it("publishes now: 202 + Location, then a job the CLI can poll", async () => {
    await connect("bluesky", "b");
    const r = await call("POST", "/posts/publish", { content: "now", platforms: ["bluesky"] });
    expect(r.status).toBe(202);
    expect(r.headers.get("location")).toBe(`/v1/jobs/${r.body.tracking_id}`);
    const job = await call("GET", `/jobs/${r.body.tracking_id}`);
    expect(job.body).toMatchObject({ status: "processing", total: 1, completed: 0, platform_statuses: [{ platform: "bluesky", phase: "queued" }] });
  });

  it("maps finished deliveries to platform_success / platform_failed", async () => {
    await connect("bluesky", "b");
    await connect("x", "x");
    const r = await call("POST", "/posts/publish", { content: "now", platforms: ["bluesky", "twitter_x"] });
    await env.DB.prepare("UPDATE deliveries SET status = 'published', url = 'https://bsky.app/p', published_at = ? WHERE platform = 'bluesky'").bind(Date.now()).run();
    await env.DB.prepare("UPDATE deliveries SET status = 'failed', error = 'Rate limited' WHERE platform = 'x'").run();
    await env.DB.prepare("UPDATE posts SET status = 'partial', published_at = ?").bind(Date.now()).run();
    const job = (await call("GET", `/jobs/${r.body.tracking_id}`)).body;
    expect(job.status).toBe("partial");
    expect(job.platform_statuses.map((p: { phase: string }) => p.phase).sort()).toEqual(["platform_failed", "platform_success"]);
    expect(job.failure_reason).toBe("twitter_x: Rate limited");
    expect(job.completed_at).toEqual(expect.any(String));
  });

  it("refuses to publish a post that is already publishing", async () => {
    await connect("bluesky", "b");
    const r = await call("POST", "/posts/publish", { content: "now", platforms: ["bluesky"] });
    const again = await call("POST", `/posts/${r.body.post_id}/publish`);
    expect(again.status).toBe(409);
    expect((await call("POST", `/posts/${r.body.post_id}/schedule`, { scheduledAt: "2030-01-01T00:00:00Z" })).status).toBe(409);
  });
});

describe("/v1 idempotency", () => {
  beforeEach(async () => {
    await connect("bluesky", "b");
  });

  it("replays the first response for a repeated key", async () => {
    const body = { content: "once", platforms: ["bluesky"] };
    const a = await call("POST", "/posts/publish", body, { "idempotency-key": "k1" });
    const b = await call("POST", "/posts/publish", body, { "idempotency-key": "k1" });
    expect(b.status).toBe(202);
    expect(b.headers.get("idempotent-replayed")).toBe("true");
    expect(b.body).toEqual(a.body);
    expect((await call("GET", "/posts")).body.pagination.total).toBe(1);
  });

  it("answers 409 while the first request with the key is still running", async () => {
    const { sha256 } = await import("../src/lib/crypto");
    const k = await sha256("POST /v1/posts/publish k2");
    await env.DB.prepare("INSERT INTO idempotency (key, response, created_at) VALUES (?, 'pending', ?)").bind(k, Date.now()).run();
    const r = await call("POST", "/posts/publish", { content: "x", platforms: ["bluesky"] }, { "idempotency-key": "k2" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("idempotency_conflict");
    expect((await call("GET", "/posts")).body.pagination.total).toBe(0);
  });

  it("does not remember failures, so a corrected retry goes through", async () => {
    const bad = await call("POST", "/posts/publish", { content: "x", platforms: ["linkedin"] }, { "idempotency-key": "k3" });
    expect(bad.status).toBe(400);
    const good = await call("POST", "/posts/publish", { content: "x", platforms: ["bluesky"] }, { "idempotency-key": "k3" });
    expect(good.status).toBe(202);
    expect(good.headers.get("idempotent-replayed")).toBeNull();
  });
});

describe("/v1 idempotency when things differ or go wrong", () => {
  beforeEach(async () => {
    await connect("bluesky", "b");
  });
  const send = (content: string) => call("POST", "/posts/publish", { content, platforms: ["bluesky"] }, { "idempotency-key": "same" });

  it("refuses a key already used for a different post, instead of reporting that one as sent", async () => {
    await send("first");
    const r = await send("second");
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("idempotency_key_reused");
    expect((await call("GET", "/posts")).body.pagination.total).toBe(1);
  });

  it("says when the publish it replays has since failed", async () => {
    const a = await send("first");
    await env.DB.batch([
      env.DB.prepare("UPDATE posts SET status = 'failed' WHERE id = ?").bind(a.body.post_id),
      env.DB.prepare("UPDATE deliveries SET status = 'failed', error = 'nope' WHERE post_id = ?").bind(a.body.post_id),
    ]);
    const b = await send("first");
    expect(b.status).toBe(202);
    expect(b.body).toMatchObject({ post_id: a.body.post_id, job_status: "failed" });
    expect(b.body.message).toMatch(/nothing was sent again/);
  });

  it("answers with the post it made even when the answer can't be stored", async () => {
    const batch = env.DB.batch.bind(env.DB);
    let calls = 0;
    env.DB.batch = (async (stmts: never) => {
      if (JSON.stringify(stmts).includes("UPDATE idempotency SET response = ?, created_at") && calls++ === 0) throw new Error("D1_ERROR: outage");
      return batch(stmts);
    }) as typeof env.DB.batch;
    const r = await send("first");
    expect(r.status).toBe(202);
    expect(calls).toBe(1);
    // The retry finds the same post, not a second one.
    const again = await send("first");
    expect(again.status).toBe(202);
    expect(again.body.post_id).toBe(r.body.post_id);
  });

  it("a post deleted since is made again, not reported as scheduled", async () => {
    const go = () =>
      call("POST", "/posts/schedule", { content: "later", platforms: ["bluesky"], scheduledAt: new Date(Date.now() + 3600_000).toISOString().slice(0, 16) + ":00Z" }, { "idempotency-key": "again" });
    const first = await go();
    expect((await go()).body.post_id).toBe(first.body.post_id);
    await call("DELETE", `/posts/${first.body.post_id}`);
    const second = await go();
    expect(second.status).toBe(201);
    expect(second.body.post_id).not.toBe(first.body.post_id);
    expect((await call("GET", `/posts/${second.body.post_id}`)).status).toBe(200);
  });
});

describe("/v1 deletes", () => {
  it("keeps posts that are live or going out, as the MCP and CLI promise", async () => {
    await connect("bluesky", "b");
    const make = async () => (await call("POST", "/posts/publish", { content: "x", platforms: ["bluesky"] })).body.post_id as string;
    const [published, partial, publishing, failed] = [await make(), await make(), await make(), await make()];
    for (const [id, status] of [[published, "published"], [partial, "partial"], [failed, "failed"]])
      await env.DB.prepare("UPDATE posts SET status = ? WHERE id = ?").bind(status, id).run();
    expect((await call("DELETE", `/posts/${published}`)).status).toBe(400);
    const r = await call("POST", "/posts/bulk-delete", { ids: [published, partial, publishing, failed, "nope"] });
    expect(r.body.deleted).toEqual([failed]);
    expect(r.body.failed.map((f: { id: string }) => f.id)).toEqual([published, partial, publishing, "nope"]);
    expect(r.body.failed[0].error).toMatch(/draft/i);
    expect((await call("GET", "/posts")).body.pagination.total).toBe(3);
  });
});

describe("/v1 platform_options", () => {
  beforeEach(async () => {
    await connect("tiktok", "t");
    await connect("instagram", "i");
  });
  const draft = (platform_options: unknown) => call("POST", "/posts", { content: "x", platforms: ["tiktok", "instagram"], platform_options });

  it("reads the documented snake_case names", async () => {
    const r = await draft({
      tiktok: { privacy_level: "public", video_title: "T", allow_comments: false, disable_duet: true },
      instagram: { cover_image_url: "https://x/c.jpg", trial_reel: true, first_comment: "hi", collaborators: "a, b" },
    });
    expect(r.body.metadata).toEqual({
      tiktok: { privacy: "PUBLIC_TO_EVERYONE", title: "T", disableComment: true, disableDuet: true },
      instagram: { coverImageUrl: "https://x/c.jpg", isTrialReel: true, firstComment: "hi", collaborators: ["a", "b"] },
    });
  });

  it("keeps the names that already worked", async () => {
    const options = { tiktok: { privacyLevel: "SELF_ONLY", title: "T", disableStitch: true }, instagram: { firstComment: "hi" }, facebook: { link: "https://x" } };
    expect((await draft(options)).body.metadata).toMatchObject({ tiktok: { title: "T", disableStitch: true }, instagram: { firstComment: "hi" }, facebook: { link: "https://x" } });
  });

  it("a PATCH keeps the options it doesn't mention", async () => {
    const d = await draft({ tiktok: { privacy_level: "friends", disable_comment: true }, instagram: { trial_reel: true } });
    const patch = async (o: unknown) => (await call("PATCH", `/posts/${d.body.id}`, { platform_options: o })).body.metadata;
    expect(await patch({ tiktok: { video_title: "T" } })).toEqual({
      tiktok: { privacy: "MUTUAL_FOLLOW_FRIENDS", disableComment: true, title: "T" },
      instagram: { isTrialReel: true },
    });
    await env.DB.prepare("UPDATE posts SET options = ? WHERE id = ?").bind(JSON.stringify({ tiktok: { privacyLevel: "SELF_ONLY" } }), d.body.id).run();
    expect(await patch({ tiktok: { privacy: "public" } })).toEqual({ tiktok: { privacy: "PUBLIC_TO_EVERYONE" } });
  });

  it("reads `accounts`, the documented other name of `platforms`", async () => {
    const accounts = (await call("GET", "/accounts")).body.data as { id: string; platform: string }[];
    const [a, b] = accounts.map((x) => x.id);
    const made = await call("POST", "/posts", { content: "x", accounts: [a] });
    expect(made.body.platforms.map((p: any) => p.connected_account_id)).toEqual([a]);
    const changed = await call("PATCH", `/posts/${made.body.id}`, { accounts: [b] });
    expect(changed.body.platforms.map((p: any) => p.connected_account_id)).toEqual([b]);
    expect((await call("PATCH", `/posts/${made.body.id}`, { content: "y" })).body.platforms).toHaveLength(1);
  });

  it("takes labels and limits that are off", async () => {
    expect((await draft({ tiktok: { brand_content: false }, x: { paidPartnership: false, reply_settings: "everyone" } })).status).toBe(201);
  });

  it("refuses what would silently publish something else", async () => {
    for (const o of [{ tiktok: { content: "other text" } }, { instagram: { media: ["m"] } }, { tiktok: { draft: true } }, { instagram: { story: true } }, { tiktok: { paid_partnership: true } }, { tiktok: { mark_ai_generated: true } }, { twitter_x: { madeWithAi: true } }, { x: { reply_settings: "following" } }]) {
      const r = await draft(o);
      expect(r.status, JSON.stringify(o)).toBe(400);
    }
  });
});

describe("/v1 accounts disconnect", () => {
  it("settles scheduled deliveries instead of leaving posts stuck", async () => {
    const b = await connect("bluesky", "b");
    const x = await connect("x", "x");
    const both = await call("POST", "/posts/schedule", { content: "both", platforms: [b, x], scheduledAt: "2030-01-01T00:00:00Z" });
    const onlyX = await call("POST", "/posts/schedule", { content: "x only", platforms: [x], scheduledAt: "2030-01-01T00:00:00Z" });

    expect((await call("DELETE", `/accounts/${x}`)).status).toBe(204);
    expect((await call("DELETE", `/accounts/${x}`)).status).toBe(404);

    const p1 = (await call("GET", `/posts/${both.body.post_id}`)).body;
    expect(p1.status).toBe("scheduled");
    expect(p1.platforms.map((p: { connected_account_id: string }) => p.connected_account_id)).toEqual([b]);

    const p2 = (await call("GET", `/posts/${onlyX.body.post_id}`)).body;
    expect(p2.status).toBe("failed");
    expect(p2.failure_reason).toBe("twitter_x: Account disconnected");
  });
});

describe("/v1 media", () => {
  it("presigns, uploads without a key, confirms once, and reads back", async () => {
    const pre = await call("POST", "/media/presign", { filename: "a.png", content_type: "image/png", size_bytes: 4 });
    expect(pre.status).toBe(200);
    const put = await app.request(pre.body.upload_url, { method: "PUT", headers: { "content-type": "image/png", "content-length": "4" }, body: new Uint8Array([1, 2, 3, 4]) }, env);
    expect(put.status).toBe(200);
    expect(media.objects.get(pre.body.key)?.bytes.byteLength).toBe(4);

    const confirm = { key: pre.body.key, storage_filename: pre.body.storage_filename, original_filename: "a.png", content_type: "image/png", size_bytes: 4 };
    const c1 = await call("POST", "/media/confirm", confirm);
    expect(c1.status).toBe(201);
    const c2 = await call("POST", "/media/confirm", confirm);
    expect(c2.body.id).toBe(c1.body.id);

    const got = await call("GET", `/media/${c1.body.id.toUpperCase()}`);
    expect(got.body).toMatchObject({ id: c1.body.id, filename: "a.png", content_type: "image/png", size_bytes: 4 });
  });

  it("rejects bad presigns, forged upload links and foreign keys", async () => {
    expect((await call("POST", "/media/presign", { content_type: "application/zip", size_bytes: 4 })).status).toBe(400);
    expect((await call("POST", "/media/presign", { content_type: "image/png" })).status).toBe(400);
    const forged = await app.request(`${BASE}/v1/media/upload/abcdefghijklmnopqrst?e=9999999999999&s=bad`, { method: "PUT", headers: { "content-type": "image/png", "content-length": "1" }, body: "x" }, env);
    expect(forged.status).toBe(403);
    expect((await call("POST", "/media/confirm", { key: "media/x/../../secrets" })).status).toBe(400);
    expect((await call("POST", "/media/confirm", { key: "media/abcdefghijklmnopqrst" })).status).toBe(400);
  });
});
