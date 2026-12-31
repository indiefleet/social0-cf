import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { bluesky, buildFacets, findSpans, graphemeLength, jwtExpiry, normalizeService, bskyError, newTid } from "../../src/platforms/bluesky";
import type { AccountRecord, MediaRef, PlatformCtx } from "../../src/platforms/types";

const jwt = (exp: number) => `x.${btoa(JSON.stringify({ exp })).replace(/=/g, "")}.y`;

function ctx(over: Partial<AccountRecord["tokens"]> = {}): PlatformCtx {
  return {
    env: {} as never,
    app: {},
    account: {
      id: "a", platform: "bluesky", platformUserId: "did:plc:me", username: "me.bsky.social", displayName: null, avatarUrl: null, meta: {},
      tokens: { accessToken: jwt(Math.floor(Date.now() / 1000) + 3600), refreshToken: "r", secret: "pw", ...over },
    },
    saveTokens: async () => {},
  };
}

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

describe("rich text", () => {
  it("uses UTF-8 byte offsets after emoji and accents", async () => {
    const text = "héllo 😀 https://example.com/a.";
    const [f] = await buildFacets(text, async () => null);
    const bytes = new TextEncoder().encode(text);
    const slice = new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd));
    expect(slice).toBe("https://example.com/a");
    expect(f.features[0]).toEqual({ $type: "app.bsky.richtext.facet#link", uri: "https://example.com/a" });
  });

  it("finds mentions and tags, skips unresolved mentions, strips trailing punctuation", async () => {
    const text = "hi @alice.test and @ghost.test #Cool, (https://a.io/x_(y))";
    expect(findSpans(text).map((s) => [s.kind, s.value])).toEqual([
      ["mention", "alice.test"],
      ["mention", "ghost.test"],
      ["tag", "Cool"],
      ["link", "https://a.io/x_(y)"],
    ]);
    const facets = await buildFacets(text, async (h) => (h === "alice.test" ? "did:plc:alice" : null));
    expect(facets.map((f) => f.features[0].$type.split("#")[1])).toEqual(["mention", "tag", "link"]);
  });

  it("ends a link at Japanese punctuation", () => {
    const links = (text: string) => findSpans(text).filter((s) => s.kind === "link").map((s) => s.value);
    expect(links("詳しくは https://example.com/news。「https://example.com/b」（https://example.com/a）を見る")).toEqual(["https://example.com/news", "https://example.com/b", "https://example.com/a"]);
    expect(links("https://例え.jp/あ https://x.org/日本_(曖昧)")).toEqual(["https://例え.jp/あ", "https://x.org/日本_(曖昧)"]);
  });
  it("ignores numeric-only hashtags", () => {
    expect(findSpans("#123 #a1")).toHaveLength(1);
  });

  it("counts graphemes, not code units", () => {
    expect(graphemeLength("a😀👨‍👩‍👧")).toBe(3);
  });
});

describe("helpers", () => {
  it("reads jwt expiry", () => expect(jwtExpiry(jwt(100))).toBe(100_000));
  it("normalizes the PDS url", () => {
    expect(normalizeService("")).toBe("https://bsky.social");
    expect(normalizeService("https://pds.example.com/")).toBe("https://pds.example.com");
    expect(() => normalizeService("http://x.com")).toThrow();
  });
  it("maps errors", () => {
    expect(bskyError(400, { error: "ExpiredToken" }, "x").retryable).toBe(true);
    expect(bskyError(429, {}, "x").retryable).toBe(true);
    expect(bskyError(401, { error: "AuthenticationRequired" }, "x").reconnect).toBe(true);
    expect(bskyError(400, { error: "InvalidRequest", message: "bad" }, "x").retryable).toBe(false);
  });
});

