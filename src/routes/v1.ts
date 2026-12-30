/**
 * The subset of Social0's public /v1 API that the Social0 CLI (`social0`) and
 * MCP server (`@social0/mcp`) use, so both work against a self-hosted instance
 * by setting SOCIAL0_API_URL. Shapes follow Social0's openapi.json and what
 * those two clients read; keep them in step when either changes.
 */
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import { verifyApiKey } from "../lib/auth";
import { checkUpload, putStream, signUploadKey, verifyUploadKey } from "../lib/media";
import { armMissing, createPost, deletePosts, disconnectAccount, InputError, listPosts, publishExisting, updatePost } from "../lib/posts";
import { deliveriesFor, getMediaRows, getPostRow, getSetting, listAccountRows, mediaDTO, postDTOs, selectIn, type PostRow } from "../lib/store";
import { newId, sha256 } from "../lib/crypto";
import { PLATFORM_ORDER, getPlatform } from "../platforms";
import type { CreatePost, DeliveryDTO, PostDTO } from "../shared/api";
import { isValidTimeZone, parseScheduleTime } from "../shared/time";

type C = Context<{ Bindings: Env }>;
export const v1 = new Hono<{ Bindings: Env }>();

const DAY_MS = 86_400_000;
const apiError = (code: string, message: string, status = 400) => Response.json({ error: { code, message } }, { status });
const notFound = (what: string) => apiError("not_found", `${what} not found.`, 404);
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
/** Social0 calls X "twitter_x" on /v1. */
const toV1Platform = (p: string) => (p === "x" ? "twitter_x" : p);
const fromV1Platform = (p: string) => {
  const k = p.trim().toLowerCase();
  return k === "twitter_x" || k === "twitter" ? "x" : k === "bsky" ? "bluesky" : k;
};
const origin = (c: C) => new URL(c.req.url).origin;

// Signed upload target from /media/presign: no API key (the CLI and MCP PUT without one), the signature is the auth.
v1.put("/media/upload/:token", async (c) => {
  const key = `media/${c.req.param("token")}`;
  if (!(await verifyUploadKey(c.env, key, c.req.query("e") ?? null, c.req.query("s") ?? null))) return apiError("forbidden", "Upload link expired.", 403);
  const mime = (c.req.header("content-type") ?? "").split(";")[0].trim();
  const size = Number(c.req.header("content-length"));
  const bad = checkUpload(mime, size);
  if (bad) return apiError("invalid_media", bad, size > 0 ? 413 : 400);
  if (!c.req.raw.body) return apiError("invalid_media", "Empty upload.");
  // One upload per link: a replayed link must not swap the file under a confirmed, scheduled post.
  if (!(await putStream(c.env, key, c.req.raw.body, size, mime, { createOnly: true })))
    return apiError("conflict", "This upload link was already used. Request a new one from /v1/media/presign.", 409);
  return c.body(null, 200);
});

v1.use("*", async (c, next) => {
  if (!(await verifyApiKey(c.env, c.req.header("authorization") ?? null)))
    return apiError("unauthorized", "Missing or invalid API key. Create one in Settings.", 401);
  await next();
});

// ---------- idempotency ----------

const PENDING = "pending";
/** A claim whose request never finished (isolate died) stops blocking retries after this long. */
const PENDING_TTL_MS = 5 * 60_000;

/** JSON with object keys sorted at every depth, so key order doesn't make two requests differ. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]));
}

async function bodyFingerprint(c: C): Promise<string> {
  const text = await c.req.text();
  try {
    return await sha256(JSON.stringify(canonical(JSON.parse(text))));
  } catch {
    return sha256(text);
  }
}

/** A replayed publish that has since failed says so, as Social0 does. It is never run again: accounts that got the post would get it twice. */
async function noteFailedJob(c: C, status: number, body: unknown): Promise<unknown> {
  const id = (body as { tracking_id?: unknown } | null)?.tracking_id;
  if (status !== 202 || typeof id !== "string") return body;
  const post = await getPostRow(c.env, id);
  if (post?.status !== "failed" && post?.status !== "partial") return body;
  return {
    ...(body as object),
    job_status: post.status,
    message:
      `This is the stored response for this Idempotency-Key: nothing was sent again. The publish has since ${post.status === "partial" ? "partly " : ""}failed. ` +
      `See GET /v1/jobs/${id} for the accounts that failed. To send it again to those only, POST /v1/posts/${id}/publish with a new Idempotency-Key.`,
  };
}

