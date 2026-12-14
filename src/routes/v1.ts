/**
 * The subset of Social0's public /v1 API that the Social0 CLI (`social0`) and
 * MCP server (`@social0/mcp`) use, so both work against a self-hosted instance
 * by setting SOCIAL0_API_URL. Shapes follow Social0's openapi.json.
 */
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import { verifyApiKey } from "../lib/auth";
import { checkUpload, putStream, signUploadKey, verifyUploadKey } from "../lib/media";
import { createPost, deletePost, InputError, listPosts, publishExisting, updatePost } from "../lib/posts";
import { deliveriesFor, getMediaRows, getPostRow, listAccountRows, mediaDTO, postDTOs, type PostRow } from "../lib/store";
import { newId, sha256 } from "../lib/crypto";
import type { CreatePost, PostDTO } from "../shared/api";
import { cancelDelivery } from "../scheduler/delivery";

type C = Context<{ Bindings: Env }>;
export const v1 = new Hono<{ Bindings: Env }>();

const apiError = (code: string, message: string, status = 400) => Response.json({ error: { code, message } }, { status });
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
/** Social0 calls X "twitter_x" on /v1. */
const toV1Platform = (p: string) => (p === "x" ? "twitter_x" : p);
const fromV1Platform = (p: string) => (p === "twitter_x" || p === "twitter" ? "x" : p);

// Signed upload target from /media/presign: no API key (the MCP PUTs without one), the signature is the auth.
v1.put("/media/upload/:token", async (c) => {
  const key = `media/${c.req.param("token")}`;
  if (!(await verifyUploadKey(c.env, key, c.req.query("e") ?? null, c.req.query("s") ?? null))) return apiError("forbidden", "Upload link expired.", 403);
  const mime = (c.req.header("content-type") ?? "").split(";")[0].trim();
  const size = Number(c.req.header("content-length"));
  const bad = checkUpload(mime, size);
  if (bad) return apiError("invalid_media", bad, size > 0 ? 413 : 400);
  // One upload per link: a replayed link must not swap the file under a confirmed, scheduled post.
  if (!(await putStream(c.env, key, c.req.raw.body!, size, mime, { createOnly: true })))
    return apiError("conflict", "This upload link was already used. Request a new one from /v1/media/presign.", 409);
  return c.body(null, 200);
});

v1.use("*", async (c, next) => {
  if (!(await verifyApiKey(c.env, c.req.header("authorization") ?? null)))
    return apiError("unauthorized", "Missing or invalid API key. Create one in Settings.", 401);
  await next();
});

/** Replays the first response for a repeated Idempotency-Key, so a retried agent call never posts twice. */
async function idempotent(c: C, run: () => Promise<Response>): Promise<Response> {
  const key = c.req.header("idempotency-key");
  if (!key) return run();
  const k = await sha256(`${c.req.method} ${new URL(c.req.url).pathname} ${key}`);
  const hit = await c.env.DB.prepare("SELECT response FROM idempotency WHERE key = ? AND created_at > ?")
    .bind(k, Date.now() - 86_400_000)
    .first<{ response: string }>();
  if (hit) {
    const { status, body } = JSON.parse(hit.response);
    return Response.json(body, { status, headers: { "idempotent-replayed": "true" } });
  }
  const res = await run();
  if (res.ok) {
    const body = await res.clone().json();
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM idempotency WHERE created_at < ?").bind(Date.now() - 86_400_000),
      c.env.DB.prepare("INSERT OR REPLACE INTO idempotency (key, response, created_at) VALUES (?, ?, ?)").bind(
        k,
        JSON.stringify({ status: res.status, body }),
        Date.now(),
      ),
    ]);
  }
  return res;
}

v1.get("/me", (c) =>
  c.json({ id: "self-hosted", email: null, name: "Social0 for Cloudflare", plan: "self-hosted", self_hosted: true, instance_url: new URL(c.req.url).origin }),
);

v1.get("/workspaces", (c) => c.json({ data: [] }));

v1.get("/accounts", async (c) => {
  const rows = await listAccountRows(c.env);
  return c.json({
    data: rows.map((r) => ({
      id: r.id,
      platform: toV1Platform(r.platform),
      username: r.username ?? r.display_name,
      profile_image_url: r.avatar_url,
      is_active: r.status === "active",
      token_expires_at: iso(r.expires_at),
      token_status: r.status === "active" ? "active" : "expired",
      created_at: iso(r.created_at),
    })),
  });
});

