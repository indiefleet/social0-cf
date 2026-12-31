import { Hono } from "hono";
import type { Env } from "../env";
import { checkPassword, clearCookie, createApiKey, loginSucceeded, sessionCookie, takeLoginAttempt, verifySession } from "../lib/auth";
import { checkUpload, storeUpload } from "../lib/media";
import { createPost, deletePost, disconnectAccount, InputError, listPosts, publishExisting, updatePost } from "../lib/posts";
import {
  accountDTO,
  deleteSetting,
  getAppCreds,
  getMediaRows,
  getPostRow,
  getSetting,
  listAccountRows,
  mediaDTO,
  postDTOs,
  setAppCreds,
  setSetting,
  upsertAccounts,
} from "../lib/store";
import { PLATFORM_ORDER, getPlatform } from "../platforms";
import type { ApiKeyDTO, Bootstrap, CreatePost, PlatformInfo } from "../shared/api";
import { PLATFORM_NOTES } from "../shared/platform-notes";
import { startOAuth } from "./oauth";

export const api = new Hono<{ Bindings: Env }>();

const err = (message: string, status = 400) => Response.json({ error: message }, { status });

api.post("/login", async (c) => {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  // Counted before the password check, so parallel guesses can't outrun the limit.
  if (!takeLoginAttempt(ip)) return err("Too many attempts. Try again in 15 minutes.", 429);
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: "" }));
  if (!(await checkPassword(c.env, password ?? ""))) {
    await new Promise((r) => setTimeout(r, 500));
    return err("Wrong password.", 401);
  }
  loginSucceeded(ip);
  return new Response(null, { status: 204, headers: { "set-cookie": await sessionCookie(c.env) } });
});

api.post("/logout", () => new Response(null, { status: 204, headers: { "set-cookie": clearCookie() } }));

api.get("/session", async (c) => c.json({ authed: await verifySession(c.env, c.req.header("cookie") ?? null) }));

// Everything below needs the admin session.
api.use("*", async (c, next) => {
  if (!(await verifySession(c.env, c.req.header("cookie") ?? null))) return err("Sign in first.", 401);
  // Same-origin only for state-changing calls (cookie is SameSite=Lax; this blocks cross-site form posts too).
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.req.url).origin) return err("Bad origin.", 403);
  }
  await next();
});

async function platformInfos(env: Env, origin: string, counts: Map<string, number>): Promise<PlatformInfo[]> {
  return Promise.all(
    PLATFORM_ORDER.map(async (id) => {
      const p = getPlatform(id)!;
      const creds = p.appFields.length ? await getAppCreds(env, id) : null;
      return {
        id,
        name: p.name,
        connectKind: p.connect.kind,
        appFields: p.appFields,
        credentialFields: p.connect.kind === "credentials" ? p.connect.fields : [],
        callbackUrl: `${origin}/oauth/${id}/callback`,
        appConfigured: p.appFields.length === 0 || !!(creds && p.appFields.every((f) => creds[f.key])),
        accountCount: counts.get(id) ?? 0,
        limits: p.limits,
        docsUrl: PLATFORM_NOTES[id].docsUrl,
      };
    }),
  );
}

api.get("/bootstrap", async (c) => {
  const origin = new URL(c.req.url).origin;
  const rows = await listAccountRows(c.env);
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.platform, (counts.get(r.platform) ?? 0) + 1);
  const [keys, posts, tz] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys"),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE status != 'draft'"),
    c.env.DB.prepare("SELECT value FROM settings WHERE key = 'timezone'"),
  ]);
  const body: Bootstrap = {
    instanceUrl: origin,
    showSocial0Link: c.env.SHOW_SOCIAL0_LINK !== "false",
    timezone: (tz.results[0] as { value: string } | undefined)?.value ?? "UTC",
    platforms: await platformInfos(c.env, origin, counts),
    accounts: rows.map(accountDTO),
    setup: {
      platformsConnected: counts.size,
      apiKeyCreated: (keys.results[0] as { n: number }).n > 0,
      postScheduled: (posts.results[0] as { n: number }).n > 0,
    },
  };
  return c.json(body);
});

