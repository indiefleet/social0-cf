// The cron sweep that re-arms deliveries whose Durable Object alarm went missing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform, StepResult } from "../src/platforms/types";
import { fakeEnv } from "./helpers/fakes";

const fake = vi.hoisted(() => ({ publish: vi.fn() }));

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

vi.mock("../src/platforms", () => {
  const p = {
    id: "x",
    name: "X",
    appFields: [],
    connect: { kind: "credentials", fields: [], verify: async () => [] },
    limits: { maxChars: 280, maxImages: 4, allowsVideo: true, textOnly: true },
    publish: (...a: unknown[]) => fake.publish(...a),
  } as unknown as Platform;
  return { PLATFORMS: { x: p }, PLATFORM_ORDER: ["x"], getPlatform: (id: string) => (id === "x" ? p : null) };
});

const { createPost } = await import("../src/lib/posts");
const { upsertAccounts } = await import("../src/lib/store");
const { sweepDeliveries, PENDING_GRACE_MS, RUNNING_STALE_MS } = await import("../src/scheduler/sweep");

type Env = ReturnType<typeof fakeEnv>;
type Row = Record<string, unknown>;
let env: Env;
const HOUR = 3_600_000;

beforeEach(() => {
  env = fakeEnv();
  fake.publish.mockReset();
  fake.publish.mockImplementation(async (): Promise<StepResult> => ({ kind: "done", platformPostId: "p1", url: "https://x.test/p1" }));
});

async function account() {
  const [a] = await upsertAccounts(env, "x", [{ platformUserId: "u1", username: "u1", displayName: null, avatarUrl: null, tokens: { accessToken: "a" } }]);
  return a.id;
}
const state = (id: string) => env.DELIVERY.state(id);
const obj = (id: string) => env.DELIVERY.get(env.DELIVERY.idFromName(id)) as unknown as { alarm(): Promise<void> };
const delivery = (postId: string) => env.DB.rows<Row>("SELECT * FROM deliveries WHERE post_id = ?", postId)[0];
const age = (postId: string, col: "run_at" | "updated_at", ms: number) => env.DB.sqlite.prepare(`UPDATE deliveries SET ${col} = ? WHERE post_id = ?`).run(Date.now() - ms, postId);

/** A post whose request died after writing D1 but before arming its alarm. */
async function unarmedPost(scheduledAt: number | null = null) {
  const acc = await account();
  const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt });
  const id = p.deliveries[0].id;
  // Undo what arming did, and the "couldn't schedule" failure it would have recorded.
  await state(id)!.storage.deleteAlarm();
  await state(id)!.storage.deleteAll();
  env.DB.sqlite.prepare("UPDATE deliveries SET status = 'pending', error = NULL WHERE id = ?").run(id);
  env.DB.sqlite.prepare("UPDATE posts SET status = ? WHERE id = ?").run(scheduledAt ? "scheduled" : "publishing", p.id);
  return { postId: p.id, id };
}

describe("sweepDeliveries", () => {
  it("re-arms an overdue pending delivery that has no alarm, which then publishes once", async () => {
    const { postId, id } = await unarmedPost();
    age(postId, "run_at", PENDING_GRACE_MS + 60_000);
    expect(await sweepDeliveries(env)).toBe(1);
    expect(state(id)!.alarm).not.toBeNull();
    await obj(id).alarm();
    expect(fake.publish).toHaveBeenCalledTimes(1);
    expect(delivery(postId)).toMatchObject({ status: "published" });
    // A second sweep finds nothing to do.
    expect(await sweepDeliveries(env)).toBe(0);
  });

  it("leaves a delivery that still has its alarm alone", async () => {
    const acc = await account();
    const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [acc], scheduledAt: null });
    const id = p.deliveries[0].id;
    const at = state(id)!.alarm;
    age(p.id, "run_at", PENDING_GRACE_MS + 60_000);
    expect(await sweepDeliveries(env)).toBe(0);
    expect(state(id)!.alarm).toBe(at);
  });

  it("ignores deliveries that aren't due yet, drafts and finished ones", async () => {
    const future = await unarmedPost(Date.now() + 2 * HOUR);
    const acc = await account();
    const draft = await createPost(env, { text: "d", mediaIds: [], accountIds: [acc], scheduledAt: null, draft: true });
    age(draft.id, "run_at", HOUR);
    const done = await unarmedPost();
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'published' WHERE post_id = ?").run(done.postId);
    age(done.postId, "run_at", HOUR);
    expect(await sweepDeliveries(env)).toBe(0);
    expect(state(future.id)?.alarm ?? null).toBeNull();
    expect(state(draft.deliveries[0].id)?.alarm ?? null).toBeNull();
  });

  it("re-arms a long-silent running delivery without resetting its saved progress", async () => {
    const { postId, id } = await unarmedPost();
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'running', state = '{\"up\":3}' WHERE id = ?").run(id);
    const s = state(id)!;
    await s.storage.put("id", id);
    await s.storage.put("steps", 7);
    age(postId, "updated_at", RUNNING_STALE_MS + 60_000);
    expect(await sweepDeliveries(env)).toBe(1);
    expect(await s.storage.get("steps")).toBe(7);
    await obj(id).alarm();
    expect(fake.publish.mock.calls[0][1].state).toEqual({ up: 3 });
    expect(delivery(postId).status).toBe("published");
  });

  it("does not touch a running delivery that recently made progress", async () => {
    const { id } = await unarmedPost();
    env.DB.sqlite.prepare("UPDATE deliveries SET status = 'running', updated_at = ? WHERE id = ?").run(Date.now() - 30 * 60_000, id);
    expect(await sweepDeliveries(env)).toBe(0);
  });

  it("keeps going when one Durable Object is unreachable", async () => {
    const a = await unarmedPost();
    const b = await unarmedPost();
    age(a.postId, "run_at", HOUR);
    age(b.postId, "run_at", HOUR);
    env.DELIVERY.failing.add(a.id);
    expect(await sweepDeliveries(env)).toBe(1);
    expect(state(b.id)!.alarm).not.toBeNull();
  });
});