/**
 * Replays the first successful response for a repeated Idempotency-Key, so a retried
 * agent call never posts twice. The key is claimed before the work runs, so two
 * concurrent requests with one key cannot both publish: the second gets 409. A key that
 * comes back with another body is refused: replaying would report a post that was never made.
 *
 * `run` hands `savePost` to createPost, which records the post's id in the transaction that saves
 * the post: if anything fails after that, a retry answers with `respond` for that post.
 */
async function idempotent(
  c: C,
  run: (savePost?: (postId: string) => D1PreparedStatement) => Promise<Response>,
  respond?: (p: PostDTO) => Response,
): Promise<Response> {
  const raw = c.req.header("idempotency-key");
  if (!raw) return run();
  if (raw.length > 255) return apiError("validation_error", "Idempotency-Key must be at most 255 characters.");
  const db = c.env.DB;
  const fingerprint = await bodyFingerprint(c);
  const k = await sha256(`${c.req.method} ${new URL(c.req.url).pathname} ${raw}`);
  const now = Date.now();
  await db
    .prepare("DELETE FROM idempotency WHERE key = ? AND (created_at < ? OR (response = ? AND created_at < ?))")
    .bind(k, now - DAY_MS, PENDING, now - PENDING_TTL_MS)
    .run();
  const claim = await db.prepare("INSERT OR IGNORE INTO idempotency (key, response, created_at) VALUES (?, ?, ?)").bind(k, PENDING, now).run();
  if (!claim.meta.changes) {
    const hit = await db.prepare("SELECT response FROM idempotency WHERE key = ?").bind(k).first<{ response: string }>();
    if (!hit || hit.response === PENDING)
      return apiError("idempotency_conflict", "A request with this Idempotency-Key is still running. Retry in a few seconds.", 409);
    const { status, body, postId, fingerprint: first } = JSON.parse(hit.response) as { status: number; body: unknown; postId?: string; fingerprint?: string };
    if (first && first !== fingerprint)
      return apiError("idempotency_key_reused", "This Idempotency-Key was already used with a different request body. Use a new key for a new request.", 422);
    // A draft or scheduled post that was deleted since: answering with it would report a post that doesn't exist.
    const ids = body as { id?: string; post_id?: string } | undefined;
    const madeId = postId ?? (status === 201 ? (ids?.post_id ?? ids?.id) : undefined);
    const made = madeId ? await one(c, madeId) : null;
    if (madeId && !made) {
      await db.prepare("DELETE FROM idempotency WHERE key = ? AND response = ?").bind(k, hit.response).run();
      return idempotent(c, run, respond);
    }
    if (postId && made && respond) {
      await armMissing(c.env, made);
      const res = respond(made);
      return Response.json(await noteFailedJob(c, res.status, await res.json()), { status: res.status, headers: { "idempotent-replayed": "true" } });
    }
    return Response.json(await noteFailedJob(c, status, body), { status, headers: { "idempotent-replayed": "true" } });
  }

  const release = () => db.prepare("DELETE FROM idempotency WHERE key = ? AND response = ?").bind(k, PENDING).run();
  let res: Response;
  try {
    res = await run((postId) => db.prepare("UPDATE idempotency SET response = ? WHERE key = ?").bind(JSON.stringify({ postId, fingerprint }), k));
  } catch (e) {
    await release();
    throw e;
  }
  if (!res.ok) {
    await release();
    return res;
  }
  const body = await res.clone().json();
  try {
    await db.batch([
      db.prepare("DELETE FROM idempotency WHERE created_at < ?").bind(now - DAY_MS),
      db.prepare("UPDATE idempotency SET response = ?, created_at = ? WHERE key = ?").bind(JSON.stringify({ status: res.status, body, fingerprint }), now, k),
    ]);
  } catch (e) {
    // The post is made: an error here would make the client send it again.
    console.error("Couldn't store the response for an Idempotency-Key", e);
  }
  return res;
}