api.put("/settings", async (c) => {
  const { timezone } = await c.req.json<{ timezone?: string }>();
  if (timezone) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch {
      return err("Unknown time zone.");
    }
    await setSetting(c.env, "timezone", timezone);
  }
  return c.body(null, 204);
});

api.put("/platforms/:id/app", async (c) => {
  const p = getPlatform(c.req.param("id"));
  if (!p || !p.appFields.length) return err("Unknown platform.", 404);
  const { values } = await c.req.json<{ values: Record<string, string> }>();
  const clean: Record<string, string> = {};
  for (const f of p.appFields) {
    const v = (values?.[f.key] ?? "").trim();
    if (!v && !f.optional) return err(`${f.label} is required.`);
    if (v.length > 500) return err(`${f.label} is too long.`);
    clean[f.key] = v;
  }
  await setAppCreds(c.env, p.id, clean);
  const origin = new URL(c.req.url).origin;
  const counts = new Map((await listAccountRows(c.env)).map((r) => [r.platform, 1]));
  return c.json((await platformInfos(c.env, origin, counts)).find((i) => i.id === p.id));
});

api.delete("/platforms/:id/app", async (c) => {
  const p = getPlatform(c.req.param("id"));
  if (!p) return err("Unknown platform.", 404);
  await deleteSetting(c.env, `app:${p.id}`);
  return c.body(null, 204);
});

api.post("/platforms/:id/connect", async (c) => {
  const p = getPlatform(c.req.param("id"));
  if (!p) return err("Unknown platform.", 404);
  if (p.connect.kind === "oauth") {
    const r = await startOAuth(c.env, p, new URL(c.req.url).origin);
    return "error" in r ? err(r.error) : c.json(r);
  }
  const { values } = await c.req.json<{ values: Record<string, string> }>();
  try {
    const accounts = await upsertAccounts(c.env, p.id, await p.connect.verify(values ?? {}));
    return c.json({ accounts });
  } catch (e) {
    return err(e instanceof Error ? e.message : "Couldn't connect.");
  }
});

api.delete("/accounts/:id", async (c) => {
  await disconnectAccount(c.env, c.req.param("id"));
  return c.body(null, 204);
});

// ---------- posts ----------

const toInt = (v: string | undefined) => (v ? Number(v) || undefined : undefined);

api.get("/posts", async (c) => {
  const { rows } = await listPosts(c.env, {
    status: c.req.query("status"),
    from: toInt(c.req.query("from")),
    to: toInt(c.req.query("to")),
    // "Show more posts" asks for more.
    limit: Math.min(toInt(c.req.query("limit")) || 200, 5000),
  });
  return c.json(await postDTOs(c.env, rows, new URL(c.req.url).origin));
});

api.post("/posts", async (c) => {
  const body = await c.req.json<CreatePost>();
  return c.json(await createPost(c.env, normalize(body), new URL(c.req.url).origin));
});

api.get("/posts/:id", async (c) => {
  const row = await getPostRow(c.env, c.req.param("id"));
  if (!row) return err("Not found.", 404);
  const [dto] = await postDTOs(c.env, [row], new URL(c.req.url).origin);
  const ev = await c.env.DB.prepare("SELECT type, message, created_at FROM events WHERE post_id = ? ORDER BY id").bind(row.id).all<{
    type: string;
    message: string | null;
    created_at: number;
  }>();
  dto.events = ev.results.map((e) => ({ type: e.type, message: e.message, createdAt: e.created_at }));
  return c.json(dto);
});

api.patch("/posts/:id", async (c) => {
  const id = c.req.param("id");
  if (!(await getPostRow(c.env, id))) return err("Not found.", 404);
  const body = await c.req.json<Partial<CreatePost> & { updatedAt?: number }>();
  return c.json(await updatePost(c.env, id, { ...normalizePatch(body), ...(typeof body.updatedAt === "number" ? { updatedAt: body.updatedAt } : {}) }, new URL(c.req.url).origin));
});

