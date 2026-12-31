import { afterEach, describe, expect, it, vi } from "vitest";
import { chunkRange, mapTikTokError, parseTikTokJson, planChunks, tiktok, tiktokFailMessage, tiktokPrivacy } from "../../src/platforms/tiktok";
import type { MediaRef } from "../../src/platforms/types";

const MB = 1024 * 1024;
const video = (size: number): MediaRef => ({
  id: "v", mime: "video/mp4", size, filename: "v.mp4", url: "https://x/v",
  open: async (r) => new Blob([new Uint8Array(r ? r.length : size)]).stream() as ReadableStream<Uint8Array>,
});
const ctx = { app: {}, account: { tokens: { accessToken: "tok" } } } as any;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
afterEach(() => vi.unstubAllGlobals());

describe("planChunks", () => {
  it("sends small videos as one chunk", () => {
    expect(planChunks(3 * MB)).toEqual({ chunkSize: 3 * MB, total: 1 });
  });
  it("uses 10 MB chunks with the remainder folded into the last one", () => {
    const size = 25 * MB;
    const { chunkSize, total } = planChunks(size);
    expect([chunkSize, total]).toEqual([10 * MB, 2]);
    expect(chunkRange(size, chunkSize, total, 0)).toEqual({ start: 0, end: 10 * MB - 1 });
    expect(chunkRange(size, chunkSize, total, 1)).toEqual({ start: 10 * MB, end: size - 1 });
  });
  it("never plans zero chunks: TikTok counts floor(size / chunk_size)", () => {
    for (const size of [5 * MB, 5 * MB + 1, 7 * MB, 10 * MB - 1, 10 * MB, 15 * MB, 20 * MB - 1, 20 * MB, 100 * MB]) {
      const { chunkSize, total } = planChunks(size);
      expect(total, `${size}`).toBe(Math.floor(size / chunkSize));
      expect(total, `${size}`).toBeGreaterThanOrEqual(1);
      expect(chunkRange(size, chunkSize, total, total - 1).end).toBe(size - 1);
    }
    expect(planChunks(7 * MB)).toEqual({ chunkSize: 7 * MB, total: 1 });
    expect(planChunks(20 * MB)).toEqual({ chunkSize: 10 * MB, total: 2 });
  });
  it("sends a 5-20 MB video in one PUT that covers every byte", async () => {
    const puts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => {
      puts.push((init.headers as any)["Content-Range"]);
      return new Response(null, { status: 201 });
    }));
    const size = 7 * MB;
    const { chunkSize, total } = planChunks(size);
    const state = { phase: "upload", publishId: "p1", uploadUrl: "https://up/1", size, mime: "video/mp4", chunkSize, total, next: 0, fails: 0 };
    const r = await tiktok.publish(ctx, { text: "", media: [video(size)], options: {}, state });
    expect(puts).toEqual([`bytes 0-${size - 1}/${size}`]);
    expect(r).toMatchObject({ kind: "wait", state: { phase: "status" } });
  });
  it("respects TikTok's chunk-size and count limits for any size", () => {
    for (const size of [5 * MB, 5 * MB + 1, 19 * MB, 64 * MB + 7, 1024 * MB, 4096 * MB - 1]) {
      const { chunkSize, total } = planChunks(size);
      expect(total).toBeLessThanOrEqual(1000);
      expect(chunkSize).toBeGreaterThanOrEqual(5 * MB);
      const last = chunkRange(size, chunkSize, total, total - 1);
      expect(last.end).toBe(size - 1);
      expect(last.end - last.start + 1).toBeLessThanOrEqual(128 * MB);
      expect(chunkSize).toBeLessThanOrEqual(64 * MB);
    }
  });
});

describe("error mapping", () => {
  it("explains the unaudited client error", () => {
    const e = mapTikTokError(403, { code: "unaudited_client_can_only_post_to_private_accounts" });
    expect(e.message).toContain("SELF_ONLY");
    expect(e.retryable).toBe(false);
  });
  it("asks for a reconnect on a dead token", () => {
    expect(mapTikTokError(401, { code: "access_token_invalid" }).reconnect).toBe(true);
  });
  it("maps fail reasons", () => {
    expect(tiktokFailMessage("video_format_check_failed")).toContain("MP4");
    expect(tiktokFailMessage("weird_reason")).toContain("weird reason");
  });
  it("keeps 64-bit ids exact", () => {
    expect(parseTikTokJson('{"id":7123456789012345678}').id).toBe("7123456789012345678");
  });
});