// ---------- account ----------

const accountTimezone = async (env: Env) => (await getSetting(env, "timezone")) ?? "UTC";

v1.get("/me", async (c) =>
  c.json({
    id: "self-hosted",
    email: null,
    name: "Social0 for Cloudflare",
    image: null,
    plan: "self-hosted",
    timezone: await accountTimezone(c.env),
    created_at: null,
    api_key: null,
    self_hosted: true,
    instance_url: origin(c),
  }),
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
  const { platform } = await c.req.json<{ platform?: unknown }>().catch(() => ({ platform: undefined }));
  const p = getPlatform(fromV1Platform(String(platform ?? "")));
  if (!p) return apiError("validation_error", `Unknown platform. Use one of: ${PLATFORM_ORDER.map(toV1Platform).join(", ")}.`);
  // Connecting needs this instance's own developer app keys, so it happens in the dashboard drawer.
  const url = `${origin(c)}/connections?platform=${p.id}`;
  return c.json({
    authorization_url: url,
    url,
    auth_url: url,
    message: `Open ${url} in your browser to connect ${p.name}.`,
  });
});

v1.delete("/accounts/:id", async (c) => ((await disconnectAccount(c.env, c.req.param("id"))) ? c.body(null, 204) : notFound("Account")));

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

function publicationStatus(p: PostDTO, d: DeliveryDTO): string {
  if (d.status === "published" || d.status === "failed") return d.status;
  if (p.status === "draft" || p.status === "scheduled") return p.status;
  return "publishing";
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
      status: publicationStatus(p, d),
      platform_post_id: null as string | null,
      platform_post_url: d.url,
      published_at: d.status === "published" ? iso(p.publishedAt) : null,
      error: d.error,
    })),
  };
}

function stringArray(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new InputError(`${field} must be an array of strings.`);
  return v as string[];
}

/** `platforms` may hold account ids or platform names ("twitter_x" = every connected X account). */
async function resolveAccounts(c: C, platforms: string[]): Promise<string[]> {
  if (!platforms.length) return [];
  const rows = await listAccountRows(c.env);
  const out = new Set<string>();
  for (const raw of platforms) {
    const byId = rows.find((r) => r.id === raw || r.id === raw.toLowerCase());
    if (byId) {
      out.add(byId.id);
      continue;
    }
    const matches = rows.filter((r) => r.platform === fromV1Platform(raw));
    if (!matches.length) throw new InputError(`No connected account for "${raw}".`);
    matches.forEach((m) => out.add(m.id));
  }
  return [...out];
}

type V1Body = {
  content?: unknown;
  platforms?: unknown;
  media?: unknown;
  platform_options?: unknown;
  scheduledAt?: unknown;
  scheduled_at?: unknown;
  timezone?: unknown;
};

async function readBody(c: C): Promise<V1Body> {
  const b = await c.req.json<unknown>();
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new InputError("Body must be a JSON object.");
  // Social0's API documents `accounts` as another name for `platforms`.
  const { accounts, ...body } = b as V1Body & { accounts?: unknown };
  return { ...body, platforms: body.platforms ?? accounts };
}