api.delete("/posts/:id", async (c) => ((await deletePost(c.env, c.req.param("id"))) ? c.body(null, 204) : err("Not found.", 404)));

api.post("/posts/:id/retry", async (c) =>
  c.json(await publishExisting(c.env, c.req.param("id"), { onlyFailed: true }, new URL(c.req.url).origin)),
);

api.post("/posts/:id/publish", async (c) => {
  const post = await getPostRow(c.env, c.req.param("id"));
  if (!post) return err("Not found.", 404);
  // Re-arming deliveries that are already running could publish twice.
  if (post.status === "publishing") return err("This post is already publishing.", 409);
  return c.json(await publishExisting(c.env, post.id, {}, new URL(c.req.url).origin));
});

// ---------- media ----------

api.post("/media", async (c) => {
  const mime = (c.req.header("content-type") ?? "").split(";")[0].trim();
  const size = Number(c.req.header("content-length"));
  const filename = headerFilename(c.req.header("x-filename"));
  const bad = checkUpload(mime, size);
  if (bad) return err(bad, bad.includes("100 MB") ? 413 : 400);
  const { id } = await storeUpload(c.env, c.req.raw.body!, size, mime, filename);
  const [row] = await getMediaRows(c.env, [id]);
  return c.json(await mediaDTO(c.env, row, new URL(c.req.url).origin));
});

// ---------- API keys ----------

api.get("/keys", async (c) => {
  const r = await c.env.DB.prepare("SELECT id, name, prefix, created_at, last_used_at FROM api_keys ORDER BY created_at DESC").all<{
    id: string;
    name: string;
    prefix: string;
    created_at: number;
    last_used_at: number | null;
  }>();
  const out: ApiKeyDTO[] = r.results.map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.created_at, lastUsedAt: k.last_used_at }));
  return c.json(out);
});

api.post("/keys", async (c) => {
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: "" }));
  return c.json(await createApiKey(c.env, (name ?? "").trim().slice(0, 60) || "API key"));
});

api.delete("/keys/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(c.req.param("id")).run();
  return c.body(null, 204);
});

// Without this an unknown path falls through to the dashboard's HTML.
api.all("*", () => err("Not found.", 404));

api.onError((e) => {
  if (e instanceof InputError) return err(e.message);
  if (e instanceof SyntaxError) return err("Invalid JSON body.");
  console.error(e);
  return err("Something went wrong. Check `wrangler tail` for details.", 500);
});

function scheduledAtOf(v: unknown): number | null {
  if (v == null) return null;
  const t = Number(v);
  if (!Number.isFinite(t) || t <= 0) throw new InputError("scheduledAt must be a time in epoch milliseconds.");
  return t;
}

const options = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalize(b: CreatePost): CreatePost {
  return {
    ...(typeof b.id === "string" && UUID.test(b.id) ? { id: b.id } : {}),
    text: String(b.text ?? ""),
    mediaIds: Array.isArray(b.mediaIds) ? b.mediaIds.map(String) : [],
    accountIds: Array.isArray(b.accountIds) ? b.accountIds.map(String) : [],
    options: options(b.options),
    scheduledAt: scheduledAtOf(b.scheduledAt),
    draft: !!b.draft,
  };
}

/** Like normalize, but keeps "not sent" distinct from "cleared" so a PATCH only changes what it names. */
function normalizePatch(b: Partial<CreatePost>): Partial<CreatePost> {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new InputError("Body must be a JSON object.");
  const full = normalize({ text: "", mediaIds: [], accountIds: [], scheduledAt: null, ...b });
  const out: Partial<CreatePost> = {};
  for (const k of ["text", "mediaIds", "accountIds", "options", "scheduledAt", "draft"] as const) if (k in b) Object.assign(out, { [k]: full[k] });
  return out;
}

/** The SPA percent-encodes x-filename (headers are ASCII-only); other clients may send it raw. */
function headerFilename(raw: string | undefined): string {
  let name = raw ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // Not percent-encoded: keep it as sent.
  }
  return name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "upload";
}

export { normalize, normalizePatch, headerFilename, getSetting };
