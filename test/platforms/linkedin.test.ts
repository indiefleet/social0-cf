import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { linkedin, escapeCommentary, mapLinkedInError, planParts, PARTS_PER_STEP, IMAGES_PER_STEP } from "../../src/platforms/linkedin";
import type { MediaRef, PlatformCtx } from "../../src/platforms/types";

const ctx = (): PlatformCtx => ({
  env: {} as never,
  app: {},
  account: { id: "a", platform: "linkedin", platformUserId: "abc", username: null, displayName: null, avatarUrl: null, meta: {}, tokens: { accessToken: "tok" } },
  saveTokens: async () => {},
});
const media = (mime: string, size: number): MediaRef => ({
  id: "m", mime, size, filename: "f", url: "u", open: async () => new Blob([new Uint8Array(1)]).stream() as ReadableStream<Uint8Array>,
});
// Never reach a real platform API: any call a test did not stub fails loudly.
beforeEach(() =>
  vi.stubGlobal("fetch", async (url: string) => {
    throw new Error(`unexpected network call to ${url}`);
  }),
);
afterEach(() => vi.unstubAllGlobals());

describe("helpers", () => {
  it("sends hashtags as hashtags, which an escaped # is not", () => {
    expect(escapeCommentary("#Launch day (#build_in) #日本語, done #a#b")).toBe(
      "{hashtag|\\#|Launch} day \\({hashtag|\\#|build\\_in}\\) {hashtag|\\#|日本語}, done {hashtag|\\#|a}\\#b",
    );
    expect(escapeCommentary("we're #1, C# and https://ex.com/#top # x")).toBe("we're \\#1, C\\# and https://ex.com/\\#top \\# x");
  });
  it("escapes little-text markup characters", () => {
    expect(escapeCommentary("a (b) c# [d] _e_ *f* ~g @h | {i} <j>")).toBe("a \\(b\\) c\\# \\[d\\] \\_e\\_ \\*f\\* \\~g \\@h \\| \\{i\\} \\<j\\>");
    expect(escapeCommentary("plain text.")).toBe("plain text.");
  });
  it("maps errors", () => {
    expect(mapLinkedInError(401, {}, "x")).toMatchObject({ reconnect: true, retryable: false });
    expect(mapLinkedInError(429, {}, "x").retryable).toBe(true);
    expect(mapLinkedInError(422, { message: "Content is a duplicate" }, "x")).toMatchObject({ retryable: false, reconnect: false });
  });
  it("batches parts", () => {
    const parts = Array.from({ length: 70 }, (_, i) => ({ u: `u${i}`, f: i, l: i }));
    expect(planParts(parts, 0)).toHaveLength(PARTS_PER_STEP);
    expect(planParts(parts, 60)).toHaveLength(10);
  });
});

describe("publish", () => {
  it("posts text and reads the urn from x-restli-id", async () => {
    let body: any;
    let headers: any;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      headers = init.headers;
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } });
    });
    const r = await linkedin.publish(ctx(), { text: "hello #x", media: [], options: {}, state: {} });
    expect(r).toEqual({ kind: "done", platformPostId: "urn:li:share:1", url: "https://www.linkedin.com/feed/update/urn:li:share:1" });
    expect(body.author).toBe("urn:li:person:abc");
    expect(body.commentary).toBe("hello {hashtag|\\#|x}");
    expect(headers["linkedin-version"]).toBeTruthy();
  });

  it("401 means reconnect", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ message: "Unauthorized" }, { status: 401 }));
    expect(await linkedin.publish(ctx(), { text: "x", media: [], options: {}, state: {} })).toMatchObject({ kind: "error", reconnect: true });
  });

  it("uses multiImage for 2+ images", async () => {
    let n = 0;
    let post: any;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/rest/images")) return Response.json({ value: { uploadUrl: "https://up/x", image: `urn:li:image:${++n}` } });
      if (url === "https://up/x") return new Response(null, { status: 201 });
      post = JSON.parse(init.body as string);
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:2" } });
    });
    await linkedin.publish(ctx(), { text: "p", media: [media("image/png", 5), media("image/png", 5)], options: {}, state: {} });
    expect(post.content.multiImage.images).toEqual([{ id: "urn:li:image:1" }, { id: "urn:li:image:2" }]);
  });

  it("video: init then part uploads, finalize, then wait for processing", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("initializeUpload"))
        return Response.json({ value: { video: "urn:li:video:v", uploadToken: "", uploadInstructions: [{ uploadUrl: "https://up/1", firstByte: 0, lastByte: 9 }, { uploadUrl: "https://up/2", firstByte: 10, lastByte: 14 }] } });
      if (url.startsWith("https://up/")) return new Response(null, { status: 200, headers: { etag: `"e${url.slice(-1)}"` } });
      if (url.includes("finalizeUpload")) return new Response(null, { status: 200 });
      return Response.json({ status: "PROCESSING" });
    });
    const r = await linkedin.publish(ctx(), { text: "v", media: [media("video/mp4", 15)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "wait", afterMs: 5000, state: { video: { phase: "poll", etags: ['"e1"', '"e2"'] } } });
  });

  it("video: AVAILABLE posts with the video urn", async () => {
    let post: any;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/rest/videos/")) return Response.json({ status: "AVAILABLE" });
      post = JSON.parse(init.body as string);
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:3" } });
    });
    const video = { urn: "urn:li:video:v", token: "", parts: [], etags: [], phase: "poll", polls: 1 };
    const r = await linkedin.publish(ctx(), { text: "v", media: [media("video/mp4", 15)], options: {}, state: { video } });
    expect(r).toMatchObject({ kind: "done" });
    expect(post.content).toEqual({ media: { id: "urn:li:video:v" } });
  });
});

