// The Worker remembers its public URL (for media links built inside DO alarms).
import { describe, expect, it, vi } from "vitest";
import { fakeEnv } from "./helpers/fakes";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: app } = await import("../src/index");

const lookups = (env: ReturnType<typeof fakeEnv>) => env.DB.log.filter((l) => l.includes('"instance_url"')).length;
const stored = (env: ReturnType<typeof fakeEnv>) =>
  env.DB.rows<{ value: string }>("SELECT value FROM settings WHERE key = 'instance_url'")[0]?.value ?? null;

describe("API paths that don't exist here", () => {
  it("answer JSON errors, never the dashboard's HTML with a 200", async () => {
    const env = fakeEnv();
    const { createApiKey, sessionCookie } = await import("../src/lib/auth");
    const authorization = `Bearer ${(await createApiKey(env, "k")).key}`;
    for (const [method, path] of [["GET", "/v1/analytics/overview"], ["GET", "/v1/inbox/comments"], ["POST", "/v1/webhooks"]]) {
      const r = await app.fetch(new Request(`https://s0.test${path}`, { method, headers: { authorization } }), env);
      expect(r.status, path).toBe(404);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("not_available");
    }
    const r = await app.fetch(new Request("https://s0.test/api/nope", { headers: { cookie: await sessionCookie(env) } }), env);
    expect(r.status).toBe(404);
  });
});

describe("instance_url", () => {
  it("is stored once, without querying D1 on every request", async () => {
    const env = fakeEnv();
    for (let i = 0; i < 5; i++) await app.fetch(new Request("https://social.example.com/api/session"), env);
    expect(stored(env)).toBe("https://social.example.com");
    // One read and one write, not two reads per request.
    expect(lookups(env)).toBeLessThanOrEqual(2);
  });

  it("never makes media links plain http, whoever opens the page that way", async () => {
    const env = fakeEnv();
    await app.fetch(new Request("https://links.example.com/api/session"), env);
    await app.fetch(new Request("http://links.example.com/api/session"), env);
    expect(stored(env)).toBe("https://links.example.com");
  });

  it("follows a new public hostname, but local dev doesn't replace a real one", async () => {
    const env = fakeEnv();
    await app.fetch(new Request("https://one.example.com/api/session"), env);
    await app.fetch(new Request("https://two.example.com/api/session"), env);
    expect(stored(env)).toBe("https://two.example.com");
    await app.fetch(new Request("http://localhost:8787/api/session"), env);
    expect(stored(env)).toBe("https://two.example.com");
  });
});
