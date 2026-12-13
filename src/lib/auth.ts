import type { Env } from "../env";
import { randomToken, safeEqual, sha256, sign, verifySig } from "./crypto";

export const COOKIE = "s0_session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

export async function checkPassword(env: Env, password: string): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false;
  return safeEqual(password, env.ADMIN_PASSWORD);
}

/** Cookie value: "<expiry>.<hmac>". The HMAC covers the password too, so changing ADMIN_PASSWORD signs everyone out. */
export async function sessionCookie(env: Env): Promise<string> {
  const exp = Date.now() + SESSION_MS;
  const sig = await sign(env.ENCRYPTION_KEY, "session", `${exp}.${await sha256(env.ADMIN_PASSWORD)}`);
  return `${COOKIE}=${exp}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MS / 1000}`;
}

export function clearCookie(): string {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export async function verifySession(env: Env, cookieHeader: string | null): Promise<boolean> {
  const m = cookieHeader?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return verifySig(env.ENCRYPTION_KEY, "session", `${exp}.${await sha256(env.ADMIN_PASSWORD)}`, sig);
}

/** API keys use Social0's `sk_live_` prefix so the existing CLI and MCP accept them. */
export async function createApiKey(env: Env, name: string) {
  const key = `sk_live_${randomToken(24)}`;
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  await env.DB.prepare("INSERT INTO api_keys (id, name, key_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, name, await sha256(key), key.slice(0, 12), createdAt)
    .run();
  return { id, name, prefix: key.slice(0, 12), createdAt, lastUsedAt: null, key };
}

export async function verifyApiKey(env: Env, authHeader: string | null): Promise<boolean> {
  const key = authHeader?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!key) return false;
  const row = await env.DB.prepare("SELECT id, last_used_at FROM api_keys WHERE key_hash = ?")
    .bind(await sha256(key))
    .first<{ id: string; last_used_at: number | null }>();
  if (!row) return false;
  // Write at most once an hour: D1 Free allows 100k writes/day.
  if (!row.last_used_at || Date.now() - row.last_used_at > 3600_000)
    await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
  return true;
}

// Login brute-force guard: per-IP failures in memory (best effort per isolate) plus a fixed delay.
const failures = new Map<string, { n: number; until: number }>();

export function loginBlocked(ip: string): boolean {
  const f = failures.get(ip);
  return !!f && f.n >= 10 && f.until > Date.now();
}

export function noteLoginFailure(ip: string) {
  const f = failures.get(ip);
  const n = f && f.until > Date.now() ? f.n + 1 : 1;
  failures.set(ip, { n, until: Date.now() + 15 * 60 * 1000 });
}
