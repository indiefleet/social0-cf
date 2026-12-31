// Posts a publisher is certain to refuse or cut are refused when they're written, not at publish time.
import { beforeEach, expect, it, vi } from "vitest";
import { testEnv } from "./helpers/env";
import type { Env } from "../src/env";

vi.mock("../src/scheduler/delivery", () => ({ scheduleDelivery: async () => {}, cancelDelivery: async () => {}, abandonDelivery: async () => {} }));
const { validatePost } = await import("../src/lib/posts");
const { upsertAccounts } = await import("../src/lib/store");

let env: Env;
beforeEach(() => void (env = testEnv().env));

async function check(platform: "x" | "bluesky" | "linkedin" | "threads" | "instagram" | "tiktok", text: string, files: [mime: string, size: number][] = []) {
  const [a] = await upsertAccounts(env, platform, [{ platformUserId: platform, username: "u", displayName: null, avatarUrl: null, tokens: { accessToken: "t" } }]);
  const mediaIds: string[] = [];
  for (const [mime, size] of files) {
    const id = crypto.randomUUID();
    mediaIds.push(id);
    await env.DB.prepare("INSERT INTO media (id, r2_key, filename, mime, size, created_at) VALUES (?, 'k', 'f', ?, ?, 1)").bind(id, mime, size).run();
  }
  return validatePost(env, { text, mediaIds, accountIds: [a.id], scheduledAt: null });
}

const MB = 1024 * 1024;

it("refuses text the publisher would cut or reject for its length", async () => {
  const family = "👨‍👩‍👧‍👦"; // one character on screen, 11 as these networks' publishers count
  await expect(check("threads", "a".repeat(480) + family.repeat(5))).rejects.toThrow(/Threads allows 500/);
  await expect(check("linkedin", "a".repeat(2990) + family)).rejects.toThrow(/LinkedIn allows 3000/);
  await expect(check("tiktok", "a".repeat(2195) + family, [["video/mp4", MB]])).rejects.toThrow(/TikTok allows 2200/);
  await expect(check("threads", "a".repeat(500))).resolves.toHaveLength(1);
  await expect(check("x", "a".repeat(278) + family)).resolves.toHaveLength(1);
});

it("refuses file types Instagram, Threads and Facebook don't take", async () => {
  for (const [p, mime] of [["instagram", "image/webp"], ["instagram", "image/gif"], ["instagram", "video/webm"], ["threads", "image/webp"], ["facebook", "image/webp"]] as const)
    await expect(check(p as never, "t", [[mime, 1000]]), `${p} ${mime}`).rejects.toThrow(/accepts/);
  await expect(check("threads", "t", [["image/png", 1000]])).resolves.toHaveLength(1);
});

it("refuses text over Bluesky's 3000 bytes before it is scheduled", async () => {
  await expect(check("bluesky", "👨‍👩‍👧‍👦".repeat(121))).rejects.toThrow(/3000 bytes/);
  await expect(check("bluesky", "あ".repeat(300))).resolves.toHaveLength(1);
});

it("counts an emoji on Threads as its UTF-8 bytes, as Threads does", async () => {
  await expect(check("threads", `${"a".repeat(496)}😀`)).resolves.toHaveLength(1);
  await expect(check("threads", `${"a".repeat(497)}😀`)).rejects.toThrow(/has 501/);
  await expect(check("threads", "日".repeat(500))).resolves.toHaveLength(1);
});

it("counts X posts as X does: links are 23, emoji and CJK characters 2", async () => {
  await expect(check("x", "あ".repeat(141))).rejects.toThrow(/X allows 280 characters; this post has 282/);
  await expect(check("x", "あ".repeat(140))).resolves.toHaveLength(1);
  await expect(check("x", `${"a".repeat(256)} https://example.com/${"b".repeat(200)}`)).resolves.toHaveLength(1);
  await expect(check("x", `${"a".repeat(257)} https://example.com/`)).rejects.toThrow(/has 281/);
  // X links a domain without https:// too, but not a file name or an email address.
  await expect(check("x", `${"a".repeat(257)} example.com`)).rejects.toThrow(/has 281/);
  await expect(check("x", `${"a".repeat(256)} example.com/${"b".repeat(200)}`)).resolves.toHaveLength(1);
  await expect(check("x", `${"a".repeat(260)} me@example.com v1.2`)).resolves.toHaveLength(1);
  await expect(check("x", `${"a".repeat(256)} https://example.com/a_(b)`)).resolves.toHaveLength(1);
  await expect(check("x", `${"a".repeat(278)}😀`)).resolves.toHaveLength(1);
  await expect(check("x", `${"a".repeat(279)}😀`)).rejects.toThrow(/has 281/);
  await expect(check("x", `“é”—${"a".repeat(276)}`)).resolves.toHaveLength(1);
});

it("refuses media the publisher always rejects", async () => {
  await expect(check("bluesky", "t", [["image/jpeg", 2_000_001]])).rejects.toThrow(/Bluesky/);
  await expect(check("x", "t", [["image/png", 5 * MB + 1]])).rejects.toThrow(/X/);
  await expect(check("x", "t", [["image/gif", MB], ["image/png", MB]])).rejects.toThrow(/GIF/);
  await expect(check("linkedin", "t", [["image/webp", MB]])).rejects.toThrow(/LinkedIn/);
  await expect(check("linkedin", "t", [["video/quicktime", MB]])).rejects.toThrow(/LinkedIn/);
});

it("still takes media the publishers accept", async () => {
  await expect(check("x", "t", [["image/gif", 15 * MB]])).resolves.toHaveLength(1);
  await expect(check("bluesky", "t", [["image/jpeg", 2_000_000]])).resolves.toHaveLength(1);
  await expect(check("bluesky", "t", [["video/mp4", 90 * MB]])).resolves.toHaveLength(1);
  await expect(check("linkedin", "t", [["video/mp4", 90 * MB]])).resolves.toHaveLength(1);
  await expect(check("instagram", "t", [["image/jpeg", 8 * MB]])).resolves.toHaveLength(1);
});
