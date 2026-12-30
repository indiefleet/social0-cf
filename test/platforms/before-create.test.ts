// Each publisher whose create request can't be safely repeated tells the runner right before sending it.
import { afterEach, expect, it, vi } from "vitest";
import { bluesky } from "../../src/platforms/bluesky";
import { facebook } from "../../src/platforms/facebook";
import { linkedin } from "../../src/platforms/linkedin";
import type { Platform } from "../../src/platforms/types";
import { x } from "../../src/platforms/x";

afterEach(() => vi.unstubAllGlobals());
const jwt = `x.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=/g, "")}.y`;
const img = { id: "m", mime: "image/jpeg", size: 1, filename: "f", url: "https://h/m", open: async () => new Blob(["a"]).stream() as ReadableStream<Uint8Array> };

it.each([
  [x, [], /\/2\/tweets$/],
  [linkedin, [], /\/rest\/posts$/],
  [bluesky, [], /createRecord$/],
  [facebook, [], /\/feed$/],
  [facebook, [img], /\/photos$/],
  [facebook, [img, img], /\/feed$/],
  [facebook, [{ ...img, mime: "video/mp4" }], /\/videos$/],
].map(([p, media, create]) => ({ name: `${(p as Platform).name} ${create}`, p: p as Platform, media, create: create as RegExp })))("$name", async ({ p, media, create }) => {
  const log: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    log.push(create.test(url) ? "create" : "other");
    return new Response(JSON.stringify({ id: "1", uri: "at://a/b/c", data: { id: "1" } }), { headers: { "x-restli-id": "urn:1" } });
  });
  const ctx = { env: {}, app: {}, account: { platformUserId: "u", username: "me", meta: {}, tokens: { accessToken: jwt } }, saveTokens: async () => {}, beforeCreate: async () => void log.push("mark") };
  const r = await p.publish(ctx as never, { text: "hi", media: media as never, options: {}, state: {} });
  // Facebook processes a video after accepting it, so that one is followed first.
  expect(r.kind).toBe(create.source.includes("videos") ? "wait" : "done");
  expect(log.filter((l) => l === "mark")).toHaveLength(1);
  expect(log[log.indexOf("mark") + 1]).toBe("create");
});
