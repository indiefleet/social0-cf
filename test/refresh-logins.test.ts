// The cron renews Threads and Instagram logins, which die after 60 days without it.
import { afterEach, expect, it, vi } from "vitest";
import { fakeEnv } from "./helpers/fakes";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

const { default: worker } = await import("../src/index");
const { upsertAccounts, listAccountRows } = await import("../src/lib/store");
const DAY = 86_400_000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("a login stays alive through a long gap between posts, with a few requests", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.UTC(2027, 0, 1);
  vi.setSystemTime(start);
  const env = fakeEnv();
  let expires = start + 60 * DAY;
  let requests = 0;
  vi.stubGlobal("fetch", async () => {
    requests++;
    if (Date.now() >= expires) return Response.json({ error: { code: 190 } }, { status: 400 });
    expires = Date.now() + 60 * DAY;
    return Response.json({ access_token: "new", expires_in: 60 * 86_400 });
  });
  const who = { username: "me", displayName: "me", avatarUrl: null, tokens: { accessToken: "old", expiresAt: expires } };
  await upsertAccounts(env, "threads", [{ ...who, platformUserId: "1" }]);
  await upsertAccounts(env, "x", [{ ...who, platformUserId: "2" }]);
  for (let day = 1; day <= 200; day++) {
    vi.setSystemTime(start + day * DAY);
    await (worker as unknown as { scheduled(c: unknown, e: unknown): Promise<void> }).scheduled({}, env);
  }
  const threads = (await listAccountRows(env)).find((a) => a.platform === "threads")!;
  expect(threads.status).toBe("active");
  expect(threads.expires_at).toBeGreaterThan(Date.now());
  expect(requests).toBeLessThan(10);
});
