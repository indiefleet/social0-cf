import { afterEach, describe, expect, it, vi } from "vitest";
import { threads, threadsPlan } from "../../src/platforms/threads";
import { containerStep, mapMetaError, MAX_PUBLISH_ATTEMPTS, PUBLISH_RECHECK_MS, truncate, type ContainerApi } from "../../src/platforms/meta-common";
import type { MediaRef } from "../../src/platforms/types";

const media = (mime: string, n = 1): MediaRef => ({ id: `m${n}`, mime, size: 1, filename: "f", url: `https://x/${n}`, open: async () => new ReadableStream() });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("truncate", () => {
  it("keeps short text and ellipsizes long text to the cap", () => {
    expect(truncate("  hi ", 500)).toBe("hi");
    const t = truncate("a".repeat(600), 500);
    expect(t.length).toBe(500);
    expect(t.endsWith("...")).toBe(true);
  });
});

describe("mapMetaError", () => {
  it("prefers the user-facing message", () => {
    expect(mapMetaError(400, { error: { message: "raw", error_user_msg: "Nice msg", code: 100 } }).message).toBe("Nice msg");
  });
  it("flags dead tokens as reconnect, not retryable", () => {
    const f = mapMetaError(400, { error: { message: "Invalid OAuth access token", code: 190 } });
    expect(f).toMatchObject({ reconnect: true, retryable: false });
  });
  it("flags rate limits and 5xx as retryable", () => {
    expect(mapMetaError(400, { error: { code: 4, message: "limit" } }).retryable).toBe(true);
    expect(mapMetaError(503, {}).retryable).toBe(true);
    expect(mapMetaError(400, { error: { code: 100, message: "bad" } }).retryable).toBe(false);
  });
  it("maps missing permissions to a reconnect hint", () => {
    const f = mapMetaError(403, { error: { message: "(#200) Requires pages_manage_posts permission to be granted", code: 200 } });
    expect(f.reconnect).toBe(true);
  });
});

describe("threadsPlan", () => {
  it("builds text, single media and carousel bodies", () => {
    expect(threadsPlan("hi", []).main([])).toEqual({ media_type: "TEXT", text: "hi" });
    expect(threadsPlan("hi", [media("video/mp4")]).main([])).toMatchObject({ media_type: "VIDEO", video_url: "https://x/1" });
    const c = threadsPlan("hi", [media("image/png", 1), media("video/mp4", 2)]);
    expect(c.children).toHaveLength(2);
    expect(c.children![1]).toMatchObject({ media_type: "VIDEO", is_carousel_item: true });
    expect(c.main(["a", "b"])).toMatchObject({ media_type: "CAROUSEL", children: "a,b" });
  });
  it("truncates text to 500 characters", () => {
    expect((threadsPlan("a".repeat(700), []).main([]) as any).text).toHaveLength(500);
  });
});

const api = (): ContainerApi => ({
  label: "Threads", base: "https://g/v1", userId: "u1", token: "tok", createPath: "threads", publishPath: "threads_publish",
  statusField: "status", bearer: false, permalink: async () => "https://p/1",
});

