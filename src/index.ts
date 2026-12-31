import { Hono } from "hono";
import type { Env } from "./env";
import { ensureSchema } from "./db/schema";
import { serveMedia } from "./lib/media";
import { getSetting, setSetting } from "./lib/store";
import { api } from "./routes/api";
import { oauth } from "./routes/oauth";
import { v1 } from "./routes/v1";
import { refreshExpiringLogins, sweepDeliveries } from "./scheduler/sweep";

export { Delivery } from "./scheduler/delivery";

const app = new Hono<{ Bindings: Env }>();

/** The origin this isolate has already checked instance_url against. */
let checkedOrigin: string | null = null;

/**
 * Remember our public URL so Durable Object alarms can build media links for platforms that pull
 * by URL. Checked once per isolate and origin rather than with a D1 read on every request.
 * Local dev only fills an empty setting, so `wrangler dev` never replaces the real URL.
 */
async function rememberOrigin(env: Env, url: URL): Promise<void> {
  // Anyone can open the plain http address; the signed media links built from this must stay https.
  if (url.protocol === "http:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) url.protocol = "https:";
  const origin = url.origin;
  if (checkedOrigin === origin) return;
  const stored = await getSetting(env, "instance_url");
  if (stored !== origin && (!stored || origin.startsWith("https:"))) await setSetting(env, "instance_url", origin);
  checkedOrigin = origin;
}

app.use("*", async (c, next) => {
  if (!c.env.ADMIN_PASSWORD || !c.env.ENCRYPTION_KEY)
    return c.text("Setup isn't finished: set the ADMIN_PASSWORD and ENCRYPTION_KEY secrets (npm run setup, or the Cloudflare dashboard > Settings > Variables and Secrets, type Secret).", 500);
  await ensureSchema(c.env.DB);
  await rememberOrigin(c.env, new URL(c.req.url));
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "same-origin");
});

app.route("/api", api);
app.route("/v1", v1);
app.route("/oauth", oauth);
app.on(["GET", "HEAD"], "/m/:id", (c) => serveMedia(c.env, c.req.raw, c.req.param("id")));
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  /** Cron trigger (wrangler.jsonc): re-arm any delivery whose alarm went missing, and renew logins before they expire. */
  async scheduled(_controller, env) {
    if (!env.ADMIN_PASSWORD || !env.ENCRYPTION_KEY) return;
    await ensureSchema(env.DB);
    await sweepDeliveries(env);
    await refreshExpiringLogins(env);
  },
} satisfies ExportedHandler<Env>;