v1.post("/accounts/connect", async (c) => {
  const { platform } = await c.req.json<{ platform?: string }>().catch(() => ({ platform: "" }));
  const p = fromV1Platform(platform ?? "");
  const url = `${new URL(c.req.url).origin}/connections?platform=${encodeURIComponent(p)}`;
  return c.json({ url, auth_url: url, message: `Open ${url} in your browser to connect ${platform}.` });
});

v1.delete("/accounts/:id", async (c) => {
  const id = c.req.param("id");
  const open = await c.env.DB.prepare("SELECT id FROM deliveries WHERE account_id = ? AND status IN ('pending','running')").bind(id).all<{ id: string }>();
  for (const d of open.results) await cancelDelivery(c.env, d.id);
  const r = await c.env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id).run();
  return r.meta.changes ? c.body(null, 204) : apiError("not_found", "Account not found.", 404);
});

// ---------- posts ----------

function summary(p: PostDTO) {
  return {
    id: p.id,
    content: p.text,
    status: p.status,
    scheduled_at: iso(p.scheduledAt),
    created_at: iso(p.createdAt),
    updated_at: iso(p.publishedAt ?? p.createdAt),
    media_ids: p.media.map((m) => m.id),
  };
}

function detail(p: PostDTO) {
  const failed = p.deliveries.filter((d) => d.error && d.status === "failed");
  return {
    ...summary(p),
    failure_reason: failed.length ? failed.map((d) => `${toV1Platform(d.platform)}: ${d.error}`).join("; ") : null,
    metadata: p.options,
    platforms: p.deliveries.map((d) => ({
      publication_id: d.id,
      connected_account_id: d.accountId,
      platform: toV1Platform(d.platform),
      status: d.status === "pending" || d.status === "running" ? (p.status === "scheduled" ? "scheduled" : "publishing") : d.status,
      platform_post_id: null as string | null,
      platform_post_url: d.url,
      published_at: d.status === "published" ? iso(p.publishedAt) : null,
      error: d.error,
    })),
  };
}

/** `platforms` may hold account ids or platform names ("twitter_x" = every connected X account). */
async function resolveAccounts(c: C, platforms: unknown): Promise<string[]> {
  if (!Array.isArray(platforms)) return [];
  const rows = await listAccountRows(c.env);
  const out = new Set<string>();
  for (const raw of platforms.map(String)) {
    if (rows.some((r) => r.id === raw)) out.add(raw);
    else {
      const matches = rows.filter((r) => r.platform === fromV1Platform(raw.toLowerCase()));
      if (!matches.length) throw new InputError(`No connected account for "${raw}".`);
      matches.forEach((m) => out.add(m.id));
    }
  }
  return [...out];
}

type V1Body = { content?: string; platforms?: string[]; media?: string[]; platform_options?: Record<string, unknown>; metadata?: Record<string, unknown>; scheduledAt?: string; scheduled_at?: string };

async function toCreate(c: C, b: V1Body, scheduledAt: number | null, draft: boolean): Promise<CreatePost> {
  const opts: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b.platform_options ?? {})) opts[fromV1Platform(k)] = v;
  return {
    text: String(b.content ?? ""),
    mediaIds: Array.isArray(b.media) ? b.media.map(String) : [],
    accountIds: await resolveAccounts(c, b.platforms),
    options: opts,
    scheduledAt,
    draft,
  };
}

function parseWhen(b: V1Body): number {
  const raw = b.scheduledAt ?? b.scheduled_at;
  // shortcut: a time without an offset is read as UTC (the `timezone` field is ignored); agents send ISO with offsets.
  const t = raw ? Date.parse(raw) : NaN;
  if (!Number.isFinite(t)) throw new InputError("scheduledAt must be an ISO 8601 date-time.");
  return t;
}

const origin = (c: C) => new URL(c.req.url).origin;
const one = async (c: C, id: string) => {
  const row = await getPostRow(c.env, id);
  return row ? (await postDTOs(c.env, [row], origin(c)))[0] : null;
};

