import { afterEach, describe, expect, it, vi } from "vitest";
import { instagram, instagramCollaborators, instagramPlan } from "../../src/platforms/instagram";
import { readStatus } from "../../src/platforms/meta-common";
import type { MediaRef } from "../../src/platforms/types";

const media = (mime: string, n = 1): MediaRef => ({ id: `m${n}`, mime, size: 1, filename: "f", url: `https://x/${n}`, open: async () => new ReadableStream() });
afterEach(() => vi.unstubAllGlobals());

describe("instagramCollaborators", () => {
  it("normalizes, dedupes, validates and caps at 3", () => {
    expect(instagramCollaborators(["@A", "a", "b.c", "bad name", "d", "e"])).toEqual(["a", "b.c", "d"]);
    expect(instagramCollaborators("x")).toBeUndefined();
    expect(instagramCollaborators([])).toBeUndefined();
  });
});

describe("instagramPlan", () => {
  it("truncates the caption to 2200", () => {
    const body = instagramPlan("a".repeat(3000), [media("image/jpeg")]).main([]) as any;
    expect(body.caption).toHaveLength(2200);
    expect(body.image_url).toBe("https://x/1");
  });
  it("posts a single video as a Reel with cover and trial flag", () => {
    const body = instagramPlan("hi", [media("video/mp4")], { coverImageUrl: "https://c", isTrialReel: true }).main([]) as any;
    expect(body).toMatchObject({ media_type: "REELS", video_url: "https://x/1", cover_url: "https://c", share_to_feed: false });
  });
  it("builds carousels capped at 10 items", () => {
    const plan = instagramPlan("hi", Array.from({ length: 12 }, (_, i) => media(i === 0 ? "video/mp4" : "image/png", i)));
    expect(plan.children).toHaveLength(10);
    expect(plan.children![0]).toMatchObject({ media_type: "VIDEO", is_carousel_item: true });
    expect(plan.main(["1", "2"])).toMatchObject({ media_type: "CAROUSEL", children: "1,2" });
  });
});

describe("readStatus (status_code)", () => {
  const g = (data: any, ok = true, status = 200) => ({ ok, status, data });
  it("maps states", () => {
    expect(readStatus("Instagram", "status_code", g({ status_code: "FINISHED" }))).toBe("ready");
    expect(readStatus("Instagram", "status_code", g({ status_code: "PUBLISHED" }))).toBe("published");
    expect(readStatus("Instagram", "status_code", g({ status_code: "IN_PROGRESS" }))).toBe("pending");
    expect(readStatus("Instagram", "status_code", g({ status_code: "ERROR" }))).toHaveProperty("error");
    expect(readStatus("Instagram", "status_code", g({}, false, 500))).toBe("pending");
    expect(readStatus("Instagram", "status_code", g({ error: { code: 190 } }, false, 400))).toHaveProperty("error");
  });
});

describe("instagram publish", () => {
  it("requires media", async () => {
    const r = await instagram.publish({ account: { platformUserId: "1", tokens: { accessToken: "t" } } } as any, { text: "hi", media: [], options: {}, state: {} });
    expect(r).toMatchObject({ kind: "error", retryable: false });
  });
  it("creates a Reels container with a Bearer header, then waits", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "c9" })));
    vi.stubGlobal("fetch", f);
    const r = await instagram.publish(
      { account: { platformUserId: "77", username: "me", tokens: { accessToken: "tok" } } } as any,
      { text: "cap", media: [media("video/mp4")], options: {}, state: {} },
    );
    expect(r).toMatchObject({ kind: "wait", state: { phase: "main", id: "c9" } });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://graph.instagram.com/v26.0/77/media");
    expect((init.headers as any).Authorization).toBe("Bearer tok");
    expect(JSON.parse(init.body as string)).toMatchObject({ media_type: "REELS", caption: "cap" });
  });
  it("reads its options from the platform entry the runner passes (first comment, collaborators)", async () => {
    const f = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("media_publish")) return new Response(JSON.stringify({ id: "m1" }));
      if (url.includes("/comments")) return new Response(JSON.stringify({ id: "cm1" }));
      if (url.includes("fields=permalink")) return new Response(JSON.stringify({ permalink: "https://www.instagram.com/p/x/" }));
      if (url.includes("fields=status_code")) return new Response(JSON.stringify({ status_code: "FINISHED" }));
      return new Response(JSON.stringify({ id: "c1" }));
    });
    vi.stubGlobal("fetch", f);
    const ctx = { account: { platformUserId: "77", username: "me", tokens: { accessToken: "tok" } } } as any;
    // delivery.ts passes options[platform], so this is the instagram entry itself.
    const options = { firstComment: "first!", collaborators: ["@pal"] };
    const s1 = await instagram.publish(ctx, { text: "cap", media: [media("image/jpeg")], options, state: {} });
    expect(JSON.parse((f.mock.calls[0][1] as RequestInit).body as string).collaborators).toEqual(["pal"]);
    const s2 = await instagram.publish(ctx, { text: "cap", media: [media("image/jpeg")], options, state: (s1 as any).state });
    expect(s2).toMatchObject({ kind: "done", platformPostId: "m1" });
    const comment = f.mock.calls.find((c) => String(c[0]).endsWith("/m1/comments"));
    expect(JSON.parse((comment![1] as RequestInit).body as string)).toEqual({ message: "first!" });
  });
  it("declares the contract", () => {
    expect(instagram.limits).toEqual({ maxChars: 2200, maxImages: 10, allowsVideo: true, textOnly: false });
    const url = (instagram.connect as any).authorizeUrl({ app: { appId: "A" }, redirectUri: "https://r", state: "s", codeChallenge: "c" });
    expect(url).toContain("instagram_business_content_publish");
    // Needed for the first comment (POST /{media-id}/comments).
    expect(url).toContain("instagram_business_manage_comments");
  });
});
