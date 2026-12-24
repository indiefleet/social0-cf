import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The routers pull in the delivery Durable Object, which imports the Workers runtime module.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import type { Env } from "../src/env";
import { loginClientKey, sessionCookie } from "../src/lib/auth";
import { serveMedia, signedMediaUrl, signUploadKey } from "../src/lib/media";
import { api } from "../src/routes/api";
import { v1 } from "../src/routes/v1";

const SECRET = "test-encryption-key";
const PASSWORD = "correct horse battery staple";

// ---------- login rate limit ----------

function login(ip: string, password: string) {
  const env = { ADMIN_PASSWORD: PASSWORD, ENCRYPTION_KEY: SECRET } as unknown as Env;
  return api.request(
    "/login",
    { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ password }) },
    env,
  );
}

const statuses = async (rs: (Response | Promise<Response>)[]) => (await Promise.all(rs)).map((r) => r.status);
const count = (xs: number[], n: number) => xs.filter((x) => x === n).length;

describe("login rate limit", () => {
  it("can't be bypassed by sending guesses in parallel", async () => {
    const got = await statuses(Array.from({ length: 25 }, () => login("198.51.100.7", "guess")));
    expect(count(got, 401)).toBe(10);
    expect(count(got, 429)).toBe(15);
  });

  it("counts an IPv6 client per /64, since it controls every address in it", async () => {
    const prefix = "2001:db8:1234:5678";
    const first = await statuses(Array.from({ length: 10 }, (_, i) => login(`${prefix}::${(i + 1).toString(16)}`, "guess")));
    expect(count(first, 401)).toBe(10);
    // Fresh address, same /64, written in a different (equivalent) notation.
    expect((await login("2001:0db8:1234:5678:ffff:0:0:1", "guess")).status).toBe(429);
    // A different /64 is someone else.
    expect((await login("2001:db8:1234:5679::1", "guess")).status).toBe(401);
  });

  it("normalises client addresses", () => {
    expect(loginClientKey("198.51.100.7")).toBe("198.51.100.7");
    expect(loginClientKey("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(loginClientKey("2001:DB8::1")).toBe("2001:db8:0:0::/64");
    expect(loginClientKey("2001:0db8:0000:0000:1:2:3:4")).toBe("2001:db8:0:0::/64");
    expect(loginClientKey("2001:db8:1:2:3::1.2.3.4")).toBe("2001:db8:1:2::/64");
    expect(loginClientKey("::1")).toBe("0:0:0:0::/64");
    expect(loginClientKey("local")).toBe("local");
  });

  it("still lets the owner in, and a success clears earlier failures", async () => {
    const ip = "203.0.113.9";
    await statuses(Array.from({ length: 9 }, () => login(ip, "typo")));
    const ok = await login(ip, PASSWORD);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("set-cookie")).toMatch(/^s0_session=/);
    const after = await statuses(Array.from({ length: 10 }, () => login(ip, "typo")));
    expect(count(after, 401)).toBe(10);
  });
});

// ---------- /m/:id Range serving ----------

const BYTES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

/** In-memory R2 that behaves like the real binding: `range` is always present on a GET result. */
function mediaBucket(bytes: Uint8Array) {
  const size = bytes.length;
  return {
    async get(_key: string, opts?: { range?: Headers }) {
      const header = opts?.range?.get("range");
      let offset = 0;
      let length = size;
      const m = header?.match(/^bytes=(\d*)-(\d*)$/);
      if (m) {
        if (m[1] === "") {
          length = Math.min(Number(m[2]), size);
          offset = size - length;
        } else {
          offset = Number(m[1]);
          const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
          if (offset >= size) offset = 0; // unsatisfiable: workerd returns the whole object
          else length = end - offset + 1;
        }
      }
      return {
        size,
        httpEtag: '"etag"',
        range: { offset, length },
        body: new Response(bytes.slice(offset, offset + length)).body,
        writeHttpMetadata(h: Headers) {
          h.set("content-type", "image/png");
        },
      };
    },
  };
}

function mediaEnv(): Env {
  const db = {
    prepare: () => ({ bind: () => ({ first: async () => ({ r2_key: "media/x/photo.png", mime: "image/png" }) }) }),
  };
  return { ENCRYPTION_KEY: SECRET, DB: db, MEDIA: mediaBucket(BYTES) } as unknown as Env;
}

async function fetchMedia(headers: Record<string, string> = {}, method = "GET") {
  const env = mediaEnv();
  const url = await signedMediaUrl(env, "m1", "https://social0.example.workers.dev");
  return serveMedia(env, new Request(url, { method, headers }), "m1");
}

describe("serveMedia", () => {
  it("answers a plain GET with 200 and the whole file, not 206", async () => {
    const r = await fetchMedia();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-range")).toBeNull();
    expect(r.headers.get("content-length")).toBe("10");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(BYTES);
  });

  it("answers a HEAD with 200 and the size", async () => {
    const r = await fetchMedia({}, "HEAD");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-length")).toBe("10");
  });

  it("serves byte ranges with 206", async () => {
    const r = await fetchMedia({ range: "bytes=2-5" });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(r.headers.get("content-length")).toBe("4");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4, 5]));

    const tail = await fetchMedia({ range: "bytes=-3" });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 7-9/10");
  });

  it("answers 200 with the whole file when R2 ignores an unsatisfiable range", async () => {
    // workerd hands back the whole object (range 0..size) for a Range header it can't satisfy.
    const r = await fetchMedia({ range: "bytes=50-" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-range")).toBeNull();
    expect(r.headers.get("content-length")).toBe("10");
  });

  it("still rejects a forged signature", async () => {
    const env = mediaEnv();
    const r = await serveMedia(env, new Request("https://x.dev/m/m1?e=9999999999999&s=AAAA"), "m1");
    expect(r.status).toBe(403);
  });
});