v1.get("/posts", async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 20, 1), 100);
  const page = Math.max(Number(c.req.query("page")) || 1, 1);
  const platform = c.req.query("platform");
  let accountId = c.req.query("connected_account_id") ?? null;
  if (!accountId && platform) {
    const rows = (await listAccountRows(c.env)).filter((r) => r.platform === fromV1Platform(platform));
    if (rows.length === 1) accountId = rows[0].id;
  }
  const { rows, total } = await listPosts(c.env, { status: c.req.query("status"), accountId, limit, offset: (page - 1) * limit });
  const search = c.req.query("search")?.toLowerCase();
  const filtered: PostRow[] = search ? rows.filter((r) => r.text.toLowerCase().includes(search)) : rows;
  const data = (await postDTOs(c.env, filtered, origin(c))).map(summary);
  return c.json({ data, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } });
});

v1.post("/posts", (c) =>
  idempotent(c, async () => {
    const b = await c.req.json<V1Body>();
    const p = await createPost(c.env, await toCreate(c, b, null, true), origin(c));
    return c.json(detail(p), 201);
  }),
);

v1.get("/posts/:id", async (c) => {
  const p = await one(c, c.req.param("id"));
  return p ? c.json(detail(p)) : apiError("not_found", "Post not found.", 404);
});

v1.patch("/posts/:id", async (c) => {
  const b = await c.req.json<V1Body>();
  const patch: Partial<CreatePost> = {};
  if (b.content !== undefined) patch.text = String(b.content);
  if (b.media !== undefined) patch.mediaIds = b.media.map(String);
  if (b.platforms !== undefined) patch.accountIds = await resolveAccounts(c, b.platforms);
  if (b.platform_options !== undefined) patch.options = (await toCreate(c, { platform_options: b.platform_options }, null, true)).options;
  return c.json(detail(await updatePost(c.env, c.req.param("id"), patch, origin(c))));
});

v1.delete("/posts/:id", async (c) => ((await deletePost(c.env, c.req.param("id"))) ? c.body(null, 204) : apiError("not_found", "Post not found.", 404)));

v1.get("/posts/:id/events", async (c) => {
  const r = await c.env.DB.prepare("SELECT type, message, created_at FROM events WHERE post_id = ? ORDER BY id").bind(c.req.param("id")).all<{
    type: string;
    message: string | null;
    created_at: number;
  }>();
  return c.json({ data: r.results.map((e) => ({ type: e.type, message: e.message, created_at: iso(e.created_at) })) });
});

const publishResult = (c: C, p: PostDTO) => ({
  post_id: p.id,
  tracking_id: p.id,
  status: p.status === "scheduled" ? "scheduled" : "queued",
  stream_url: `${origin(c)}/v1/jobs/${p.id}`,
});

v1.post("/posts/:id/publish", (c) =>
  idempotent(c, async () => c.json(publishResult(c, await publishExisting(c.env, c.req.param("id"), {}, origin(c))), 202)),
);

v1.post("/posts/:id/schedule", async (c) => {
  const at = parseWhen(await c.req.json<V1Body>());
  const post = await getPostRow(c.env, c.req.param("id"));
  if (!post) return apiError("not_found", "Post not found.", 404);
  const p =
    post.status === "scheduled"
      ? await updatePost(c.env, post.id, { scheduledAt: at, draft: false }, origin(c))
      : await publishExisting(c.env, post.id, { at }, origin(c));
  return c.json({ post_id: p.id, scheduled_at: iso(p.scheduledAt), status: "scheduled" });
});

v1.post("/posts/publish", (c) =>
  idempotent(c, async () => {
    const p = await createPost(c.env, await toCreate(c, await c.req.json<V1Body>(), null, false), origin(c));
    return c.json(publishResult(c, p), 202);
  }),
);

v1.post("/posts/schedule", (c) =>
  idempotent(c, async () => {
    const b = await c.req.json<V1Body>();
    const p = await createPost(c.env, await toCreate(c, b, parseWhen(b), false), origin(c));
    return c.json({ post_id: p.id, scheduled_at: iso(p.scheduledAt), status: "scheduled" }, 201);
  }),
);

v1.post("/posts/bulk-delete", async (c) => {
  const { ids } = await c.req.json<{ ids?: string[] }>();
  let deleted = 0;
  for (const id of (ids ?? []).slice(0, 100)) if (await deletePost(c.env, String(id))) deleted++;
  return c.json({ deleted });
});

