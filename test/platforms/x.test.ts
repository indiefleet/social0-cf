import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { x, planAppendBatch, segmentCount, mapXError, parseXError, CHUNK_BYTES, APPENDS_PER_STEP, IMAGES_PER_STEP } from "../../src/platforms/x";
import type { MediaRef, PlatformCtx } from "../../src/platforms/types";

const ctx = (): PlatformCtx => ({
  env: {} as never,
  app: { clientId: "id", clientSecret: "sec" },
  account: { id: "a", platform: "x", platformUserId: "1", username: "bob", displayName: null, avatarUrl: null, meta: {}, tokens: { accessToken: "tok" } },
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

describe("chunk planning", () => {
  it("covers the file exactly with a short last chunk", () => {
    const total = CHUNK_BYTES * 2 + 10;
    expect(segmentCount(total)).toBe(3);
    const b = planAppendBatch(total, 0);
    expect(b.map((p) => p.length)).toEqual([CHUNK_BYTES, CHUNK_BYTES, 10]);
    expect(b[2].offset).toBe(CHUNK_BYTES * 2);
  });
  it("splits big files across steps", () => {
    const total = CHUNK_BYTES * 70;
    expect(planAppendBatch(total, 0)).toHaveLength(APPENDS_PER_STEP);
    expect(planAppendBatch(total, 60).map((p) => p.segment)).toEqual(Array.from({ length: 10 }, (_, i) => 60 + i));
    expect(planAppendBatch(total, 70)).toEqual([]);
  });
});

describe("error mapping", () => {
  it("401 is reconnect", () => expect(mapXError(401, {}, "x")).toMatchObject({ reconnect: true, retryable: false }));
  it("429 is retryable", () => expect(mapXError(429, {}, "x")).toMatchObject({ retryable: true, reconnect: false }));
  it("402 and credit errors give the credits message", () => {
    expect(mapXError(402, { title: "CreditsDepleted" }, "x").message).toMatch(/X API credits/);
    expect(mapXError(403, { detail: "no credits left" }, "x").message).toMatch(/X API credits/);
  });
  it("parses problem+json", () => expect(parseXError({ title: "Forbidden", detail: "dup" }, 403)).toBe("Forbidden - dup"));
});

describe("publish", () => {
  it("posts text", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ data: { id: "99" } }, { status: 201 }));
    expect(await x.publish(ctx(), { text: "hi", media: [], options: {}, state: {} })).toEqual({ kind: "done", platformPostId: "99", url: "https://x.com/bob/status/99" });
  });

  it("maps a 401 to reconnect", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ title: "Unauthorized" }, { status: 401 }));
    expect(await x.publish(ctx(), { text: "hi", media: [], options: {}, state: {} })).toMatchObject({ kind: "error", reconnect: true });
  });

  it("uploads an image then posts with media_ids", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/media/upload")) return Response.json({ data: { id: "m1" } });
      bodies.push(init?.body as string);
      return Response.json({ data: { id: "7" } });
    });
    await x.publish(ctx(), { text: "pic", media: [media("image/png", 10)], options: {}, state: {} });
    expect(JSON.parse(bodies[0]).media).toEqual({ media_ids: ["m1"] });
  });

  it("video: init + first append batch, then wait for the next batch", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return Response.json({ data: { id: "v1" } });
    });
    const r = await x.publish(ctx(), { text: "vid", media: [media("video/mp4", CHUNK_BYTES * 40)], options: {}, state: {} });
    expect(urls.length).toBe(1 + APPENDS_PER_STEP);
    expect(r).toMatchObject({ kind: "wait", state: { up: { mediaId: "v1", seg: APPENDS_PER_STEP, phase: "append" } } });
  });

  it("video: last batch finalizes and waits on processing", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/finalize") ? Response.json({ data: { id: "v1", processing_info: { state: "pending", check_after_secs: 2 } } }) : Response.json({}),
    );
    const r = await x.publish(ctx(), { text: "vid", media: [media("video/mp4", CHUNK_BYTES * 2)], options: {}, state: { up: { mediaId: "v1", seg: 0, phase: "append", polls: 0 } } });
    expect(r).toMatchObject({ kind: "wait", afterMs: 2000, state: { up: { phase: "status", polls: 1 } } });
  });

  it("video: succeeded status posts the tweet", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("command=STATUS") ? Response.json({ data: { processing_info: { state: "succeeded" } } }) : Response.json({ data: { id: "55" } }),
    );
    const r = await x.publish(ctx(), { text: "vid", media: [media("video/mp4", 100)], options: {}, state: { up: { mediaId: "v1", seg: 1, phase: "status", polls: 1 } } });
    expect(r).toMatchObject({ kind: "done", platformPostId: "55" });
  });

  it("rejects mixed media", async () => {
    const r = await x.publish(ctx(), { text: "", media: [media("video/mp4", 1), media("image/png", 1)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });
});

describe("oauth", () => {
  it("builds the authorize url with pkce and all scopes", () => {
    if (x.connect.kind !== "oauth") throw new Error();
    const u = new URL(x.connect.authorizeUrl({ app: { clientId: "id", clientSecret: "s" }, redirectUri: "https://h/cb", state: "st", codeChallenge: "cc" }));
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    // `media` replaces the deprecated `media.write` alias.
    expect(u.searchParams.get("scope")).toBe("tweet.read tweet.write users.read offline.access media");
  });
  it("refresh keeps the rotated refresh token and sends basic auth", async () => {
    let auth = "";
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      auth = (init.headers as Record<string, string>).authorization;
      return Response.json({ access_token: "new", refresh_token: "r2", expires_in: 7200 });
    });
    const t = await x.refresh!({ app: { clientId: "id", clientSecret: "sec" }, tokens: { accessToken: "old", refreshToken: "r1" }, account: ctx().account });
    expect(auth).toBe(`Basic ${btoa("id:sec")}`);
    expect(t).toMatchObject({ accessToken: "new", refreshToken: "r2" });
  });
});

