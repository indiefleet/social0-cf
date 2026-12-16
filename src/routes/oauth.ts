import { Hono } from "hono";
import type { Env } from "../env";
import { pkceChallenge, randomToken } from "../lib/crypto";
import { verifySession } from "../lib/auth";
import { getAppCreds, upsertAccounts } from "../lib/store";
import { getPlatform } from "../platforms";
import type { Platform } from "../platforms/types";

const STATE_TTL_MS = 15 * 60 * 1000;

export async function startOAuth(env: Env, p: Platform, origin: string): Promise<{ redirectUrl: string } | { error: string }> {
  if (p.connect.kind !== "oauth") return { error: "Not an OAuth platform." };
  const app = await getAppCreds(env, p.id);
  if (!app || !p.appFields.every((f) => app[f.key])) return { error: `Save your ${p.name} app keys first.` };
  const state = randomToken(24);
  const verifier = randomToken(48);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_states WHERE created_at < ?").bind(Date.now() - STATE_TTL_MS),
    env.DB.prepare("INSERT INTO oauth_states (state, platform, verifier, created_at) VALUES (?, ?, ?, ?)").bind(state, p.id, verifier, Date.now()),
  ]);
  return {
    redirectUrl: p.connect.authorizeUrl({
      app,
      redirectUri: `${origin}/oauth/${p.id}/callback`,
      state,
      codeChallenge: await pkceChallenge(verifier, p.connect.pkceEncoding),
    }),
  };
}

export const oauth = new Hono<{ Bindings: Env }>();

oauth.get("/:platform/callback", async (c) => {
  const back = (q: string) => c.redirect(`/connections?${q}`, 302);
  const p = getPlatform(c.req.param("platform"));
  if (!p || p.connect.kind !== "oauth") return back("error=unknown_platform");
  // The callback must come from the admin's browser.
  if (!(await verifySession(c.env, c.req.header("cookie") ?? null))) return c.redirect("/login", 302);
  const url = new URL(c.req.url);
  const q = url.searchParams;
  const platformError = q.get("error_description") ?? q.get("error");
  if (platformError) return back(`platform=${p.id}&error=${encodeURIComponent(platformError.slice(0, 200))}`);
  const state = q.get("state") ?? "";
  const row = await c.env.DB.prepare("DELETE FROM oauth_states WHERE state = ? AND platform = ? RETURNING verifier, created_at")
    .bind(state, p.id)
    .first<{ verifier: string; created_at: number }>();
  if (!row || row.created_at < Date.now() - STATE_TTL_MS) return back(`platform=${p.id}&error=${encodeURIComponent("Login expired. Try Connect again.")}`);
  const app = await getAppCreds(c.env, p.id);
  if (!app) return back(`platform=${p.id}&error=missing_app_keys`);
  try {
    const accounts = await p.connect.exchange({
      app,
      redirectUri: `${url.origin}/oauth/${p.id}/callback`,
      code: q.get("code") ?? "",
      codeVerifier: row.verifier,
      params: q,
    });
    if (!accounts.length) return back(`platform=${p.id}&error=${encodeURIComponent("No accounts came back. Check the permissions you granted.")}`);
    await upsertAccounts(c.env, p.id, accounts);
    return back(`connected=${p.id}`);
  } catch (e) {
    const m = e instanceof Error ? e.message : "Connect failed";
    return back(`platform=${p.id}&error=${encodeURIComponent(m.slice(0, 300))}`);
  }
});