describe("refresh", () => {
  it("a 429 from the token endpoint is retryable, not a reconnect", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "too_many_requests" }, { status: 429 }));
    await expect(linkedin.refresh!({ app: { clientId: "i", clientSecret: "s" }, tokens: { accessToken: "a", refreshToken: "r" }, account: ctx().account })).rejects.toMatchObject({
      retryable: true,
      reconnect: false,
    });
  });
  it("a 400 invalid refresh token means reconnect", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_request" }, { status: 400 }));
    await expect(linkedin.refresh!({ app: { clientId: "i", clientSecret: "s" }, tokens: { accessToken: "a", refreshToken: "r" }, account: ctx().account })).rejects.toMatchObject({
      retryable: false,
      reconnect: true,
    });
  });

  it("asks to reconnect when there is no refresh token", async () => {
    await expect(linkedin.refresh!({ app: {}, tokens: { accessToken: "a" }, account: ctx().account })).rejects.toMatchObject({ reconnect: true });
  });
});

describe("docs conformance", () => {
  it("image PUT to the uploadUrl carries the OAuth token", async () => {
    let putHeaders: Record<string, string> = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/rest/images")) return Response.json({ value: { uploadUrl: "https://up/x", image: "urn:li:image:1" } });
      if (url === "https://up/x") {
        putHeaders = init.headers as Record<string, string>;
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:2" } });
    });
    await linkedin.publish(ctx(), { text: "p", media: [media("image/png", 5)], options: {}, state: {} });
    expect(putHeaders.authorization).toBe("Bearer tok");
  });

  it("video part PUTs do not carry the OAuth token", async () => {
    const auths: Array<string | undefined> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("initializeUpload"))
        return Response.json({ value: { video: "urn:li:video:v", uploadToken: "", uploadInstructions: [{ uploadUrl: "https://up/1", firstByte: 0, lastByte: 9 }] } });
      if (url.startsWith("https://up/")) {
        auths.push((init.headers as Record<string, string>).authorization);
        return new Response(null, { status: 200, headers: { etag: "e1" } });
      }
      if (url.includes("finalizeUpload")) return new Response(null, { status: 200 });
      return Response.json({ status: "PROCESSING" });
    });
    await linkedin.publish(ctx(), { text: "v", media: [media("video/mp4", 10)], options: {}, state: {} });
    expect(auths).toEqual([undefined]);
  });

  it("allows up to 20 images (MultiImage: 2 to 20)", () => {
    expect(linkedin.limits.maxImages).toBe(20);
  });

  it("rejects image formats LinkedIn does not take (JPG, GIF, PNG only)", async () => {
    const r = await linkedin.publish(ctx(), { text: "p", media: [media("image/webp", 5)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as { message: string }).message).toMatch(/WebP|JPG/i);
  });

  it("rejects non-MP4 video before uploading", async () => {
    const r = await linkedin.publish(ctx(), { text: "v", media: [media("video/quicktime", 5)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as { message: string }).message).toMatch(/MP4/);
  });

  it("409 CONFLICT is retryable (documented: a write conflict occurred, retry)", () => {
    expect(mapLinkedInError(409, {}, "x")).toMatchObject({ retryable: true, reconnect: false });
  });
});

describe("no double posts", () => {
  const post = () => linkedin.publish(ctx(), { text: "hi", media: [], options: {}, state: {} });

  it("a 5xx on create post is not retried (LinkedIn may have created it)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ message: "Internal Server Error" }, { status: 500 }));
    const r = await post();
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as { message: string }).message).toMatch(/check/i);
  });

  it("a network error on create post is not retried", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    expect(await post()).toMatchObject({ kind: "error", retryable: false });
  });

  it("429 on create post is still retryable", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ message: "Too many requests" }, { status: 429 }));
    expect(await post()).toMatchObject({ kind: "error", retryable: true });
  });

  it("a 5xx during image upload stays retryable (nothing was posted yet)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
    expect(await linkedin.publish(ctx(), { text: "p", media: [media("image/png", 5)], options: {}, state: {} })).toMatchObject({ kind: "error", retryable: true });
  });
});

describe("subrequest budget", () => {
  it("uploads many images across steps and resumes from the saved urns", async () => {
    let n = 0;
    let post: any;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/rest/images")) return Response.json({ value: { uploadUrl: "https://up/x", image: `urn:li:image:${++n}` } });
      if (url === "https://up/x") return new Response(null, { status: 201 });
      post = JSON.parse(init.body as string);
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:9" } });
    });
    const imgs = Array.from({ length: 20 }, () => media("image/jpeg", 5));
    const first = await linkedin.publish(ctx(), { text: "p", media: imgs, options: {}, state: {} });
    if (first.kind !== "wait") throw new Error(`expected wait, got ${first.kind}`);
    const saved = first.state.images as string[];
    expect(saved).toHaveLength(IMAGES_PER_STEP);
    expect(n).toBe(IMAGES_PER_STEP);
    const second = await linkedin.publish(ctx(), { text: "p", media: imgs, options: {}, state: { images: saved } });
    expect(second).toMatchObject({ kind: "done" });
    expect(post.content.multiImage.images.map((i: { id: string }) => i.id)).toEqual(Array.from({ length: 20 }, (_, i) => `urn:li:image:${i + 1}`));
  });
});
