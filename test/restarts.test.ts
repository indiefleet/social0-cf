// Real publishers and Delivery objects against network-level stand-ins: lost answers, restarts, failed writes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeEnv } from "./helpers/fakes";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

const { default: worker, Delivery } = (await import("../src/index")) as any;
const { upsertAccounts, setAppCreds, getAccount } = await import("../src/lib/store");
const { sessionCookie } = await import("../src/lib/auth");
const { createPost, disconnectAccount, publishExisting } = await import("../src/lib/posts");

const DAY = 86_400_000;
let env: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2027, 0, 1));
  env = fakeEnv();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function connect(platform: string, tokens: object): Promise<string> {
  await setAppCreds(env, platform as never, { clientId: "a", clientSecret: "b", clientKey: "k", appId: "a", appSecret: "b" });
  const [a] = await upsertAccounts(env, platform as never, [{ platformUserId: "7", username: "me", displayName: "me", avatarUrl: null, tokens: tokens as never }]);
  return a.id;
}
/** Run alarms in order until none is left, or `rounds` are over. */
async function drain(rounds = 60) {
  for (let i = 0; i < rounds; i++)
    for (const [name, state] of env.DELIVERY.states)
      if (state.alarm != null) {
        vi.setSystemTime(Math.max(Date.now(), state.alarm));
        state.alarm = null;
        await env.DELIVERY.objects.get(name).alarm();
      }
}
const deliveries = () => env.DB.rows("SELECT status, error FROM deliveries") as { status: string; error: string | null }[];
const xApi = (live: string[]) => async (_url: string, init: RequestInit) => {
  live.push(JSON.parse(init.body as string).text);
  return Response.json({ data: { id: "1" } });
};

async function press(cookie: string, body: object) {
  const res = await worker.fetch(
    new Request("https://me.test/api/posts", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ mediaIds: [], scheduledAt: null, draft: false, ...body }) }),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  return { status: res.status, body: await res.json() };
}

it("pressing the button again after an error doesn't post twice", async () => {
  const account = await connect("x", { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + DAY });
  const live: string[] = [];
  vi.stubGlobal("fetch", xApi(live));
  const cookie = (await sessionCookie(env)).split(";")[0];
  let saved = false;
  env.DB.beforeExec = (sql: string) => {
    if (/^INSERT INTO posts/.test(sql)) saved = true;
    else if (saved && /^SELECT \* FROM posts/.test(sql)) {
      env.DB.beforeExec = null;
      throw new Error("D1_ERROR: Network connection lost");
    }
  };
  const body = { id: crypto.randomUUID(), text: "launch day", accountIds: [account] };
  expect((await press(cookie, body)).status).toBe(500);
  expect(await press(cookie, body)).toMatchObject({ status: 200, body: { id: body.id } });
  expect(await press(cookie, { ...body, text: "launch day!" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/first try was saved/) } });
  await drain(3);
  expect(live).toEqual(["launch day"]);
  for (const change of [{ scheduledAt: Date.now() + DAY }, { options: { x: { a: 1 } } }]) expect((await press(cookie, { ...body, ...change })).status).toBe(400);
  // The next new post has its own id.
  expect((await press(cookie, { ...body, id: crypto.randomUUID() })).status).toBe(200);
});

it("a post saved without its alarm goes out on time once the button is pressed again", async () => {
  const account = await connect("x", { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 9 * DAY });
  const live: string[] = [];
  vi.stubGlobal("fetch", xApi(live));
  const cookie = (await sessionCookie(env)).split(";")[0];
  const batch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (stmts: unknown[]) => {
    env.DB.batch = batch;
    await batch(stmts);
    throw new Error("D1_ERROR: Network connection lost");
  };
  const at = Date.now() + 3_600_000;
  expect((await press(cookie, { id: crypto.randomUUID(), text: "hi", accountIds: [account], scheduledAt: at })).status).toBe(200);
  await drain(1);
  if (!live.length) await drain(1);
  expect(live).toEqual(["hi"]);
  expect(Date.now()).toBe(at);
});

it("Threads: a restart while publishing never leads to a second container", async () => {
  const account = await connect("threads", { accessToken: "t", expiresAt: Date.now() + 59 * DAY });
  const containers = new Map<string, string>();
  const live: string[] = [];
  let offline = false;
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    const path = new URL(u).pathname;
    if (path.endsWith("/threads")) {
      const id = String(containers.size + 1);
      containers.set(id, "FINISHED");
      return Response.json({ id });
    }
    if (path.endsWith("/threads_publish")) {
      const id = new URLSearchParams(init.body as string).get("creation_id")!;
      containers.set(id, "PUBLISHED");
      live.push(id);
      offline = true;
      return new Promise(() => {}); // The object stops here.
    }
    if (offline) {
      offline = false;
      throw new TypeError("network connection lost");
    }
    return Response.json({ status: containers.get(path.split("/").pop()!), permalink: "https://t/x" });
  });
  const p = await createPost(env, { text: "hi", mediaIds: [], accountIds: [account], scheduledAt: null });
  const id = p.deliveries[0].id;
  const state = env.DELIVERY.states.get(id);
  await env.DELIVERY.objects.get(id).alarm();
  void env.DELIVERY.objects.get(id).alarm();
  await vi.waitFor(() => expect(live).toHaveLength(1));
  env.DELIVERY.objects.set(id, new Delivery(state, env));
  state.alarm = Date.now();
  await drain(10);
  expect(live).toEqual(["1"]);
  expect(deliveries()[0].status).toBe("published");
});