describe("tiktok publish", () => {
  it("rejects images with a clear message", async () => {
    const img = { ...video(1), mime: "image/png" };
    const r = await tiktok.publish(ctx, { text: "", media: [img], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as any).message).toContain("photo posts are not supported");
  });

  it("queries creator info, inits FILE_UPLOAD with SELF_ONLY by default", async () => {
    const f = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("creator_info")) return json({ data: { privacy_level_options: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"] }, error: { code: "ok" } });
      return json({ data: { publish_id: "p1", upload_url: "https://up/1" }, error: { code: "ok" } });
    });
    vi.stubGlobal("fetch", f);
    const r = await tiktok.publish(ctx, { text: "cap", media: [video(25 * MB)], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "wait", state: { phase: "upload", publishId: "p1", total: 2, chunkSize: 10 * MB, next: 0 } });
    const init = JSON.parse((f.mock.calls[1][1] as RequestInit).body as string);
    expect(init.post_info.privacy_level).toBe("SELF_ONLY");
    expect(init.source_info).toEqual({ source: "FILE_UPLOAD", video_size: 25 * MB, chunk_size: 10 * MB, total_chunk_count: 2 });
  });

  it("posts with the privacy picked in the composer (the runner passes options.tiktok as options)", async () => {
    const f = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("creator_info")) return json({ data: { privacy_level_options: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"] }, error: { code: "ok" } });
      return json({ data: { publish_id: "p1", upload_url: "https://up/1" }, error: { code: "ok" } });
    });
    vi.stubGlobal("fetch", f);
    await tiktok.publish(ctx, { text: "cap", media: [video(MB)], options: { privacy: "PUBLIC_TO_EVERYONE" }, state: {} });
    expect(JSON.parse((f.mock.calls[1][1] as RequestInit).body as string).post_info.privacy_level).toBe("PUBLIC_TO_EVERYONE");
  });

  it("keeps the post's text when a title is set: a video has no description field", async () => {
    const f = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("creator_info")) return json({ data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } });
      return json({ data: { publish_id: "p1", upload_url: "https://up/1" }, error: { code: "ok" } });
    });
    vi.stubGlobal("fetch", f);
    const caption = async (text: string, title: string) => {
      f.mockClear();
      await tiktok.publish(ctx, { text, media: [video(MB)], options: { title }, state: {} });
      const { post_info } = JSON.parse((f.mock.calls[1][1] as RequestInit).body as string);
      expect(post_info.description).toBeUndefined();
      return post_info.title;
    };
    expect(await caption("The caption #tag", "My title")).toBe("My title\n\nThe caption #tag");
    expect(await caption("My title and more", "My title")).toBe("My title and more");
    expect(await caption("", "My title")).toBe("My title");
    const long = `${"a".repeat(2189)}LINK-AT-END`;
    expect(await caption(long, "My title")).toBe(long);
  });

  it("reads privacy from either key and defaults to SELF_ONLY", () => {
    expect(tiktokPrivacy({})).toBe("SELF_ONLY");
    expect(tiktokPrivacy({ privacy: "FOLLOWER_OF_CREATOR" })).toBe("FOLLOWER_OF_CREATOR");
    expect(tiktokPrivacy({ privacyLevel: "MUTUAL_FOLLOW_FRIENDS", privacy: "SELF_ONLY" })).toBe("MUTUAL_FOLLOW_FRIENDS");
    expect(tiktokPrivacy({ privacy: 3, privacyLevel: " " })).toBe("SELF_ONLY");
  });

  it("rejects a privacy level the creator is not allowed to use", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } })));
    const r = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: { privacyLevel: "PUBLIC_TO_EVERYONE" }, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });

  it("surfaces the unaudited-client error from init", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("creator_info")
        ? json({ data: { privacy_level_options: ["PUBLIC_TO_EVERYONE"] }, error: { code: "ok" } })
        : json({ error: { code: "unaudited_client_can_only_post_to_private_accounts", message: "x" } }, 403)));
    const r = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: { privacyLevel: "PUBLIC_TO_EVERYONE" }, state: {} });
    expect((r as any).message).toContain("unaudited");
  });

  it("uploads ranged chunks with Content-Range, then moves to status", async () => {
    const puts: Array<{ range: string; len: number }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => {
      puts.push({ range: (init.headers as any)["Content-Range"], len: (init.body as ArrayBuffer).byteLength });
      return new Response(null, { status: puts.length === 2 ? 201 : 206 });
    }));
    const size = 25 * MB;
    const state = { phase: "upload", publishId: "p1", uploadUrl: "https://up/1", size, mime: "video/mp4", chunkSize: 10 * MB, total: 2, next: 0, fails: 0 };
    const r = await tiktok.publish(ctx, { text: "", media: [video(size)], options: {}, state });
    expect(puts.map((p) => p.range)).toEqual([`bytes 0-${10 * MB - 1}/${size}`, `bytes ${10 * MB}-${size - 1}/${size}`]);
    expect(puts[1].len).toBe(15 * MB);
    expect(r).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1" } });
  });

  it("backs off and keeps its place on a transient upload failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const state = { phase: "upload", publishId: "p1", uploadUrl: "u", size: MB, mime: "video/mp4", chunkSize: MB, total: 1, next: 0, fails: 0 };
    const r = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: {}, state });
    expect(r).toMatchObject({ kind: "wait", state: { next: 0, fails: 1 } });
  });

  it("marks the last chunk, which publishes the video, and never starts over once it may have arrived", async () => {
    const log: string[] = [];
    vi.stubGlobal("fetch", async () => (log.push("put"), json({}, 500)));
    const state = { phase: "upload", publishId: "p1", uploadUrl: "u", size: 20 * MB, mime: "video/mp4", chunkSize: 10 * MB, total: 2, next: 1, fails: 0 };
    const marked = { ...ctx, beforeCreate: async () => void log.push("mark") };
    const lost = await tiktok.publish(marked, { text: "", media: [video(20 * MB)], options: {}, state });
    expect(log).toEqual(["mark", "put"]);
    const gone = { ...video(20 * MB), open: async () => { throw new Error("R2 is down"); } };
    const r = await tiktok.publish(marked, { text: "", media: [gone], options: {}, state: (lost as any).state });
    expect(r).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1" } });
  });

  it("polls status: processing -> wait, complete -> done, failed -> error", async () => {
    const st = { phase: "status", publishId: "p1", n: 0 };
    const input = { text: "", media: [], options: {}, state: st };
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: { status: "PROCESSING_UPLOAD" }, error: { code: "ok" } })));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "wait", state: { n: 1 } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7123456789012345678]},"error":{"code":"ok"}}')));
    expect(await tiktok.publish(ctx, input)).toEqual({ kind: "done", platformPostId: "7123456789012345678", url: "https://www.tiktok.com/@/video/7123456789012345678" });
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: { status: "FAILED", fail_reason: "spam" }, error: { code: "ok" } })));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "error", retryable: false });
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: { status: "PUBLISH_COMPLETE" }, error: { code: "ok" } })));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "done", platformPostId: "ttpub:p1", url: null });
  });

  it("never sends a publishing video back to init: status read failures keep polling", async () => {
    const st = { phase: "status", publishId: "p1", n: 0 };
    const input = { text: "", media: [], options: {}, state: st };
    const failures: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError("fetch failed");
      },
      async () => json({ error: { code: "rate_limit_exceeded", message: "slow down" } }, 429),
      async () => json({ error: { code: "internal_error" } }, 503),
    ];
    for (const f of failures) {
      vi.stubGlobal("fetch", vi.fn(f));
      expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1", n: 1 } });
    }
  });

  it("a definite status error is final and warns the video may still appear", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "invalid_params", message: "Bad publish id" } }, 400)));
    const r = await tiktok.publish(ctx, { text: "", media: [], options: {}, state: { phase: "status", publishId: "p1", n: 0 } });
    expect(r).toMatchObject({ kind: "error", retryable: false });
    expect((r as any).message).toContain("check your TikTok profile");
  });

  it("declares the contract", () => {
    expect(tiktok.limits).toEqual({ maxChars: 2200, maxImages: 0, allowsVideo: true, textOnly: false });
    const url = (tiktok.connect as any).authorizeUrl({ app: { clientKey: "K" }, redirectUri: "https://r", state: "s", codeChallenge: "c" });
    expect(url).toContain("client_key=K");
    expect(decodeURIComponent(url)).toContain("user.info.basic,video.publish,video.upload");
  });
});