type Options = Record<string, unknown>;
const TIKTOK_PRIVACY: Record<string, string> = {
  PUBLIC: "PUBLIC_TO_EVERYONE",
  EVERYONE: "PUBLIC_TO_EVERYONE",
  FRIENDS: "MUTUAL_FOLLOW_FRIENDS",
  FOLLOWERS: "FOLLOWER_OF_CREATOR",
  PRIVATE: "SELF_ONLY",
  ONLY_ME: "SELF_ONLY",
};
const tiktokPrivacyName = (v: unknown) => (typeof v === "string" ? (TIKTOK_PRIVACY[v.trim().toUpperCase()] ?? v.trim()) : v);
const names = (v: unknown) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v);
const not = (v: unknown) => (typeof v === "boolean" ? !v : undefined);

/** Social0's documented option names -> the ones the publishers here read, each with an optional conversion. */
const OPTION_NAMES: Record<string, Record<string, [name: string, convert?: (v: unknown) => unknown]>> = {
  tiktok: {
    privacy: ["privacy", tiktokPrivacyName],
    privacyLevel: ["privacy", tiktokPrivacyName],
    privacy_level: ["privacy", tiktokPrivacyName],
    video_title: ["title"],
    videoTitle: ["title"],
    disable_comment: ["disableComment"],
    disable_duet: ["disableDuet"],
    disable_stitch: ["disableStitch"],
    allow_comments: ["disableComment", not],
    allowComments: ["disableComment", not],
    allow_duet: ["disableDuet", not],
    allowDuet: ["disableDuet", not],
    allow_stitch: ["disableStitch", not],
    allowStitch: ["disableStitch", not],
  },
  instagram: {
    cover_image_url: ["coverImageUrl"],
    cover_url: ["coverImageUrl"],
    coverUrl: ["coverImageUrl"],
    trial_reel: ["isTrialReel"],
    trialReel: ["isTrialReel"],
    first_comment: ["firstComment"],
    collaborators: ["collaborators", names],
  },
};

const X_LABELS = ["madeWithAi", "made_with_ai", "is_ai_generated", "ai_generated", "paidPartnership", "paid_partnership"];
const TIKTOK_LABELS = [
  ...["mark_ai_generated", "markAiGenerated", "is_ai_generated", "isAiGenerated"],
  ...["brand_organic", "brandOrganic", "your_brand", "yourBrand", "brand_content", "brandContent", "paid_partnership", "paidPartnership"],
  ...["brand_content_toggle", "brandContentToggle", "commercial_disclosure", "commercialDisclosure", "disclose_commercial_content"],
];

/** Options that decide what gets published and that this edition can't do: ignoring them would post something else. */
function unsupportedOption(platform: string, o: Options): string | null {
  for (const k of ["content", "caption", "media", "media_ids", "mediaIds", "accounts"])
    if (o[k] !== undefined) return `platform_options.${platform}.${k} isn't supported here: a post goes out with the same text and media everywhere. Create one post per version instead.`;
  if (platform === "tiktok" && (o.draft === true || o.post_as_draft === true || o.postAsDraft === true))
    return "Sending a video to TikTok as a draft isn't supported here.";
  // Labels and limits a reader relies on: an ad or AI label must not go missing without a word.
  const labels = platform === "x" ? X_LABELS : platform === "tiktok" ? TIKTOK_LABELS : [];
  const label = labels.find((k) => o[k] === true);
  if (label) return `platform_options.${platform}.${label} isn't supported here, and the post would go out without that label. Post it from ${platform === "x" ? "X" : "TikTok"} instead.`;
  const replies = o.reply_settings ?? o.replySettings ?? o.who_can_reply;
  if (platform === "x" && replies !== undefined && replies !== "everyone") return "Limiting who can reply on X isn't supported here.";
  if (platform === "instagram" && (o.story === true || o.is_story === true || o.isStory === true)) return "Instagram stories aren't supported here.";
  return null;
}

