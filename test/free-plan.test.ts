// D1 on the Workers Free plan takes 1,000 queries per invocation (a batch counts as one); past that every call throws.
import { beforeEach, expect, it, vi } from "vitest";
import { fakeEnv, type FakeD1 } from "./helpers/fakes";

vi.mock("cloudflare:workers", () => ({ DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} } }));
const { default: app } = await import("../src/index");
const { createApiKey } = await import("../src/lib/auth");
const { createPost } = await import("../src/lib/posts");
const { upsertAccounts } = await import("../src/lib/store");

const D1_FREE_QUERIES = 1000;
let env: ReturnType<typeof fakeEnv>;
let accountId: string;
let key: string;

beforeEach(async () => {
  env = fakeEnv();
  key = (await createApiKey(env, "k")).key;
  const token = { tokens: { accessToken: "t" }, displayName: null, avatarUrl: null };
  [{ id: accountId }] = await upsertAccounts(env, "bluesky", [{ platformUserId: "u", username: "u", ...token }]);
});

/** Runs one request with D1 refusing the query past the limit. */
async function limited(method: string, path: string, body?: unknown) {
  const db = env.DB as unknown as FakeD1;
  const { prepare, batch } = db;
  let used = 0;
  const spend = () => {
    if (++used > D1_FREE_QUERIES) throw new Error("Too many API requests by single worker invocation.");
  };
  db.prepare = (sql: string) => {
    const wrap = (s: ReturnType<typeof prepare>): ReturnType<typeof prepare> =>
      new Proxy(s, {
        get(t, p) {
          const v = Reflect.get(t, p, t);
          if (p === "bind") return (...a: unknown[]) => wrap(t.bind(...a));
          if (p === "first" || p === "all" || p === "run") return (...a: unknown[]) => (spend(), (v as (...x: unknown[]) => unknown).apply(t, a));
          return v;
        },
      });
    return wrap(prepare.call(db, sql));
  };
  db.batch = (stmts) => (spend(), batch.call(db, stmts));
  try {
    return await app.fetch(
      new Request(`https://s0.test/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }),
      env,
    );
  } finally {
    db.prepare = prepare;
    db.batch = batch;
  }
}

const schedule = (text: string) => createPost(env, { text, mediaIds: [], accountIds: [accountId], scheduledAt: Date.now() + 3_600_000 });

it("disconnecting an account with 340 scheduled posts settles every one", async () => {
  for (let i = 0; i < 340; i++) await schedule(`p${i}`);
  const r = await limited("DELETE", `/accounts/${accountId}`);
  expect(r.status).toBe(204);
  expect(env.DB.rows("SELECT id FROM posts WHERE status <> 'failed'")).toHaveLength(0);
});