describe("last chunk with a lost answer", () => {
  const last = { phase: "upload", publishId: "p1", uploadUrl: "https://up/x", size: 3 * MB, mime: "video/mp4", chunkSize: 3 * MB, total: 1, next: 0 };
  const step = (state: Record<string, unknown>) => tiktok.publish(ctx, { text: "t", media: [video(3 * MB)], options: {}, state });

  it("checks the status instead of failing or starting over, since TikTok may already have the whole video", async () => {
    vi.stubGlobal("fetch", async () => json({}, 416));
    expect(await step({ ...last, fails: 1 })).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1" } });
    vi.stubGlobal("fetch", async () => json({}, 503));
    expect(await step({ ...last, fails: 4 })).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1" } });
  });

  it("a first-time rejection is still final", async () => {
    vi.stubGlobal("fetch", async () => json({}, 416));
    expect(await step({ ...last, fails: 0 })).toMatchObject({ kind: "error", retryable: false });
  });
});

describe("tiktok refresh", () => {
  const refresh = () => tiktok.refresh!({ app: {}, tokens: { accessToken: "a", refreshToken: "r" }, account: {} as any });
  it("a 5xx is retryable; a rejected refresh token asks for a reconnect", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(refresh()).rejects.toMatchObject({ retryable: true, reconnect: false });
    vi.stubGlobal("fetch", async () => json({ error: "invalid_grant", error_description: "Refresh token is invalid" }, 400));
    await expect(refresh()).rejects.toMatchObject({ retryable: false, reconnect: true });
  });
});