describe("containerStep state machine", () => {
  it("text: create -> wait -> status FINISHED -> publish", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/u1/threads_publish")) return json({ id: "post1" });
      if (url.includes("/u1/threads")) return json({ id: "c1" });
      return json({ status: "FINISHED" });
    }));
    const plan = threadsPlan("hi", []);
    const s1 = await containerStep(api(), plan, {});
    expect(s1).toMatchObject({ kind: "wait", state: { phase: "main", id: "c1" } });
    const s2 = await containerStep(api(), plan, (s1 as any).state);
    expect(s2).toEqual({ kind: "done", platformPostId: "post1", url: "https://p/1" });
  });

  it("keeps waiting while IN_PROGRESS and counts polls", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ status: "IN_PROGRESS" })));
    const r = await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1", n: 2 });
    expect(r).toMatchObject({ kind: "wait", state: { n: 3 } });
  });

  it("fails on ERROR and times out", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ status: "ERROR", error_message: "bad codec" })));
    expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" })).toMatchObject({ kind: "error", retryable: false });
    vi.stubGlobal("fetch", vi.fn(async () => json({ status: "IN_PROGRESS" })));
    expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1", n: 120 })).toMatchObject({ kind: "error" });
  });

  it("carousel: children first, then waits for all, then main container", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("fields=")) return json({ status: "FINISHED" });
      return json({ id: `id${++n}` });
    }));
    const plan = threadsPlan("c", [media("image/png", 1), media("image/png", 2)]);
    const s1 = await containerStep(api(), plan, {});
    expect(s1).toMatchObject({ kind: "wait", state: { phase: "children", ids: ["id1", "id2"] } });
    const s2 = await containerStep(api(), plan, (s1 as any).state);
    expect(s2).toMatchObject({ kind: "wait", state: { phase: "main", id: "id3" } });
  });

  it("re-checks the same container when the publish request fails in transit, never starts over", async () => {
    const calls: string[] = [];
    let publishResult: () => Response = () => {
      throw new Error("boom");
    };
    let containerStatus = "FINISHED";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("threads_publish")) return publishResult();
      if (url.includes("/u1/threads")) throw new Error("must not create a new container");
      return json({ status: containerStatus });
    }));
    const plan = threadsPlan("x", []);
    const s1 = await containerStep(api(), plan, { phase: "main", id: "c1" });
    expect(s1).toMatchObject({ kind: "wait", afterMs: PUBLISH_RECHECK_MS, state: { phase: "main", id: "c1", pub: 1 } });

    // The lost request did land: Threads reports the container PUBLISHED. Done, no second publish.
    containerStatus = "PUBLISHED";
    calls.length = 0;
    expect(await containerStep(api(), plan, (s1 as any).state)).toMatchObject({ kind: "done", platformPostId: "c1" });
    expect(calls.some((u) => u.includes("threads_publish"))).toBe(false);

    // It did not land: the container is still FINISHED, so publishing that same container again is safe.
    containerStatus = "FINISHED";
    publishResult = () => json({ id: "post1" });
    expect(await containerStep(api(), plan, (s1 as any).state)).toEqual({ kind: "done", platformPostId: "post1", url: "https://p/1" });
  });

  it("treats a 5xx or rate limit from publish as unconfirmed, not as a retry from scratch", async () => {
    for (const [status, body] of [[500, { error: { message: "Service unavailable", code: 2 } }], [400, { error: { message: "limit", code: 4 } }]] as const) {
      vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("threads_publish") ? json(body, status) : json({ status: "FINISHED" }))));
      expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" })).toMatchObject({ kind: "wait", state: { id: "c1", pub: 1 } });
    }
  });

  it("gives up without a retry after repeated unconfirmed publishes", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("threads_publish") ? json({}, 502) : json({ status: "FINISHED" }))));
    const r = await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1", pub: MAX_PUBLISH_ATTEMPTS - 1 });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as any).message).toContain("may have been published");
  });

  it("a token that dies while an unconfirmed post is re-checked still says the post may be live, and asks for a reconnect", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { message: "Invalid OAuth access token", code: 190 } }, 401)));
    const main = { main: () => ({ media_type: "TEXT" }) };
    const r = await containerStep(api(), main, { phase: "main", id: "c1", n: 0, pub: 1 });
    expect(r).toMatchObject({ kind: "error", retryable: false, reconnect: true });
    expect((r as { message: string }).message).toContain("may have been published");
    const before = await containerStep(api(), main, { phase: "main", id: "c1", n: 0 });
    expect(before).toMatchObject({ kind: "error", retryable: false, reconnect: true });
    expect((before as { message: string }).message).not.toContain("may have been published");
  });
  it("a definite refusal from publish is a final error", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("threads_publish") ? json({ error: { message: "Invalid parameter", code: 100 } }, 400) : json({ status: "FINISHED" })));
    expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" })).toMatchObject({ kind: "error", retryable: false, message: "Invalid parameter" });
  });

  it("a failure before publishing stays retryable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    expect(await containerStep(api(), threadsPlan("x", []), {})).toMatchObject({ kind: "error", retryable: true });
  });
});

