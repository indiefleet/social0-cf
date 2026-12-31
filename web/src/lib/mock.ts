// Fixture backend for screenshots: VITE_MOCK=1. Never imported in production builds.
import type { AccountDTO, ApiKeyDTO, Bootstrap, CreatePost, PlatformId, PlatformInfo, PostDTO } from "../../../src/shared/api";
import { ApiError } from "./api";

const origin = location.origin;
const P = (
  id: PlatformId, name: string, kind: "oauth" | "credentials", appFields: string[], maxChars: number,
  extra: Partial<PlatformInfo["limits"]> = {},
): PlatformInfo => ({
  id, name, connectKind: kind,
  appFields: appFields.map((l) => ({ key: l.toLowerCase().replace(/\W+/g, "_"), label: l, secret: /secret/i.test(l) })),
  credentialFields: kind === "credentials"
    ? [{ key: "handle", label: "Handle" }, { key: "appPassword", label: "App password", secret: true, help: "Create one in Bluesky under Settings, Privacy and security, App passwords." }]
    : [],
  callbackUrl: `${origin}/oauth/${id}/callback`,
  appConfigured: false, accountCount: 0,
  limits: { maxChars, maxImages: 4, allowsVideo: true, textOnly: true, ...extra },
  docsUrl: `https://docs.social0.app/self-host/${id}`,
});

const state: { b: Bootstrap; posts: PostDTO[]; keys: (ApiKeyDTO & { key?: string })[]; authed: boolean } = {
  authed: location.search.includes("anon") ? false : true,
  b: {
    instanceUrl: "https://social0.you.workers.dev",
    showSocial0Link: true,
    timezone: "Europe/Berlin",
    platforms: [
      P("bluesky", "Bluesky", "credentials", [], 300),
      P("x", "X", "oauth", ["Client ID", "Client secret"], 280),
      P("linkedin", "LinkedIn", "oauth", ["Client ID", "Client secret"], 3000, { maxImages: 9 }),
      P("threads", "Threads", "oauth", ["Threads app ID", "Threads app secret"], 500, { maxImages: 20 }),
      P("instagram", "Instagram", "oauth", ["Instagram app ID", "Instagram app secret"], 2200, { maxImages: 10, textOnly: false }),
      P("facebook", "Facebook", "oauth", ["App ID", "App secret"], 63206, { maxImages: 10 }),
      P("tiktok", "TikTok", "oauth", ["Client key", "Client secret"], 2200, { maxImages: 35, textOnly: false }),
    ],
    accounts: [],
    setup: { platformsConnected: 0, apiKeyCreated: false, postScheduled: false },
  },
  posts: [],
  keys: [],
};

const acct = (platform: PlatformId, username: string): AccountDTO => ({
  id: crypto.randomUUID(), platform, username, displayName: username, avatarUrl: null, status: "active", createdAt: Date.now(),
});
state.b.accounts.push(acct("bluesky", "you.bsky.social"));
state.b.platforms[0].accountCount = 1;
state.b.platforms[0].appConfigured = true;
state.b.platforms[3].appConfigured = true;
state.b.setup.platformsConnected = 1;
const bsky = state.b.accounts[0].id;
const day = 86_400_000;
const delivery = (status: PostDTO["deliveries"][number]["status"], error: string | null = null) => ({
  id: crypto.randomUUID(), accountId: bsky, platform: "bluesky" as const, status, error, attempts: 1,
  url: status === "published" ? "https://bsky.app/profile/you.bsky.social/post/3k" : null,
});
state.posts = [
  { id: "p1", text: "Shipping the self-hosted Social0 this week. Deploy it to your own Cloudflare account in a few minutes.", media: [], options: {}, status: "scheduled", scheduledAt: Date.now() + day, publishedAt: null, createdAt: Date.now(), updatedAt: Date.now(), deliveries: [delivery("pending")] },
  { id: "p2", text: "Hello from my own scheduler.", media: [], options: {}, status: "published", scheduledAt: null, publishedAt: Date.now() - day, createdAt: Date.now() - day, updatedAt: 1, deliveries: [delivery("published")], events: [{ type: "created", message: null, createdAt: Date.now() - day - 5000 }, { type: "published", message: "Bluesky", createdAt: Date.now() - day }] },
  { id: "p3", text: "This one hit a rate limit.", media: [], options: {}, status: "failed", scheduledAt: null, publishedAt: null, createdAt: Date.now() - 2 * day, updatedAt: 1, deliveries: [delivery("failed", "Rate limited, try again in 15 minutes")] },
  { id: "p4", text: "Draft: thread idea about test-mode developer apps.", media: [], options: {}, status: "draft", scheduledAt: null, publishedAt: null, createdAt: Date.now() - 3 * day, updatedAt: 1, deliveries: [] },
];