describe("publish", () => {
  it("rejects images over 2 MB with a clear message", async () => {
    const r = await bluesky.publish(ctx(), { text: "hi", media: [media("image/jpeg", 2_000_001)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as { message: string }).message).toMatch(/2 MB/);
  });

  it("rejects posts over 300 graphemes", async () => {
    const r = await bluesky.publish(ctx(), { text: "a".repeat(301), media: [], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });

  it("creates a text post with facets", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string });
      return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/abc", cid: "c" });
    });
    const r = await bluesky.publish(ctx(), { text: "see https://a.io", media: [], options: {}, state: {} });
    expect(r).toEqual({ kind: "done", platformPostId: "at://did:plc:me/app.bsky.feed.post/abc", url: "https://bsky.app/profile/me.bsky.social/post/abc" });
    expect(JSON.parse(calls[0].body!).record.facets).toHaveLength(1);
  });

  it("refreshes an expiring session and saves the tokens", async () => {
    const saved: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("refreshSession")
        ? Response.json({ accessJwt: jwt(Math.floor(Date.now() / 1000) + 7200), refreshJwt: "r2" })
        : Response.json({ uri: "at://x/y/z" }),
    );
    const c = ctx({ accessToken: jwt(1) });
    c.saveTokens = async (t) => void saved.push(t);
    await bluesky.publish(c, { text: "hi", media: [], options: {}, state: {} });
    expect(saved).toHaveLength(1);
    expect((saved[0] as { refreshToken: string }).refreshToken).toBe("r2");
  });

  it("returns a wait with the job id after starting a video upload", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("plc.directory")) return Response.json({ service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }] });
      if (url.includes("getServiceAuth")) return Response.json({ token: "svc" });
      if (url.includes("uploadVideo")) return Response.json({ jobId: "job1", state: "JOB_STATE_CREATED" });
      throw new Error(url);
    });
    const r = await bluesky.publish(ctx(), { text: "v", media: [media("video/mp4", 1000)], options: {}, state: {} });
    expect(r).toEqual({ kind: "wait", afterMs: 3000, state: { jobId: "job1", polls: 0 } });
  });
});

const TID_RE = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const pds = () => Response.json({ service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }] });

describe("tid", () => {
  it("matches the atproto TID syntax and encodes the timestamp in the top 53 bits", () => {
    const t = newTid(1_700_000_000_000);
    expect(t).toMatch(TID_RE);
    let v = 0n;
    for (const c of t) v = v * 32n + BigInt("234567abcdefghijklmnopqrstuvwxyz".indexOf(c));
    expect(v >> 10n >= 1_700_000_000_000_000n && v >> 10n < 1_700_000_000_001_000n).toBe(true);
    expect(newTid(1_700_000_000_000) > newTid(1_600_000_000_000)).toBe(true);
  });
});

describe("limits from the current lexicons", () => {
  it("accepts images up to 2 MB (app.bsky.embed.images maxSize 2000000)", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("uploadBlob") ? Response.json({ blob: { $type: "blob", ref: { $link: "b" }, mimeType: "image/jpeg", size: 1_500_000 } }) : Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/abc" }),
    );
    const r = await bluesky.publish(ctx(), { text: "hi", media: [media("image/jpeg", 1_500_000)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "done" });
  });

  it("rejects text over 3000 UTF-8 bytes even when under 300 graphemes", async () => {
    const r = await bluesky.publish(ctx(), { text: "👨‍👩‍👧‍👦".repeat(200), media: [], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });
});

describe("video service", () => {
  it("asks for a long-lived service token (the video service uploads to the PDS after processing)", async () => {
    let q: URLSearchParams | undefined;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("plc.directory")) return pds();
      if (url.includes("getServiceAuth")) {
        q = new URL(url).searchParams;
        return Response.json({ token: "svc" });
      }
      return Response.json({ jobStatus: { jobId: "job1", did: "did:plc:me", state: "JOB_STATE_CREATED" } });
    });
    await bluesky.publish(ctx(), { text: "v", media: [media("video/mp4", 1000)], options: {}, state: {} });
    expect(q?.get("aud")).toBe("did:web:pds.example.com");
    expect(q?.get("lxm")).toBe("com.atproto.repo.uploadBlob");
    expect(Number(q?.get("exp")) - Date.now() / 1000).toBeGreaterThan(25 * 60);
  });

  it("uses the blob from a failed already_exists job status", async () => {
    let record: any;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("getJobStatus"))
        return Response.json({ jobStatus: { jobId: "job1", did: "did:plc:me", state: "JOB_STATE_FAILED", error: "already_exists", blob: { ref: { $link: "v" } } } });
      record = JSON.parse(init!.body as string).record;
      return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/abc" });
    });
    const r = await bluesky.publish(ctx(), { text: "v", media: [media("video/mp4", 1000)], options: {}, state: { jobId: "job1", polls: 1 } });
    expect(r).toMatchObject({ kind: "done" });
    expect(record.embed.video).toEqual({ ref: { $link: "v" } });
  });

  it("accepts videos over 100 MiB (app.bsky.embed.video maxSize 300000000)", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("plc.directory")) return pds();
      if (url.includes("getServiceAuth")) return Response.json({ token: "svc" });
      return Response.json({ jobStatus: { jobId: "job1", did: "did:plc:me", state: "JOB_STATE_CREATED" } });
    });
    const r = await bluesky.publish(ctx(), { text: "v", media: [media("video/mp4", 110 * 1024 * 1024)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "wait" });
  });
});