function platformOptions(v: unknown): Options {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new InputError("platform_options must be an object.");
  const opts: Options = {};
  for (const [k, val] of Object.entries(v)) {
    const platform = fromV1Platform(k);
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      opts[platform] = val;
      continue;
    }
    const refused = unsupportedOption(platform, val as Options);
    if (refused) throw new InputError(refused);
    const out: Options = {};
    for (const [name, value] of Object.entries(val)) {
      const known = Object.hasOwn(OPTION_NAMES, platform) && Object.hasOwn(OPTION_NAMES[platform], name) ? OPTION_NAMES[platform][name] : null;
      const converted = known?.[1] ? known[1](value) : value;
      if (converted !== undefined) out[known?.[0] ?? name] = converted;
    }
    opts[platform] = out;
  }
  return opts;
}

async function toCreate(c: C, b: V1Body, scheduledAt: number | null, draft: boolean): Promise<CreatePost> {
  if (b.content !== undefined && typeof b.content !== "string") throw new InputError("content must be a string.");
  return {
    text: (b.content as string | undefined) ?? "",
    mediaIds: (stringArray(b.media, "media") ?? []).map((id) => id.toLowerCase()),
    accountIds: await resolveAccounts(c, stringArray(b.platforms, "platforms") ?? []),
    options: platformOptions(b.platform_options),
    scheduledAt,
    draft,
  };
}

/**
 * Reads `scheduledAt` like Social0 does: an ISO time with `Z` or an offset is exact;
 * a wall-clock time (no offset, or the CLI's `+default`) is read in `timezone`, or
 * in the timezone set in Settings when that is absent or "default".
 */
async function parseWhen(c: C, b: V1Body): Promise<number> {
  const raw = b.scheduledAt ?? b.scheduled_at;
  if (typeof raw !== "string" || !raw.trim()) throw new InputError("scheduledAt is required (ISO 8601 date-time).");
  let zone = await accountTimezone(c.env);
  if (typeof b.timezone === "string" && b.timezone && b.timezone !== "default") {
    if (!isValidTimeZone(b.timezone)) throw new InputError(`Unknown timezone "${b.timezone}". Use an IANA name such as Europe/Berlin.`);
    zone = b.timezone;
  }
  const t = parseScheduleTime(raw, zone);
  if (!Number.isFinite(t)) throw new InputError(`scheduledAt "${raw}" is not a valid ISO 8601 date-time.`);
  return t;
}

const one = async (c: C, id: string) => {
  const row = await getPostRow(c.env, id);
  return row ? (await postDTOs(c.env, [row], origin(c)))[0] : null;
};

v1.get("/posts", async (c) => {
  const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 20, 1), 100);
  const page = Math.max(Math.trunc(Number(c.req.query("page"))) || 1, 1);
  const platform = c.req.query("platform");
  const { rows, total } = await listPosts(c.env, {
    status: c.req.query("status"),
    accountId: c.req.query("connected_account_id") || null,
    platform: platform ? fromV1Platform(platform) : null,
    search: c.req.query("search")?.trim() || null,
    limit,
    offset: (page - 1) * limit,
  });
  const data = (await postDTOs(c.env, rows, origin(c))).map(summary);
  return c.json({ data, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } });
});

const drafted = (c: C, p: PostDTO) => c.json(detail(p), 201);
const scheduled = (c: C, p: PostDTO) => c.json({ post_id: p.id, scheduled_at: iso(p.scheduledAt), status: "scheduled" }, 201);

v1.post("/posts", (c) =>
  idempotent(c, async (save) => drafted(c, await createPost(c.env, await toCreate(c, await readBody(c), null, true), origin(c), save)), (p) => drafted(c, p)),
);

v1.get("/posts/:id", async (c) => {
  const p = await one(c, c.req.param("id"));
  return p ? c.json(detail(p)) : notFound("Post");
});

