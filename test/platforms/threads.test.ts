import { afterEach, describe, expect, it, vi } from "vitest";
import { threads, threadsPlan } from "../../src/platforms/threads";
import { MAX_POLLS, containerStep, mapMetaError, pollDelay, publishFailFrom, readStatus, truncate, type ContainerApi } from "../../src/platforms/meta-common";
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
  statusField: "status", bearer: false, republishReturnsExisting: true, permalink: async () => "https://p/1", profileUrl: () => "https://prof",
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
    expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1", n: MAX_POLLS })).toMatchObject({ kind: "error" });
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

  it("never hands a lost publish back to the runner (which would rebuild containers and post twice)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("threads_publish")) throw new Error("boom");
      return json({ status: "FINISHED" });
    }));
    const r = await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" });
    // Same container, re-checked on the next step.
    expect(r).toMatchObject({ kind: "wait", state: { phase: "main", id: "c1", tries: 1 } });
  });

  it("does not retry a 5xx publish as a fresh run either", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("threads_publish") ? json({ error: { message: "Service unavailable", code: 2 } }, 503) : json({ status: "FINISHED" })));
    const r = await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" });
    expect(r).toMatchObject({ kind: "wait", state: { id: "c1", tries: 1 } });
    const last = await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1", tries: 2 });
    expect(last).toMatchObject({ kind: "error", retryable: false });
    expect((last as any).message).toContain("may have been posted");
  });

  it("re-publishes a container found PUBLISHED when the platform returns the existing post (Threads)", async () => {
    const f = vi.fn(async (url: string) => (url.includes("threads_publish") ? json({ id: "post1" }) : json({ status: "PUBLISHED" })));
    vi.stubGlobal("fetch", f);
    const r = await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1", tries: 1 });
    expect(r).toEqual({ kind: "done", platformPostId: "post1", url: "https://p/1" });
  });

  it("reports done without publishing again when a PUBLISHED container can't be re-published safely", async () => {
    const f = vi.fn(async (_url: string) => json({ status_code: "PUBLISHED" }));
    vi.stubGlobal("fetch", f);
    const ig = { ...api(), statusField: "status_code" as const, republishReturnsExisting: false };
    const r = await containerStep(ig, threadsPlan("x", []), { phase: "main", id: "c1", tries: 1 });
    expect(r).toEqual({ kind: "done", platformPostId: "container:c1", url: "https://prof" });
    expect(f.mock.calls.some((c) => String(c[0]).includes("publish"))).toBe(false);
  });

  it("keeps explicit permission errors on publish final and non-retryable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("threads_publish") ? json({ error: { message: "x", code: 10 } }, 403) : json({ status: "FINISHED" })));
    expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" })).toMatchObject({ kind: "error", retryable: false, reconnect: true });
  });

  it("stops polling a container on a permanent error instead of waiting out the timeout", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { message: "Unsupported get request", code: 100 } }, 400)));
    expect(await containerStep(api(), threadsPlan("x", []), { phase: "main", id: "c1" })).toMatchObject({ kind: "error", retryable: false });
    expect(readStatus("T", "status", { ok: false, status: 400, data: { error: { code: 4 } } })).toBe("pending");
  });

  it("backs polling off toward Meta's once-a-minute guidance", () => {
    expect(pollDelay(0)).toBe(5000);
    expect(pollDelay(100)).toBe(30_000);
    let total = 0;
    for (let i = 0; i < MAX_POLLS; i++) total += pollDelay(i);
    expect(total).toBeGreaterThan(10 * 60_000);
    expect(total).toBeLessThan(30 * 60_000);
  });

  it("polls only carousel items that are not ready yet", async () => {
    const f = vi.fn(async (url: string) => json({ status: url.includes("/a?") ? "FINISHED" : "IN_PROGRESS" }));
    vi.stubGlobal("fetch", f);
    const plan = threadsPlan("c", [media("image/png", 1), media("image/png", 2)]);
    const s1 = await containerStep(api(), plan, { phase: "children", ids: ["a", "b"], n: 0 });
    expect(s1).toMatchObject({ kind: "wait", state: { ready: ["a"] } });
    f.mockClear();
    await containerStep(api(), plan, (s1 as any).state);
    expect(f.mock.calls.map((c) => String(c[0]).split("?")[0])).toEqual(["https://g/v1/b"]);
  });
});

describe("publishFailFrom", () => {
  it("keeps throttling retryable but not a 5xx that may have posted", () => {
    expect(publishFailFrom(400, { error: { code: 4, message: "limit" } })).toMatchObject({ retryable: true });
    expect(publishFailFrom(500, { error: { code: 2, message: "oops" } })).toMatchObject({ retryable: false });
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
  it("rejects empty posts", async () => {
    const r = await threads.publish({ account: { platformUserId: "1", tokens: { accessToken: "t" } } } as any, { text: " ", media: [], options: {}, state: {} });
    expect(r.kind).toBe("error");
  });
});