it("TikTok: a login that fails while the sent video is processing warns before a retry", async () => {
  env.MEDIA = { get: async () => ({ body: new Response(new Uint8Array(10)).body }) };
  env.DB.sqlite.exec("INSERT INTO media VALUES ('v','k','v.mp4','video/mp4',10,0)");
  const account = await connect("tiktok", { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 5 * 60_000 + 20_000 });
  vi.stubGlobal("fetch", async (u: string) => {
    if (u.includes("/oauth/")) return Response.json({ error: "server_error" }, { status: 503 });
    if (u.startsWith("https://up/")) return new Response(null, { status: 201 });
    return Response.json({ data: { publish_id: "v", upload_url: "https://up/", status: "PROCESSING_UPLOAD" }, error: { code: "ok" } });
  });
  await createPost(env, { text: "hi", mediaIds: ["v"], accountIds: [account], scheduledAt: null });
  await drain();
  expect(deliveries()[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/login.*may have been published/) });
});

it("X: one failed token save doesn't sign the account out", async () => {
  const account = await connect("x", { accessToken: "a", refreshToken: "r0", expiresAt: Date.now() });
  let valid = "r0";
  let n = 0;
  const live: string[] = [];
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    if (!u.includes("oauth2")) return xApi(live)(u, init);
    if (new URLSearchParams(init.body as string).get("refresh_token") !== valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
    valid = `r${++n}`;
    return Response.json({ access_token: `a${n}`, refresh_token: valid, expires_in: 7200 });
  });
  env.DB.failNext = /^UPDATE accounts SET tokens_enc/;
  await createPost(env, { text: "monday", mediaIds: [], accountIds: [account], scheduledAt: null });
  await createPost(env, { text: "tuesday", mediaIds: [], accountIds: [account], scheduledAt: Date.now() + DAY });
  await drain(1);
  // Never in the clear in the object's storage.
  const storage = env.DELIVERY.states.get(`account:${account}`);
  expect(JSON.stringify([...(storage.data ?? storage.store ?? new Map())])).not.toContain("r1");
  await drain(5);
  expect(live).toEqual(["monday", "tuesday"]);
  expect((await getAccount(env, account))!.tokens.refreshToken).toBe(valid);
});

it("an alarm already on its way doesn't publish a post that was just moved to later", async () => {
  const account = await connect("x", { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 9 * DAY });
  const live: string[] = [];
  vi.stubGlobal("fetch", xApi(live));
  const p = await createPost(env, { text: "x", mediaIds: [], accountIds: [account], scheduledAt: null, draft: true });
  await publishExisting(env, p.id, { at: Date.now() + DAY });
  await env.DELIVERY.objects.get(p.deliveries[0].id).alarm();
  expect(live).toEqual([]);
  await drain(2);
  expect(live).toEqual(["x"]);
});

it("disconnecting while a video is processed says it may be live", async () => {
  env.DB.sqlite.exec("INSERT INTO media VALUES ('v','k','v.mp4','video/mp4',10,0)");
  const account = await connect("facebook", { accessToken: "t", expiresAt: null });
  vi.stubGlobal("fetch", async (u: string) => Response.json(u.includes("/videos") ? { id: "9" } : { status: { video_status: "processing" } }));
  await createPost(env, { text: "launch", mediaIds: ["v"], accountIds: [account], scheduledAt: null });
  await createPost(env, { text: "later", mediaIds: [], accountIds: [account], scheduledAt: Date.now() + DAY });
  await env.DELIVERY.objects.get((env.DB.rows("SELECT id FROM deliveries WHERE run_at <= ?", Date.now())[0] as { id: string }).id).alarm();
  await disconnectAccount(env, account);
  const errors = deliveries().map((d) => d.error).sort();
  expect(errors[0]).toBe("Account disconnected");
  expect(errors[1]).toMatch(/^Account disconnected\. It may have been published/);
});

it("a post left behind by a disconnect that failed half way shows as failed, not as scheduled forever", async () => {
  const account = await connect("x", { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 90 * DAY });
  const p = await createPost(env, { text: "monday", mediaIds: [], accountIds: [account], scheduledAt: Date.now() + DAY });
  let gone = false;
  env.DB.beforeExec = (sql: string) => {
    if (/^DELETE FROM accounts/.test(sql)) gone = true;
    else if (gone && !/^(COMMIT|BEGIN)/.test(sql)) {
      env.DB.beforeExec = null;
      throw new Error("D1_ERROR: Network connection lost");
    }
  };
  await disconnectAccount(env, account).catch(() => {});
  const status = () => (env.DB.rows("SELECT status FROM posts WHERE id = ?", p.id)[0] as { status: string }).status;
  expect(status()).toBe("scheduled");
  vi.setSystemTime(Date.now() + 3_600_000);
  await worker.scheduled({}, env);
  expect(status()).toBe("failed");
});

it("X: a login survives failed token saves on two days", async () => {
  const account = await connect("x", { accessToken: "a", refreshToken: "r0", expiresAt: Date.now() });
  let valid = "r0";
  let n = 0;
  const live: string[] = [];
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    if (!u.includes("oauth2")) return xApi(live)(u, init);
    if (new URLSearchParams(init.body as string).get("refresh_token") !== valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
    valid = `r${++n}`;
    return Response.json({ access_token: `a${n}`, refresh_token: valid, expires_in: 7200 });
  });
  let saves = 0;
  env.DB.beforeExec = (sql: string) => {
    if (/^UPDATE accounts SET tokens_enc/.test(sql) && [1, 3].includes(++saves)) throw new Error("D1_ERROR: outage");
  };
  for (let day = 0; day < 3; day++) await createPost(env, { text: `day ${day}`, mediaIds: [], accountIds: [account], scheduledAt: Date.now() + day * DAY + 1 });
  await drain(8);
  expect(live).toEqual(["day 0", "day 1", "day 2"]);
});
