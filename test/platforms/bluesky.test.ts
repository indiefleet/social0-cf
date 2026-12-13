import { describe, it, expect, vi, afterEach } from "vitest";
import { bluesky, buildFacets, findSpans, graphemeLength, jwtExpiry, normalizeService, bskyError } from "../../src/platforms/bluesky";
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
  it("rejects images over 1 MB with a clear message", async () => {
    const r = await bluesky.publish(ctx(), { text: "hi", media: [media("image/jpeg", 2_000_000)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as { message: string }).message).toMatch(/1 MB/);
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
