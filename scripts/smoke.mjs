#!/usr/bin/env node
// End-to-end smoke test against a running instance (wrangler dev or a deployed Worker).
// Usage: BASE=http://localhost:8787 ADMIN_PASSWORD=... node scripts/smoke.mjs
// With BSKY_IDENTIFIER + BSKY_APP_PASSWORD set, it also connects Bluesky and
// publishes one real post (only point this at a test account).
const BASE = process.env.BASE ?? "http://localhost:8787";
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("Set ADMIN_PASSWORD");

let cookie = "";
async function call(method, path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}), cookie, origin: BASE, ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!res.ok && res.status !== 302) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
}
const ok = (msg) => console.log(`\x1b[32m✓\x1b[0m ${msg}`);

const wrong = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "nope" }) });
if (wrong.status !== 401) throw new Error("wrong password was accepted");
ok("wrong password rejected");
await call("POST", "/api/login", { password: PASSWORD });
ok("logged in");
const boot = await call("GET", "/api/bootstrap");
if (boot.platforms.length !== 7) throw new Error("expected 7 platforms");
ok(`bootstrap: ${boot.platforms.map((p) => p.id).join(", ")}`);

const key = await call("POST", "/api/keys", { name: "smoke" });
const auth = { authorization: `Bearer ${key.key}` };
const me = await (await fetch(`${BASE}/v1/me`, { headers: auth })).json();
if (!me.self_hosted) throw new Error("/v1/me failed");
if ((await fetch(`${BASE}/v1/me`)).status !== 401) throw new Error("/v1 open without a key");
ok("API key works on /v1, and /v1 refuses requests without one");

// Media via the MCP's presign/confirm flow.
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const pre = await (await fetch(`${BASE}/v1/media/presign`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ filename: "dot.png", content_type: "image/png", size_bytes: png.length }) })).json();
const put = await fetch(pre.upload_url, { method: "PUT", headers: { "content-type": "image/png" }, body: png });
if (!put.ok) throw new Error(`upload PUT ${put.status}`);
const conf = await (await fetch(`${BASE}/v1/media/confirm`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ key: pre.key, original_filename: "dot.png", content_type: "image/png", size_bytes: png.length }) })).json();
const served = await fetch(conf.url);
if (!served.ok || (await served.arrayBuffer()).byteLength !== png.length) throw new Error("signed media URL failed");
if ((await fetch(conf.url.replace(/s=[^&]+/, "s=bad"))).status !== 403) throw new Error("unsigned media served");
ok("media presign -> PUT -> confirm -> signed URL (bad signature refused)");

const draft = await call("POST", "/api/posts", { text: "draft from smoke test", mediaIds: [conf.id], accountIds: [], scheduledAt: null, draft: true });
if (draft.status !== "draft") throw new Error("draft not saved");
const list = await (await fetch(`${BASE}/v1/posts?status=draft`, { headers: auth })).json();
if (!list.data.some((p) => p.id === draft.id)) throw new Error("draft missing from /v1/posts");
await call("DELETE", `/api/posts/${draft.id}`);
ok("draft create -> list on /v1 -> delete");

if (process.env.BSKY_IDENTIFIER && process.env.BSKY_APP_PASSWORD) {
  const { accounts } = await call("POST", "/api/platforms/bluesky/connect", {
    values: { identifier: process.env.BSKY_IDENTIFIER, appPassword: process.env.BSKY_APP_PASSWORD },
  });
  ok(`connected Bluesky @${accounts[0].username}`);
  const text = process.env.POST_TEXT ?? `Test post from Social0 for Cloudflare (${new Date().toISOString()})`;
  const when = Date.now() + 20_000;
  const post = await call("POST", "/api/posts", { text, mediaIds: [], accountIds: [accounts[0].id], scheduledAt: when });
  ok(`scheduled for ${new Date(when).toISOString()}`);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const p = await call("GET", `/api/posts/${post.id}`);
    if (p.status === "published") {
      ok(`published: ${p.deliveries[0].url}`);
      process.exit(0);
    }
    if (p.status === "failed") throw new Error(`publish failed: ${p.deliveries[0].error}`);
  }
  throw new Error("timed out waiting for publish");
}
console.log("\nAll smoke checks passed.");
