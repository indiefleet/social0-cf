import { Hono } from "hono";
import type { Env } from "./env";
import { ensureSchema } from "./db/schema";
import { serveMedia } from "./lib/media";
import { getSetting, setSetting } from "./lib/store";
import { api } from "./routes/api";
import { oauth } from "./routes/oauth";
import { v1 } from "./routes/v1";

export { Delivery } from "./scheduler/delivery";

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  if (!c.env.ADMIN_PASSWORD || !c.env.ENCRYPTION_KEY)
    return c.text("Setup isn't finished: set the ADMIN_PASSWORD and ENCRYPTION_KEY secrets (npm run setup, or the Cloudflare dashboard > Settings > Variables).", 500);
  await ensureSchema(c.env.DB);
  // Remember our public URL so Durable Object alarms can build media links for platforms that pull by URL.
  const origin = new URL(c.req.url).origin;
  if (!origin.startsWith("http://localhost") || !(await getSetting(c.env, "instance_url"))) {
    if ((await getSetting(c.env, "instance_url")) !== origin) await setSetting(c.env, "instance_url", origin);
  }
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "same-origin");
});

app.route("/api", api);
app.route("/v1", v1);
app.route("/oauth", oauth);
app.on(["GET", "HEAD"], "/m/:id", (c) => serveMedia(c.env, c.req.raw, c.req.param("id")));
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