// ---------- presigned upload URL ----------

class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(_length: number) {
    super();
  }
}

beforeAll(() => vi.stubGlobal("FixedLengthStream", FakeFixedLengthStream));
afterAll(() => vi.unstubAllGlobals());

/** In-memory R2 put that honours `onlyIf: { etagDoesNotMatch: "*" }` (create-only) like the real binding. */
function uploadBucket() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key: string, value: ReadableStream, opts?: { onlyIf?: { etagDoesNotMatch?: string } }) {
      const bytes = new Uint8Array(await new Response(value).arrayBuffer());
      if (opts?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, bytes);
      return { key, size: bytes.length };
    },
  };
}

describe("PUT /v1/media/upload/:token", () => {
  async function put(env: Env, query: string, body: Uint8Array) {
    return v1.request(
      `/media/upload/tok123?${query}`,
      { method: "PUT", headers: { "content-type": "image/png", "content-length": String(body.length) }, body },
      env,
    );
  }

  it("accepts one upload, then refuses to let the same link overwrite it", async () => {
    const bucket = uploadBucket();
    const env = { ENCRYPTION_KEY: SECRET, MEDIA: bucket } as unknown as Env;
    const query = await signUploadKey(env, "media/tok123");

    expect((await put(env, query, new Uint8Array([1, 2, 3]))).status).toBe(200);
    const replay = await put(env, query, new Uint8Array([6, 6, 6, 6]));
    expect(replay.status).toBe(409);
    expect(bucket.objects.get("media/tok123")).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("rejects a link signed for another key", async () => {
    const env = { ENCRYPTION_KEY: SECRET, MEDIA: uploadBucket() } as unknown as Env;
    const query = await signUploadKey(env, "media/other");
    expect((await put(env, query, new Uint8Array([1]))).status).toBe(403);
  });
});

describe("a changed ENCRYPTION_KEY", () => {
  it("still lets the owner open the dashboard, with the unreadable app keys shown as not saved", async () => {
    const { testEnv } = await import("./helpers/env");
    const { api } = await import("../src/routes/api");
    const { setAppCreds } = await import("../src/lib/store");
    const { env } = testEnv();
    await setAppCreds({ ...env, ENCRYPTION_KEY: "the old key" }, "x", { clientId: "i", clientSecret: "s" });
    const cookie = (await sessionCookie(env)).split(";")[0];
    const res = await api.request("/bootstrap", { headers: { cookie } }, env);
    expect(res.status).toBe(200);
    const { platforms } = (await res.json()) as { platforms: { id: string; appConfigured: boolean }[] };
    expect(platforms.find((p) => p.id === "x")!.appConfigured).toBe(false);
  });
});
