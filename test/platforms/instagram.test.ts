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
    expect(body).toMatchObject({ media_type: "REELS", video_url: "https://x/1", cover_url: "https://c", trial_params: { graduation_strategy: "MANUAL" } });
    expect(body.share_to_feed).toBeUndefined();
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
  it("uses the platform's options (the runner passes options.instagram as options)", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "c9" })));
    vi.stubGlobal("fetch", f);
    await instagram.publish(
      { account: { platformUserId: "77", username: "me", tokens: { accessToken: "tok" } } } as any,
      { text: "cap", media: [media("video/mp4")], options: { collaborators: ["@friend"], isTrialReel: true, coverImageUrl: "https://c/1.jpg" }, state: {} },
    );
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ collaborators: ["friend"], trial_params: { graduation_strategy: "MANUAL" }, cover_url: "https://c/1.jpg" });
  });
  it("asks only for fields Instagram has: an unknown one is an error, and the post never went out", async () => {
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      const url = new URL(u);
      if (init?.method === "POST") return Response.json({ id: "m1" });
      const unknown = (url.searchParams.get("fields") ?? "").split(",").find((f) => !["id", "status", "status_code", "copyright_check_status", "permalink"].includes(f));
      if (unknown) return Response.json({ error: { code: 100, message: `nonexisting field (${unknown})` } }, { status: 400 });
      return Response.json(url.pathname.endsWith("/bad") ? { status_code: "ERROR", status: "Error: 2207026 bad video" } : { status_code: "FINISHED", permalink: "https://i/p" });
    });
    const step = (id: string) =>
      instagram.publish({ account: { platformUserId: "7", tokens: { accessToken: "t" } } } as any, { text: "", media: [media("image/jpeg")], options: {}, state: { phase: "main", id } });
    expect(await step("ok")).toMatchObject({ kind: "done", platformPostId: "m1" });
    expect(await step("bad")).toMatchObject({ kind: "error", message: expect.stringContaining("2207026") });
  });
  it("says when the first comment was not added", async () => {
    vi.stubGlobal("fetch", async (u: string) =>
      u.endsWith("/comments") ? Response.json({ error: { message: "Requires instagram_business_manage_comments" } }, { status: 403 }) : Response.json({ id: "m1", status_code: "FINISHED" }),
    );
    const r = await instagram.publish(
      { account: { platformUserId: "7", tokens: { accessToken: "t" } } } as any,
      { text: "", media: [media("image/jpeg")], options: { firstComment: "link" }, state: { phase: "main", id: "c1" } },
    );
    expect(r).toMatchObject({ kind: "done", platformPostId: "m1", warning: expect.stringContaining("first comment was not added") });
  });
  it("ignores malformed options instead of failing the post", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "c9" }))));
    const r = await instagram.publish(
      { account: { platformUserId: "77", tokens: { accessToken: "tok" } } } as any,
      { text: "cap", media: [media("image/jpeg")], options: { firstComment: 42, coverImageUrl: { x: 1 } }, state: {} },
    );
    expect(r).toMatchObject({ kind: "wait", state: { phase: "main", id: "c9" } });
  });
  it("declares the contract", () => {
    expect(instagram.limits).toEqual({ maxChars: 2200, maxImages: 10, allowsVideo: true, textOnly: false });
    const url = (instagram.connect as any).authorizeUrl({ app: { appId: "A" }, redirectUri: "https://r", state: "s", codeChallenge: "c" });
    expect(url).toContain("instagram_business_content_publish");
  });
});