describe("docs conformance", () => {
  it("simple image upload sends only media and media_category (schema has additionalProperties: false)", async () => {
    let fields: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/media/upload")) {
        fields = [...(init!.body as FormData).keys()].sort();
        return Response.json({ data: { id: "m1" } });
      }
      return Response.json({ data: { id: "7" } }, { status: 201 });
    });
    await x.publish(ctx(), { text: "pic", media: [media("image/png", 10)], options: {}, state: {} });
    expect(fields).toEqual(["media", "media_category"]);
  });

  it("GIFs go through the chunked upload with tweet_gif (async processing, 15 MB)", async () => {
    let init: any;
    vi.stubGlobal("fetch", async (url: string, req?: RequestInit) => {
      if (url.endsWith("/initialize")) {
        init = JSON.parse(req!.body as string);
        return Response.json({ data: { id: "g1" } });
      }
      if (url.endsWith("/append")) return Response.json({ data: { expires_at: 1 } });
      if (url.endsWith("/finalize")) return Response.json({ data: { id: "g1", processing_info: { state: "pending", check_after_secs: 1 } } });
      throw new Error(url);
    });
    const r = await x.publish(ctx(), { text: "gif", media: [media("image/gif", 10 * 1024 * 1024)], options: {}, state: {} });
    expect(init).toEqual({ media_type: "image/gif", total_bytes: 10 * 1024 * 1024, media_category: "tweet_gif" });
    expect(r).toMatchObject({ kind: "wait", state: { up: { mediaId: "g1", phase: "status" } } });
  });

  it("rejects GIFs over 15 MB before uploading", async () => {
    const r = await x.publish(ctx(), { text: "gif", media: [media("image/gif", 16 * 1024 * 1024)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });

  it("allows up to 20 photos per post", async () => {
    let n = 0;
    let body: any;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/media/upload")) return Response.json({ data: { id: `m${++n}` } });
      body = JSON.parse(init!.body as string);
      return Response.json({ data: { id: "7" } }, { status: 201 });
    });
    const imgs = Array.from({ length: 20 }, () => media("image/jpeg", 10));
    let step = await x.publish(ctx(), { text: "many", media: imgs, options: {}, state: {} });
    while (step.kind === "wait") step = await x.publish(ctx(), { text: "many", media: imgs, options: {}, state: step.state });
    expect(step).toMatchObject({ kind: "done" });
    expect(body.media.media_ids).toHaveLength(20);
    expect(x.limits.maxImages).toBe(20);
    const r = await x.publish(ctx(), { text: "too many", media: [...imgs, media("image/jpeg", 10)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });

  it("omits empty text when media is attached (text is required unless media is provided)", async () => {
    let body: any;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/media/upload")) return Response.json({ data: { id: "m1" } });
      body = JSON.parse(init!.body as string);
      return Response.json({ data: { id: "7" } }, { status: 201 });
    });
    await x.publish(ctx(), { text: "", media: [media("image/png", 10)], options: {}, state: {} });
    expect(body).toEqual({ media: { media_ids: ["m1"] } });
  });
});

describe("no double posts", () => {
  const post = () => x.publish(ctx(), { text: "hi", media: [], options: {}, state: {} });

  it("a 5xx on create post is not retried (X may have created it)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ title: "Service Unavailable" }, { status: 503 }));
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

  it("a 2xx without an id is not retried", async () => {
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 201 }));
    expect(await post()).toMatchObject({ kind: "error", retryable: false });
  });

  it("a 429 on create post is still retryable (X refused it)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ title: "Too Many Requests" }, { status: 429 }));
    expect(await post()).toMatchObject({ kind: "error", retryable: true });
  });

  it("a 5xx during media upload stays retryable (nothing was posted yet)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
    expect(await x.publish(ctx(), { text: "pic", media: [media("image/png", 10)], options: {}, state: {} })).toMatchObject({ kind: "error", retryable: true });
  });
});

describe("subrequest budget", () => {
  it("uploads many images across steps and resumes from the saved ids", async () => {
    let n = 0;
    let body: any;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/media/upload")) return Response.json({ data: { id: `m${++n}` } });
      body = JSON.parse(init!.body as string);
      return Response.json({ data: { id: "7" } }, { status: 201 });
    });
    const imgs = Array.from({ length: 20 }, () => media("image/jpeg", 10));
    const first = await x.publish(ctx(), { text: "many", media: imgs, options: {}, state: {} });
    if (first.kind !== "wait") throw new Error(`expected wait, got ${first.kind}`);
    const ids = first.state.ids as string[];
    expect(ids).toHaveLength(IMAGES_PER_STEP);
    const second = await x.publish(ctx(), { text: "many", media: imgs, options: {}, state: { ids } });
    expect(second).toMatchObject({ kind: "done" });
    expect(body.media.media_ids).toEqual(Array.from({ length: 20 }, (_, i) => `m${i + 1}`));
  });
});
