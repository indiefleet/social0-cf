import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/scheduler/delivery", () => ({
  scheduleDelivery: vi.fn(async () => {}),
  cancelDelivery: vi.fn(async () => {}),
  deliveryStub: () => ({ ensureArmed: async () => false }),
  SENT_NOTE: " (sent)",
}));

import { api, headerFilename } from "../src/routes/api";
import { sessionCookie } from "../src/lib/auth";
import { upsertAccounts } from "../src/lib/store";
import type { Env } from "../src/env";
import type { PostDTO } from "../src/shared/api";
import { FakeFixedLengthStream, testEnv } from "./helpers/env";

vi.stubGlobal("FixedLengthStream", FakeFixedLengthStream);

const app = new Hono<{ Bindings: Env }>().route("/api", api);
let env: Env;
let cookie: string;

async function call<T = unknown>(method: string, path: string, body?: unknown) {
  const res = await app.request(
    `https://s0.test/api${path}`,
    { method, headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) },
    env,
  );
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T & { error?: string } };
}

beforeEach(async () => {
  ({ env } = testEnv());
  cookie = (await sessionCookie(env)).split(";")[0];
});

const bluesky = async () =>
  (await upsertAccounts(env, "bluesky", [{ platformUserId: "did:1", username: "me", displayName: "Me", avatarUrl: null, tokens: { accessToken: "t" } }]))[0].id;

describe("dashboard posts", () => {
  it("PATCH changes only what it names", async () => {
    const acct = await bluesky();
    const at = Date.now() + 86_400_000;
    const post = (await call<PostDTO>("POST", "/posts", { text: "hello", mediaIds: [], accountIds: [acct], scheduledAt: at })).body;
    expect(post.status).toBe("scheduled");
    const edited = await call<PostDTO>("PATCH", `/posts/${post.id}`, { text: "edited" });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ text: "edited", status: "scheduled", scheduledAt: at });
    expect(edited.body.deliveries.map((d) => d.accountId)).toEqual([acct]);
  });

  it("never cuts what was sent", async () => {
    const acct = (await upsertAccounts(env, "facebook", Array.from({ length: 60 }, (_, i) => ({ platformUserId: `p${i}`, username: null, displayName: "Page", avatarUrl: null, tokens: { accessToken: "t" } })))).map((a) => a.id);
    const post = (await call<PostDTO>("POST", "/posts", { text: "a".repeat(20_000), accountIds: acct, scheduledAt: Date.now() + 86_400_000 })).body;
    expect(post.text).toHaveLength(20_000);
    expect(post.deliveries).toHaveLength(60);
  });

  it("lists more than 200 posts when asked", async () => {
    const acct = await bluesky();
    for (let i = 0; i < 205; i++) await call("POST", "/posts", { text: `p${i}`, accountIds: [acct], scheduledAt: Date.now() + 86_400_000 + i });
    expect((await call<PostDTO[]>("GET", "/posts?status=scheduled")).body).toHaveLength(200);
    expect((await call<PostDTO[]>("GET", "/posts?status=scheduled&limit=400")).body).toHaveLength(205);
  });

  it("rejects malformed bodies with 400, not 500", async () => {
    const acct = await bluesky();
    const post = (await call<PostDTO>("POST", "/posts", { text: "x", mediaIds: [], accountIds: [acct], draft: true })).body;
    expect((await call("PATCH", `/posts/${post.id}`, { scheduledAt: "soon" })).status).toBe(400);
    expect((await call("POST", "/posts", { text: "x", accountIds: [acct], scheduledAt: "nope" })).status).toBe(400);
    expect((await call("POST", "/posts", "{bad json")).status).toBe(400);
    expect((await call("PATCH", `/posts/${crypto.randomUUID()}`, { text: "x" })).status).toBe(404);
  });

  it("will not re-arm a post that is already publishing", async () => {
    const acct = await bluesky();
    const post = (await call<PostDTO>("POST", "/posts", { text: "now", mediaIds: [], accountIds: [acct], scheduledAt: null })).body;
    expect(post.status).toBe("publishing");
    expect((await call("POST", `/posts/${post.id}/publish`)).status).toBe(409);
  });
});

describe("dashboard disconnect", () => {
  it("fails the deliveries of a post that only targeted the account", async () => {
    const acct = await bluesky();
    const post = (await call<PostDTO>("POST", "/posts", { text: "later", mediaIds: [], accountIds: [acct], scheduledAt: Date.now() + 3_600_000 })).body;
    expect((await call("DELETE", `/accounts/${acct}`)).status).toBe(204);
    const after = (await call<PostDTO>("GET", `/posts/${post.id}`)).body;
    expect(after.status).toBe("failed");
    expect(after.deliveries[0]).toMatchObject({ status: "failed", error: "Account disconnected" });
  });

  it("drops the account from drafts", async () => {
    const acct = await bluesky();
    const draft = (await call<PostDTO>("POST", "/posts", { text: "d", mediaIds: [], accountIds: [acct], draft: true })).body;
    await call("DELETE", `/accounts/${acct}`);
    const after = (await call<PostDTO>("GET", `/posts/${draft.id}`)).body;
    expect(after).toMatchObject({ status: "draft", deliveries: [] });
  });
});

describe("dashboard uploads", () => {
  it("keeps non-ASCII filenames the SPA percent-encodes", async () => {
    const res = await app.request(
      "https://s0.test/api/media",
      { method: "POST", headers: { cookie, "content-type": "image/png", "content-length": "3", "x-filename": encodeURIComponent("日本 photo.png") }, body: new Uint8Array([1, 2, 3]) },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ filename: "日本 photo.png", mime: "image/png", size: 3 });
  });
  it("accepts raw or malformed names from other clients", () => {
    expect(headerFilename("plain.jpg")).toBe("plain.jpg");
    expect(headerFilename("100%.png")).toBe("100%.png");
    expect(headerFilename("a%0Ab.png")).toBe("ab.png");
    expect(headerFilename(undefined)).toBe("upload");
    expect(headerFilename("x".repeat(300))).toHaveLength(200);
  });
});
