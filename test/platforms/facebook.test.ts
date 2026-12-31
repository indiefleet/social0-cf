import { afterEach, describe, expect, it, vi } from "vitest";
import { facebook, facebookPostId } from "../../src/platforms/facebook";
import { GRAPH_VERSION } from "../../src/platforms/meta-common";
import type { MediaRef } from "../../src/platforms/types";

const media = (mime: string, n = 1): MediaRef => ({ id: `m${n}`, mime, size: 1, filename: "f", url: `https://x/${n}`, open: async () => new ReadableStream() });
const ctx = { account: { platformUserId: "P1", tokens: { accessToken: "ptok" } } } as any;
afterEach(() => vi.unstubAllGlobals());

describe("facebookPostId", () => {
  it("prefers post_id and prefixes the page id", () => {
    expect(facebookPostId("P", { post_id: "P_5" })).toBe("P_5");
    expect(facebookPostId("P", { id: "5" })).toBe("P_5");
    expect(facebookPostId("P", {})).toBeNull();
  });
});

describe("facebook publish", () => {
  it("posts text to /feed", async () => {
    const f = vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("permalink_url") ? { permalink_url: "https://www.facebook.com/P1/posts/1" } : { id: "P1_1" })));
    vi.stubGlobal("fetch", f);
    const r = await facebook.publish(ctx, { text: "hello", media: [], options: {}, state: {} });
    expect(r).toEqual({ kind: "done", platformPostId: "P1_1", url: "https://www.facebook.com/P1/posts/1" });
    expect((f.mock.calls[0] as any)[0]).toBe("https://graph.facebook.com/v26.0/P1/feed");
  });
  it("attaches the link from the platform's options (the runner passes options.facebook as options)", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "P1_1" })));
    vi.stubGlobal("fetch", f);
    await facebook.publish(ctx, { text: "read this", media: [], options: { link: "https://example.com/a" }, state: {} });
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({ link: "https://example.com/a" });
    f.mockClear();
    await facebook.publish(ctx, { text: "no link", media: [], options: { link: "javascript:alert(1)" }, state: {} });
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).link).toBeUndefined();
  });
  it("multi photo: unpublished photos then attached_media", async () => {
    let n = 0;
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/photos")) return new Response(JSON.stringify({ id: `ph${++n}` }));
      if (url.endsWith("/feed")) return new Response(JSON.stringify({ id: "P1_9" }));
      return new Response("{}");
    });
    vi.stubGlobal("fetch", f);
    const r = await facebook.publish(ctx, { text: "pics", media: [media("image/png", 1), media("image/png", 2)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "done", platformPostId: "P1_9" });
    const feedBody = JSON.parse((f.mock.calls.find((c) => (c[0] as string).endsWith("/feed"))![1] as RequestInit).body as string);
    expect(feedBody.attached_media).toEqual([{ media_fbid: "ph1" }, { media_fbid: "ph2" }]);
  });
  it("aborts when a photo is rejected", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad", code: 100 } }), { status: 400 })));
    const r = await facebook.publish(ctx, { text: "x", media: [media("image/png", 1), media("image/png", 2)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error" });
  });
  it("sends videos via file_url on graph-video", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "99" })));
    vi.stubGlobal("fetch", f);
    const r = await facebook.publish(ctx, { text: "v", media: [media("video/mp4")], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "wait", state: { phase: "status", id: "99" } });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("graph-video.facebook.com");
    expect(String(init.body)).toContain("file_url=");
  });
  it("follows a video until Facebook has processed it: an unusable one is not published", async () => {
    const state = { phase: "status", id: "99", post: "P1_99", url: "https://www.facebook.com/P1/videos/99/" };
    const step = async (body: object, status = 200, n = 0) => {
      const f = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status }));
      vi.stubGlobal("fetch", f);
      const r = await facebook.publish(ctx, { text: "v", media: [media("video/mp4")], options: {}, state: { ...state, n } });
      expect(f).toHaveBeenCalledTimes(1);
      expect(f.mock.calls[0][0]).toContain("/99?fields=status");
      return r;
    };
    expect(await step({ status: { video_status: "processing" } })).toMatchObject({ kind: "wait", state: { ...state, n: 1 } });
    expect(await step({ status: { video_status: "ready" } })).toEqual({ kind: "done", platformPostId: "P1_99", url: state.url });
    expect(await step({ status: { video_status: "error" } })).toMatchObject({ kind: "error", retryable: false });
    // Whatever can't be read is never "failed": a retry could post it twice.
    expect(await step({ error: { message: "x", code: 2 } }, 500)).toMatchObject({ kind: "wait" });
    expect(await step({ error: { message: "x", code: 100 } }, 400)).toMatchObject({ kind: "done", warning: expect.any(String) });
    expect(await step({ status: { video_status: "processing" } }, 200, 89)).toMatchObject({ kind: "done", warning: expect.any(String) });
  });
  it("does not auto-retry a post whose create request failed on Facebook's side", async () => {
    for (const media_ of [[], [media("image/png")], [media("video/mp4")]]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "An unknown error occurred", code: 1 } }), { status: 500 })));
      const r = await facebook.publish(ctx, { text: "x", media: media_, options: {}, state: {} });
      expect(r).toMatchObject({ kind: "error", retryable: false });
      expect((r as any).message).toContain("may have been published");
    }
  });
  it("still retries a refused unpublished photo upload, which can't create a post", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "down", code: 2 } }), { status: 503 })));
    const r = await facebook.publish(ctx, { text: "x", media: [media("image/png", 1), media("image/png", 2)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: true });
  });
  it("a connection lost while creating the post says it may be live", async () => {
    for (const media_ of [[], [media("image/png")], [media("video/mp4")]]) {
      vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Network connection lost."))));
      const r = await facebook.publish(ctx, { text: "x", media: media_, options: {}, state: {} });
      expect(r).toMatchObject({ kind: "error", retryable: false });
      expect((r as any).message).toContain("may have been published");
    }
  });
  it("a connection lost while uploading an unpublished photo is retried", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Network connection lost."))));
    const r = await facebook.publish(ctx, { text: "x", media: [media("image/png", 1), media("image/png", 2)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: true });
  });
  it("Facebook's \"unknown error\" for the create request is never retried, whatever its HTTP status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "Please retry", code: 2, is_transient: true } }), { status: 400 })));
    const r = await facebook.publish(ctx, { text: "x", media: [], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as any).message).toContain("may have been published");
  });
  it("a rate limit on the create request is still retried: nothing was posted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "limit", code: 32 } }), { status: 400 })));
    expect(await facebook.publish(ctx, { text: "x", media: [], options: {}, state: {} })).toMatchObject({ kind: "error", retryable: true });
  });
  it("maps permission errors to reconnect", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "must be granted pages_manage_posts", code: 200 } }), { status: 403 })));
    expect(await facebook.publish(ctx, { text: "x", media: [], options: {}, state: {} })).toMatchObject({ kind: "error", reconnect: true });
  });
});