describe("threads module", () => {
  it("has the expected contract", () => {
    expect(threads.limits).toMatchObject({ maxChars: 500, textOnly: true });
    expect(threads.appFields.map((f) => f.key)).toEqual(["appId", "appSecret"]);
    const url = (threads.connect as any).authorizeUrl({ app: { appId: "A" }, redirectUri: "https://r", state: "s", codeChallenge: "c" });
    expect(url).toContain("threads.net/oauth/authorize");
    expect(url).toContain("threads_content_publish");
  });
  it("Threads and Instagram refresh their 60-day tokens on any post in the last 30 days", async () => {
    const { instagram } = await import("../../src/platforms/instagram");
    for (const p of [threads, instagram]) expect(p.refreshAheadMs).toBe(30 * 24 * 3_600_000);
  });
  it("rejects empty posts", async () => {
    const r = await threads.publish({ account: { platformUserId: "1", tokens: { accessToken: "t" } } } as any, { text: " ", media: [], options: {}, state: {} });
    expect(r.kind).toBe("error");
  });
});

describe("no double posts after an unconfirmed publish", () => {
  const step = (state: Record<string, unknown>) =>
    threads.publish({ app: {}, account: { platformUserId: "u1", tokens: { accessToken: "t" }, username: "me" } } as any, { text: "hi", media: [], options: {}, state });

  it("a network error while re-checking the container never starts over", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network down");
    });
    const r = await step({ phase: "main", id: "c1", n: 0, pub: 1 });
    expect(r).toMatchObject({ kind: "wait", state: { phase: "main", id: "c1", pub: 1 } });
    const end = await step({ phase: "main", id: "c1", n: 120, pub: 1 });
    expect(end).toMatchObject({ kind: "error", retryable: false });
    expect((end as { message: string }).message).toMatch(/may have been published/);
  });
});

describe("Meta tokens", () => {
  it("a 5xx on refresh is retryable; a dead token asks for a reconnect", async () => {
    for (const p of [threads, (await import("../../src/platforms/instagram")).instagram]) {
      const refresh = () => p.refresh!({ app: {}, tokens: { accessToken: "t" }, account: {} as any });
      vi.stubGlobal("fetch", async () => json({}, 503));
      await expect(refresh()).rejects.toMatchObject({ retryable: true, reconnect: false });
      vi.stubGlobal("fetch", async () => json({ error: { code: 190, message: "dead" } }, 400));
      await expect(refresh()).rejects.toMatchObject({ retryable: false, reconnect: true });
    }
  });

  it("connecting fails when only a one-hour token came back, instead of saving an account that dies within the hour", async () => {
    const { instagram } = await import("../../src/platforms/instagram");
    const { facebook } = await import("../../src/platforms/facebook");
    vi.stubGlobal("fetch", async (url: string) => {
      if (/exchange_token/.test(url)) return json({ error: { message: "Please retry", code: 2 } }, 500);
      if (/oauth\/access_token/.test(url)) return json({ access_token: "short", user_id: 1 });
      if (/me\/accounts/.test(url)) return json({ data: [{ id: "1", access_token: "p" }] });
      return json({ id: "1", user_id: "1", username: "me" });
    });
    for (const p of [threads, instagram, facebook]) {
      if (p.connect.kind !== "oauth") throw new Error();
      const a = { app: { appId: "i", appSecret: "s" }, redirectUri: "https://h/cb", code: "c", codeVerifier: "v", params: new URLSearchParams() };
      await expect(p.connect.exchange(a), p.id).rejects.toThrow(/Please retry/);
    }
  });
});