v1.patch("/posts/:id", async (c) => {
  const id = c.req.param("id");
  const post = await getPostRow(c.env, id);
  if (!post) return notFound("Post");
  const b = await readBody(c);
  const patch: Partial<CreatePost> = {};
  if (b.content !== undefined) {
    if (typeof b.content !== "string") throw new InputError("content must be a string.");
    patch.text = b.content;
  }
  const media = stringArray(b.media, "media");
  if (media) patch.mediaIds = media.map((m) => m.toLowerCase());
  const platforms = stringArray(b.platforms, "platforms");
  if (platforms) patch.accountIds = await resolveAccounts(c, platforms);
  if (b.platform_options !== undefined) {
    // Added to what is set, as on Social0: a new title must not reset the privacy.
    const old = JSON.parse(post.options || "{}") as Options;
    // Posts saved by an older version hold the privacy under its other name, which is read first.
    const tiktok = old.tiktok as Options | undefined;
    if (tiktok?.privacyLevel) old.tiktok = { ...tiktok, privacy: tiktok.privacyLevel, privacyLevel: undefined };
    const added = Object.entries(platformOptions(b.platform_options)).map(([p, o]) => [p, { ...(old[p] as object | undefined), ...(o as object | undefined) }]);
    patch.options = { ...old, ...Object.fromEntries(added) };
  }
  return c.json(detail(await updatePost(c.env, id, { ...patch, updatedAt: post.updated_at }, origin(c))));
});

/** Social0's rule, which the CLI and MCP state: a post that is live or going out is not deleted through the API. */
const NOT_DELETABLE = "Only draft, scheduled or failed posts can be deleted. Posts that are live or publishing can only be removed from the dashboard.";

v1.delete("/posts/:id", async (c) => {
  const id = c.req.param("id");
  if ((await deletePosts(c.env, [id], { unpublishedOnly: true })).length) return c.body(null, 204);
  return (await getPostRow(c.env, id)) ? apiError("validation_error", NOT_DELETABLE) : notFound("Post");
});

/** Events in the shape `social0 post events` prints: phase, platform, message per step. */
v1.get("/posts/:id/events", async (c) => {
  const id = c.req.param("id");
  if (!(await getPostRow(c.env, id))) return notFound("Post");
  const r = await c.env.DB.prepare(
    "SELECT e.id, e.type, e.message, e.created_at, d.platform FROM events e LEFT JOIN deliveries d ON d.id = e.delivery_id WHERE e.post_id = ? ORDER BY e.id",
  )
    .bind(id)
    .all<{ id: number; type: string; message: string | null; created_at: number; platform: string | null }>();
  return c.json({
    postId: id,
    events: r.results.map((e) => ({
      id: String(e.id),
      phase: e.type,
      platform: e.platform ? toV1Platform(e.platform) : null,
      message: e.message,
      created_at: iso(e.created_at),
    })),
  });
});

function accepted(c: C, p: PostDTO) {
  const jobUrl = `${origin(c)}/v1/jobs/${p.id}`;
  return c.json({ post_id: p.id, tracking_id: p.id, status: p.status === "scheduled" ? "scheduled" : "queued", stream_url: jobUrl }, 202, {
    location: `/v1/jobs/${p.id}`,
  });
}

const alreadyPublishing = () => apiError("conflict", "This post is publishing right now. Check it with GET /v1/jobs/{id}.", 409);

v1.post("/posts/:id/publish", (c) =>
  idempotent(c, async () => {
    const post = await getPostRow(c.env, c.req.param("id"));
    if (!post) return notFound("Post");
    if (post.status === "publishing") return alreadyPublishing();
    return accepted(c, await publishExisting(c.env, post.id, {}, origin(c)));
  }),
);

v1.post("/posts/:id/schedule", async (c) => {
  const post = await getPostRow(c.env, c.req.param("id"));
  if (!post) return notFound("Post");
  if (post.status === "publishing") return alreadyPublishing();
  if (post.status === "published") return apiError("validation_error", "This post is already published. Use post-again to publish it again.");
  const at = await parseWhen(c, await readBody(c));
  const p =
    post.status === "scheduled"
      ? await updatePost(c.env, post.id, { scheduledAt: at, draft: false }, origin(c))
      : await publishExisting(c.env, post.id, { at }, origin(c));
  return c.json({ post_id: p.id, scheduled_at: iso(p.scheduledAt), status: "scheduled" });
});