describe("facebook connect", () => {
  it("returns one account per page", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/me/accounts")) return new Response(JSON.stringify({ data: [{ id: "1", name: "A", access_token: "t1" }, { id: "2", name: "B", access_token: "t2", picture: { data: { url: "u" } } }] }));
      return new Response(JSON.stringify({ access_token: "user" }));
    }));
    const accts = await (facebook.connect as any).exchange({ app: { appId: "a", appSecret: "s" }, redirectUri: "r", code: "c", codeVerifier: "v", params: new URLSearchParams() });
    expect(accts.map((a: any) => [a.platformUserId, a.tokens.accessToken])).toEqual([["1", "t1"], ["2", "t2"]]);
    expect(accts[1].avatarUrl).toBe("u");
  });
  it("pins a Graph API version Meta still serves (v21.0 is removed on 2027-01-21)", () => {
    expect(GRAPH_VERSION).toMatch(/^v\d+\.0$/);
    expect(Number(GRAPH_VERSION.slice(1, -2))).toBeGreaterThanOrEqual(26);
  });
  it("uses versioned dialog URL and the matching scopes", () => {
    const url = (facebook.connect as any).authorizeUrl({ app: { appId: "A" }, redirectUri: "https://r", state: "s", codeChallenge: "c" });
    expect(url).toContain("facebook.com/v26.0/dialog/oauth");
    expect(decodeURIComponent(url)).toContain("pages_show_list,pages_manage_posts,pages_read_engagement");
  });
});