const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));

export async function mockApi(method: string, path: string, body: any): Promise<unknown> {
  await wait();
  const url = new URL(path, origin);
  const p = url.pathname;
  const m = `${method} ${p}`;
  if (m === "POST /api/login") { state.authed = true; return undefined; }
  if (m === "POST /api/logout") { state.authed = false; return undefined; }
  if (m === "GET /api/session") return { authed: state.authed };
  if (m === "GET /api/bootstrap") return structuredClone(state.b);
  if (m === "PUT /api/settings") { state.b.timezone = body.timezone; return undefined; }
  let r: RegExpMatchArray | null;
  if ((r = p.match(/^\/api\/platforms\/(\w+)\/app$/))) {
    const pl = state.b.platforms.find((x) => x.id === r![1])!;
    pl.appConfigured = method === "PUT";
    return method === "PUT" ? structuredClone(pl) : undefined;
  }
  if ((r = p.match(/^\/api\/platforms\/(\w+)\/connect$/))) {
    const pl = state.b.platforms.find((x) => x.id === r![1])!;
    if (pl.connectKind === "oauth") return { redirectUrl: `/connections?connected=${pl.id}` };
    const a = acct(pl.id, body?.values?.handle || "you.bsky.social");
    state.b.accounts.push(a); pl.accountCount++; state.b.setup.platformsConnected++;
    return { accounts: [a] };
  }
  if ((r = p.match(/^\/api\/accounts\/([\w-]+)$/)) && method === "DELETE") {
    const a = state.b.accounts.find((x) => x.id === r![1]);
    state.b.accounts = state.b.accounts.filter((x) => x !== a);
    const pl = state.b.platforms.find((x) => x.id === a?.platform);
    if (pl) pl.accountCount--;
    state.b.setup.platformsConnected = new Set(state.b.accounts.map((x) => x.platform)).size;
    return undefined;
  }
  if (m === "GET /api/posts") {
    const s = url.searchParams.get("status");
    // Same buckets as listPosts in src/lib/posts.ts.
    const set: Record<string, string[]> = { scheduled: ["scheduled", "publishing"], published: ["published"], failed: ["failed", "partial"], draft: ["draft"] };
    return state.posts.filter((x) => !s || set[s]?.includes(x.status));
  }
  if (m === "POST /api/posts") {
    const c = body as CreatePost;
    const status = c.draft ? "draft" : c.scheduledAt ? "scheduled" : "published";
    const post: PostDTO = {
      id: crypto.randomUUID(), text: c.text, media: [], options: c.options ?? {}, status,
      scheduledAt: c.scheduledAt, publishedAt: status === "published" ? Date.now() : null, createdAt: Date.now(), updatedAt: Date.now(),
      deliveries: c.accountIds.map((id) => ({ id: crypto.randomUUID(), accountId: id, platform: state.b.accounts.find((a) => a.id === id)!.platform, status: "pending", url: null, error: null, attempts: 0 })),
    };
    state.posts.unshift(post);
    if (status === "scheduled") state.b.setup.postScheduled = true;
    return post;
  }
  if ((r = p.match(/^\/api\/posts\/([\w-]+)$/))) {
    const post = state.posts.find((x) => x.id === r![1]);
    if (!post) throw new ApiError("Post not found", 404);
    if (method === "DELETE") { state.posts = state.posts.filter((x) => x !== post); return undefined; }
    if (method === "PATCH") {
      Object.assign(post, { text: body.text ?? post.text, scheduledAt: body.scheduledAt ?? post.scheduledAt, status: body.draft ? "draft" : body.scheduledAt ? "scheduled" : post.status });
    }
    return post;
  }
  if ((r = p.match(/^\/api\/posts\/([\w-]+)\/retry$/))) {
    const post = state.posts.find((x) => x.id === r![1])!;
    post.status = "published"; post.deliveries.forEach((d) => (d.status = "published"));
    return post;
  }
  if (m === "GET /api/keys") return state.keys.map(({ key: _k, ...k }) => k);
  if (m === "POST /api/keys") {
    const k = { id: crypto.randomUUID(), name: body.name, prefix: "sk_live_a1b2", createdAt: Date.now(), lastUsedAt: null, key: "sk_live_" + "example-key-shown-once" };
    state.keys.push(k); state.b.setup.apiKeyCreated = true;
    return k;
  }
  if ((r = p.match(/^\/api\/keys\/([\w-]+)$/))) { state.keys = state.keys.filter((k) => k.id !== r![1]); return undefined; }
  throw new ApiError(`No mock for ${m}`, 404);
}