async function copyOf(c: C, id: string, publish: boolean) {
  const src = await getPostRow(c.env, id);
  if (!src) throw new InputError("Post not found.");
  const dels = await deliveriesFor(c.env, [id]);
  return createPost(
    c.env,
    { text: src.text, mediaIds: JSON.parse(src.media_ids), accountIds: [...new Set(dels.map((d) => d.account_id))], options: JSON.parse(src.options), scheduledAt: null, draft: !publish },
    origin(c),
  );
}

v1.post("/posts/:id/duplicate", (c) => idempotent(c, async () => c.json(detail(await copyOf(c, c.req.param("id"), false)), 201)));
v1.post("/posts/:id/post-again", (c) => idempotent(c, async () => c.json(publishResult(c, await copyOf(c, c.req.param("id"), true)), 202)));

const notHere = () => apiError("not_available", "Auto-plug and auto-repost are hosted Social0 features (social0.app).", 501);
for (const path of ["/posts/:id/auto-plug", "/posts/:id/auto-repost"]) {
  v1.put(path, notHere);
  v1.delete(path, notHere);
}

v1.get("/jobs/:id", async (c) => {
  const p = await one(c, c.req.param("id"));
  if (!p) return apiError("not_found", "Job not found.", 404);
  const done = p.deliveries.filter((d) => d.status === "published").length;
  const failed = p.deliveries.filter((d) => d.status === "failed");
  const status = { draft: "queued", scheduled: "queued", publishing: "processing", published: "completed", partial: "partial", failed: "failed" }[p.status];
  return c.json({
    tracking_id: p.id,
    post_id: p.id,
    status,
    total: p.deliveries.length,
    completed: done,
    failed: failed.length,
    platform_statuses: p.deliveries.map((d) => ({
      platform: toV1Platform(d.platform),
      connected_account_id: d.accountId,
      phase: d.status,
      message: d.url,
      error: d.error,
    })),
    errors: failed.map((d) => ({ platform: toV1Platform(d.platform), connected_account_id: d.accountId, message: d.error ?? "Failed" })),
    failure_reason: failed.map((d) => d.error).join("; ") || null,
    created_at: iso(p.createdAt),
    completed_at: status === "completed" || status === "failed" || status === "partial" ? iso(p.publishedAt ?? Date.now()) : null,
  });
});

// ---------- media ----------

v1.post("/media/presign", async (c) => {
  const b = await c.req.json<{ filename?: string; content_type?: string; size_bytes?: number }>();
  const bad = checkUpload(String(b.content_type ?? ""), Number(b.size_bytes));
  if (bad) return apiError("invalid_media", bad, 400);
  const token = newId();
  const key = `media/${token}`;
  return c.json({ upload_url: `${origin(c)}/v1/media/upload/${token}?${await signUploadKey(c.env, key)}`, key, storage_filename: token });
});

v1.post("/media/confirm", async (c) => {
  const b = await c.req.json<{ key?: string; original_filename?: string; content_type?: string; size_bytes?: number }>();
  const key = String(b.key ?? "");
  if (!key.startsWith("media/")) return apiError("invalid_media", "Unknown upload key.");
  const head = await c.env.MEDIA.head(key);
  if (!head) return apiError("invalid_media", "Upload not found. PUT the file to upload_url first.");
  const id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO media (id, r2_key, filename, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, key, String(b.original_filename ?? "upload").slice(0, 200), head.httpMetadata?.contentType ?? String(b.content_type), head.size, Date.now())
    .run();
  const [row] = await getMediaRows(c.env, [id]);
  const dto = await mediaDTO(c.env, row, origin(c));
  return c.json({ id, url: dto.url }, 201);
});

v1.get("/media/:id", async (c) => {
  const [row] = await getMediaRows(c.env, [c.req.param("id")]);
  if (!row) return apiError("not_found", "Media not found.", 404);
  const dto = await mediaDTO(c.env, row, origin(c));
  return c.json({ id: dto.id, filename: dto.filename, content_type: dto.mime, size_bytes: dto.size, url: dto.url });
});

v1.notFound(() => apiError("not_available", "This endpoint isn't part of Social0 for Cloudflare. Analytics, inbox, webhooks and teams are hosted-only (social0.app).", 404));

v1.onError((e) => {
  if (e instanceof InputError) return apiError("validation_error", e.message);
  if (e instanceof SyntaxError) return apiError("validation_error", "Invalid JSON body.");
  console.error(e);
  return apiError("internal_error", "Something went wrong.", 500);
});