v1.post("/posts/publish", (c) =>
  idempotent(c, async (save) => accepted(c, await createPost(c.env, await toCreate(c, await readBody(c), null, false), origin(c), save)), (p) => accepted(c, p)),
);

v1.post("/posts/schedule", (c) =>
  idempotent(
    c,
    async (save) => {
      const b = await readBody(c);
      const at = await parseWhen(c, b);
      return scheduled(c, await createPost(c.env, await toCreate(c, b, at, false), origin(c), save));
    },
    (p) => scheduled(c, p),
  ),
);

/** Same shape as Social0: ids deleted, and the ones that could not be with why. */
v1.post("/posts/bulk-delete", async (c) => {
  const b = await readBody(c);
  const ids = stringArray((b as { ids?: unknown }).ids, "ids") ?? [];
  if (!ids.length) throw new InputError("ids must list at least one post id.");
  if (ids.length > 100) throw new InputError("Delete at most 100 posts per call.");
  const unique = [...new Set(ids)];
  const deleted = await deletePosts(c.env, unique, { unpublishedOnly: true });
  const left = unique.filter((id) => !deleted.includes(id));
  const kept = new Set((await selectIn<{ id: string }>(c.env, (q) => `SELECT id FROM posts WHERE id IN (${q})`, left)).map((r) => r.id));
  return c.json({ deleted, failed: left.map((id) => ({ id, error: kept.has(id) ? NOT_DELETABLE : "Post not found." })) });
});

/** A new post with the same content and the accounts that are still connected. */
async function copyOf(c: C, src: PostRow, publish: boolean, save?: (postId: string) => D1PreparedStatement) {
  const connected = new Set((await listAccountRows(c.env)).map((r) => r.id));
  const dels = await deliveriesFor(c.env, [src.id]);
  return createPost(
    c.env,
    {
      text: src.text,
      mediaIds: JSON.parse(src.media_ids),
      accountIds: [...new Set(dels.map((d) => d.account_id))].filter((id) => connected.has(id)),
      options: JSON.parse(src.options),
      scheduledAt: null,
      draft: !publish,
    },
    origin(c),
    save,
  );
}

v1.post("/posts/:id/duplicate", (c) =>
  idempotent(
    c,
    async (save) => {
      const src = await getPostRow(c.env, c.req.param("id"));
      return src ? drafted(c, await copyOf(c, src, false, save)) : notFound("Post");
    },
    (p) => drafted(c, p),
  ),
);

v1.post("/posts/:id/post-again", (c) =>
  idempotent(
    c,
    async (save) => {
      const src = await getPostRow(c.env, c.req.param("id"));
      return src ? accepted(c, await copyOf(c, src, true, save)) : notFound("Post");
    },
    (p) => accepted(c, p),
  ),
);

const notHere = () => apiError("not_available", "Auto-plug and auto-repost are hosted Social0 features (social0.app).", 501);
for (const path of ["/posts/:id/auto-plug", "/posts/:id/auto-repost"]) {
  v1.put(path, notHere);
  v1.delete(path, notHere);
}

// ---------- jobs ----------

/** Delivery status -> the job phases the CLI and MCP render (platform_success / platform_failed). */
const PHASE: Record<DeliveryDTO["status"], string> = {
  pending: "queued",
  running: "platform_publishing",
  published: "platform_success",
  failed: "platform_failed",
};
const JOB_STATUS: Record<PostDTO["status"], string> = {
  draft: "queued",
  scheduled: "queued",
  publishing: "processing",
  published: "completed",
  partial: "partial",
  failed: "failed",
};