describe("no double posts", () => {
  const input = (state: Record<string, unknown> = {}) => ({ text: "hello", media: [], options: {}, state });

  it("creates the record under a client-chosen TID rkey", async () => {
    let body: any;
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => {
      body = JSON.parse(init!.body as string);
      return Response.json({ uri: `at://did:plc:me/app.bsky.feed.post/${body.rkey}` });
    });
    await bluesky.publish(ctx(), input());
    expect(body.rkey).toMatch(TID_RE);
  });

  it("a 5xx on createRecord waits to verify instead of erroring into a blind retry", async () => {
    let body: any;
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => {
      body = JSON.parse(init!.body as string);
      return Response.json({ error: "InternalServerError" }, { status: 502 });
    });
    const r = await bluesky.publish(ctx(), input());
    expect(r).toMatchObject({ kind: "wait", state: { post: { rkey: body.rkey, tries: 1 } } });
    expect((r as any).state.post.record).toEqual(body.record);
  });

  it("a network error on createRecord also waits to verify", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const r = await bluesky.publish(ctx(), input());
    expect(r).toMatchObject({ kind: "wait", state: { post: { tries: 1 } } });
  });

  it("finds the record from the earlier attempt and does not create it again", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      if (url.includes("getRecord")) return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/3kabcdefghijk", value: {} });
      throw new Error("must not create again");
    });
    const post = { rkey: "3kabcdefghijk", record: { $type: "app.bsky.feed.post", text: "hello", createdAt: "2026-01-01T00:00:00.000Z" }, tries: 1 };
    const r = await bluesky.publish(ctx(), input({ post }));
    expect(r).toEqual({ kind: "done", platformPostId: "at://did:plc:me/app.bsky.feed.post/3kabcdefghijk", url: "https://bsky.app/profile/me.bsky.social/post/3kabcdefghijk" });
    expect(new URL(urls[0]).searchParams.get("rkey")).toBe("3kabcdefghijk");
  });

  it("re-sends the identical record with the same rkey when the earlier attempt did not land", async () => {
    let body: any;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("getRecord")) return Response.json({ error: "RecordNotFound", message: "Could not locate record" }, { status: 400 });
      body = JSON.parse(init!.body as string);
      return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/3kabcdefghijk" });
    });
    const post = { rkey: "3kabcdefghijk", record: { $type: "app.bsky.feed.post", text: "hello", createdAt: "2026-01-01T00:00:00.000Z" }, tries: 1 };
    const r = await bluesky.publish(ctx(), input({ post }));
    expect(r).toMatchObject({ kind: "done" });
    expect(body).toEqual({ repo: "did:plc:me", collection: "app.bsky.feed.post", rkey: "3kabcdefghijk", record: post.record });
  });

  it("gives up without a retry after repeated unconfirmed attempts", async () => {
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
    const post = { rkey: "3kabcdefghijk", record: { $type: "app.bsky.feed.post", text: "hello", createdAt: "2026-01-01T00:00:00.000Z" }, tries: 2 };
    const r = await bluesky.publish(ctx(), input({ post }));
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as { message: string }).message).toMatch(/check/i);
  });

  it("a 429 on createRecord is still a plain retry (the request was refused)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "RateLimitExceeded" }, { status: 429 }));
    expect(await bluesky.publish(ctx(), input())).toMatchObject({ kind: "error", retryable: true });
  });
});

describe("an unconfirmed post keeps its rkey", () => {
  const post = { rkey: "3kabc", record: { text: "hi" }, tries: 1 };
  const step = (c: PlatformCtx) => bluesky.publish(c, { text: "hi", media: [], options: {}, state: { post } });

  it("when the session can't be renewed right now", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    expect(await step(ctx({ accessToken: jwt(1) }))).toMatchObject({ kind: "error", retryable: true, keepState: true });
  });

  it("when the re-send is rate limited", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("getRecord") ? new Response(JSON.stringify({ error: "RecordNotFound" }), { status: 400 }) : new Response("{}", { status: 429 }),
    );
    expect(await step(ctx())).toMatchObject({ kind: "error", retryable: true, keepState: true });
  });
});
