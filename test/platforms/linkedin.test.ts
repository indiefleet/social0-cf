import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { linkedin, escapeCommentary, mapLinkedInError, planParts, PARTS_PER_STEP } from "../../src/platforms/linkedin";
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
  it("escapes little-text markup characters", () => {
    expect(escapeCommentary("a (b) #c [d] _e_ *f* ~g @h | {i} <j>")).toBe("a \\(b\\) \\#c \\[d\\] \\_e\\_ \\*f\\* \\~g \\@h \\| \\{i\\} \\<j\\>");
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
    expect(body.commentary).toBe("hello \\#x");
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
  it("asks to reconnect when there is no refresh token", async () => {
    await expect(linkedin.refresh!({ app: {}, tokens: { accessToken: "a" }, account: ctx().account })).rejects.toMatchObject({ reconnect: true });
  });
});