v1.get("/jobs/:id", async (c) => {
  const p = await one(c, c.req.param("id"));
  if (!p) return notFound("Job");
  const failed = p.deliveries.filter((d) => d.status === "failed");
  const status = JOB_STATUS[p.status];
  const done = status === "completed" || status === "failed" || status === "partial";
  return c.json({
    tracking_id: p.id,
    post_id: p.id,
    status,
    total: p.deliveries.length,
    completed: p.deliveries.filter((d) => d.status === "published").length,
    failed: failed.length,
    platform_statuses: p.deliveries.map((d) => ({
      platform: toV1Platform(d.platform),
      connected_account_id: d.accountId,
      phase: PHASE[d.status],
      message: d.url,
      error: d.error,
    })),
    errors: failed.map((d) => ({ platform: toV1Platform(d.platform), connected_account_id: d.accountId, message: d.error ?? "Failed" })),
    failure_reason: failed.map((d) => `${toV1Platform(d.platform)}: ${d.error ?? "Failed"}`).join("; ") || null,
    created_at: iso(p.createdAt),
    completed_at: done ? iso(p.publishedAt ?? Date.now()) : null,
  });
});

// ---------- media ----------

/** Keys handed out by /media/presign; confirm accepts nothing else. */
const PRESIGNED_KEY = /^media\/[A-Za-z0-9]{20}$/;

v1.post("/media/presign", async (c) => {
  const b = (await readBody(c)) as { content_type?: unknown; size_bytes?: unknown };
  const size = Number(b.size_bytes);
  if (!Number.isFinite(size) || size <= 0) throw new InputError("size_bytes must be the file size in bytes.");
  const bad = checkUpload(String(b.content_type ?? ""), size);
  if (bad) return apiError("invalid_media", bad, 400);
  const token = newId();
  const key = `media/${token}`;
  return c.json({ upload_url: `${origin(c)}/v1/media/upload/${token}?${await signUploadKey(c.env, key)}`, key, storage_filename: token });
});

v1.post("/media/confirm", async (c) => {
  const b = (await readBody(c)) as { key?: unknown; original_filename?: unknown };
  const key = String(b.key ?? "");
  if (!PRESIGNED_KEY.test(key)) return apiError("invalid_media", "Unknown upload key. Use the key from /media/presign.");
  // Confirming twice (a retried call) returns the same media instead of a duplicate row.
  const existing = await c.env.DB.prepare("SELECT id FROM media WHERE r2_key = ?").bind(key).first<{ id: string }>();
  let id = existing?.id;
  if (!id) {
    const head = await c.env.MEDIA.head(key);
    if (!head) return apiError("invalid_media", "Upload not found. PUT the file to upload_url first.");
    const mime = head.httpMetadata?.contentType ?? "";
    const bad = checkUpload(mime, head.size);
    if (bad) return apiError("invalid_media", bad);
    id = crypto.randomUUID();
    const filename = (typeof b.original_filename === "string" && b.original_filename.trim()) || "upload";
    await c.env.DB.prepare("INSERT INTO media (id, r2_key, filename, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, key, filename.slice(0, 200), mime, head.size, Date.now())
      .run();
  }
  const [row] = await getMediaRows(c.env, [id]);
  const dto = await mediaDTO(c.env, row, origin(c));
  return c.json({ id, url: dto.url }, existing ? 200 : 201);
});

v1.get("/media/:id", async (c) => {
  const [row] = await getMediaRows(c.env, [c.req.param("id").toLowerCase()]);
  if (!row) return notFound("Media");
  const dto = await mediaDTO(c.env, row, origin(c));
  return c.json({ id: dto.id, filename: dto.filename, content_type: dto.mime, size_bytes: dto.size, url: dto.url });
});

// A route, not notFound(): Hono only uses the root app's notFound, so these fell through to the dashboard.
v1.all("*", () => apiError("not_available", "This endpoint isn't part of Social0 for Cloudflare. Analytics, inbox, webhooks and teams are hosted-only (social0.app).", 404));

v1.onError((e) => {
  if (e instanceof InputError) return apiError("validation_error", e.message);
  if (e instanceof SyntaxError) return apiError("validation_error", "Invalid JSON body.");
  console.error(e);
  return apiError("internal_error", "Something went wrong.", 500);
});
