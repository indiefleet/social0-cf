import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { chunkRange, mapTikTokError, parseTikTokJson, planChunks, tiktok, tiktokCodeChallenge, tiktokFailMessage } from "../../src/platforms/tiktok";
import { pkceChallenge } from "../../src/lib/crypto";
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
  it("sends videos between 5 and 10 MB as one whole chunk, never zero chunks", () => {
    for (const size of [5 * MB, 5 * MB + 1, 7 * MB, 10 * MB - 1]) {
      expect(planChunks(size)).toEqual({ chunkSize: size, total: 1 });
    }
  });
  it("respects TikTok's chunk-size and count limits for any size", () => {
    for (const size of [1, 5 * MB, 5 * MB + 1, 7 * MB, 10 * MB, 19 * MB, 64 * MB + 7, 100 * MB, 1024 * MB, 4096 * MB - 1]) {
      const { chunkSize, total } = planChunks(size);
      expect(total).toBeGreaterThanOrEqual(1);
      expect(total).toBe(Math.floor(size / chunkSize));
      expect(total).toBeLessThanOrEqual(1000);
      if (size >= 5 * MB) expect(chunkSize).toBeGreaterThanOrEqual(5 * MB);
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
  it("maps the documented fail reasons", () => {
    expect(tiktokFailMessage("file_format_check_failed")).toContain("MP4");
    expect(tiktokFailMessage("duration_check_failed")).toContain("duration");
    expect(tiktokFailMessage("frame_rate_check_failed")).toContain("frame rate");
    expect(tiktokFailMessage("weird_reason")).toContain("weird reason");
  });
  it("keeps 64-bit ids exact", () => {
    expect(parseTikTokJson('{"id":7123456789012345678}').id).toBe("7123456789012345678");
  });
});

describe("PKCE", () => {
  it("sends TikTok the hex SHA-256 of the verifier, as its docs require", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const hex = createHash("sha256").update(verifier).digest("hex");
    expect(tiktokCodeChallenge(await pkceChallenge(verifier))).toBe(hex);
    const url = new URL((tiktok.connect as any).authorizeUrl({ app: { clientKey: "K" }, redirectUri: "https://r", state: "s", codeChallenge: await pkceChallenge(verifier) }));
    expect(url.searchParams.get("code_challenge")).toBe(hex);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(() => tiktokCodeChallenge("c")).toThrow();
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

  it("uses the privacy the composer saves ({privacy}) from the platform entry the runner passes", async () => {
    const f = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("creator_info")) return json({ data: { privacy_level_options: ["SELF_ONLY", "FOLLOWER_OF_CREATOR"] }, error: { code: "ok" } });
      return json({ data: { publish_id: "p1", upload_url: "https://up/1" }, error: { code: "ok" } });
    });
    vi.stubGlobal("fetch", f);
    await tiktok.publish(ctx, { text: "cap", media: [video(MB)], options: { privacy: "FOLLOWER_OF_CREATOR" }, state: {} });
    expect(JSON.parse((f.mock.calls[1][1] as RequestInit).body as string).post_info.privacy_level).toBe("FOLLOWER_OF_CREATOR");
  });

  it("puts the caption in title (video posts have no description field) up to 2200 chars", async () => {
    const f = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("creator_info")) return json({ data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } });
      return json({ data: { publish_id: "p1", upload_url: "https://up/1" }, error: { code: "ok" } });
    });
    vi.stubGlobal("fetch", f);
    const text = "a".repeat(1000);
    await tiktok.publish(ctx, { text, media: [video(MB)], options: { title: "ignored when there is text" }, state: {} });
    const info = JSON.parse((f.mock.calls[1][1] as RequestInit).body as string).post_info;
    expect(info.title).toBe(text);
    expect(info).not.toHaveProperty("description");
  });

  it("falls back to SELF_ONLY when an unaudited app picks a public level", async () => {
    const inits: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("creator_info")) return json({ data: { privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] }, error: { code: "ok" } });
      const level = JSON.parse(init!.body as string).post_info.privacy_level;
      inits.push(level);
      return level === "SELF_ONLY"
        ? json({ data: { publish_id: "p1", upload_url: "https://up/1" }, error: { code: "ok" } })
        : json({ error: { code: "unaudited_client_can_only_post_to_private_accounts", message: "x" } }, 403);
    }));
    const r = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: { privacy: "PUBLIC_TO_EVERYONE" }, state: {} });
    expect(inits).toEqual(["PUBLIC_TO_EVERYONE", "SELF_ONLY"]);
    expect(r).toMatchObject({ kind: "wait", state: { phase: "upload", publishId: "p1" } });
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

  it("checks status instead of restarting when the re-sent final chunk is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 416 })));
    const base = { phase: "upload", publishId: "p1", uploadUrl: "u", size: MB, mime: "video/mp4", chunkSize: MB, total: 1, next: 0 };
    const after = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: {}, state: { ...base, fails: 1, failedChunk: 0 } });
    expect(after).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1" } });
    // No lost response before: nothing was posted, so starting over is safe.
    const fresh = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: {}, state: { ...base, fails: 0 } });
    expect(fresh).toMatchObject({ kind: "error", retryable: true });
    // Repeated failures on the final chunk: one may have landed, so check status rather than re-upload.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const gaveUp = await tiktok.publish(ctx, { text: "", media: [video(MB)], options: {}, state: { ...base, fails: 4, failedChunk: 0 } });
    expect(gaveUp).toMatchObject({ kind: "wait", state: { phase: "status", publishId: "p1" } });
  });

  it("never restarts (re-uploads) once the video is with TikTok", async () => {
    const input = { text: "", media: [], options: {}, state: { phase: "status", publishId: "p1", n: 0 } };
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network"); }));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "wait", state: { phase: "status", n: 1 } });
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "rate_limit_exceeded", message: "slow" } }, 429)));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "wait", state: { phase: "status", n: 1 } });
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "access_token_invalid" } }, 401)));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "error", retryable: false, reconnect: true });
  });

  it("retries only fail reasons where nothing was posted", async () => {
    const input = { text: "", media: [], options: {}, state: { phase: "status", publishId: "p1", n: 0 } };
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: { status: "FAILED", fail_reason: "internal" }, error: { code: "ok" } })));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "error", retryable: true });
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: { status: "FAILED", fail_reason: "auth_removed" }, error: { code: "ok" } })));
    expect(await tiktok.publish(ctx, input)).toMatchObject({ kind: "error", retryable: false, reconnect: true });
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

  it("declares the contract", () => {
    expect(tiktok.limits).toEqual({ maxChars: 2200, maxImages: 0, allowsVideo: true, textOnly: false });
    const url = (tiktok.connect as any).authorizeUrl({ app: { clientKey: "K" }, redirectUri: "https://r", state: "s", codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" });
    expect(url).toContain("client_key=K");
    expect(decodeURIComponent(url)).toContain("user.info.basic,video.publish,video.upload");
  });
});
