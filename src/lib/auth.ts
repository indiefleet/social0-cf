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

// Login brute-force guard: per-client attempts in memory (best effort per isolate) plus a fixed delay on failure.
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** Bounds the map so a flood of distinct clients can't grow isolate memory without limit. */
const LOGIN_MAX_TRACKED = 10_000;
const attempts = new Map<string, { n: number; until: number }>();

/**
 * The key attempts are counted under. An IPv6 client is normally handed a whole /64,
 * so counting per address would give it 2^64 fresh budgets.
 */
export function loginClientKey(ip: string): string {
  const v = ip.trim().toLowerCase();
  if (!v.includes(":")) return v;
  const mapped = v.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  const halves = v.split("::");
  if (halves.length > 2) return v;
  const groups = (s: string) => (s ? s.split(":") : []);
  // An embedded dotted IPv4 tail fills two groups.
  const width = (gs: string[]) => gs.reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0);
  const head = groups(halves[0]);
  const tail = groups(halves[1] ?? "");
  const all = halves.length === 2 ? [...head, ...Array<string>(Math.max(0, 8 - width(head) - width(tail))).fill("0"), ...tail] : head;
  if (all.length < 4 || !all.slice(0, 4).every((g) => /^[0-9a-f]{1,4}$/.test(g))) return v;
  return `${all.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

function pruneAttempts(now: number) {
  if (attempts.size < LOGIN_MAX_TRACKED) return;
  for (const [k, f] of attempts) if (f.until <= now) attempts.delete(k);
  // Still full of live entries: drop the oldest (Map keeps insertion order).
  for (const k of attempts.keys()) {
    if (attempts.size < LOGIN_MAX_TRACKED) break;
    attempts.delete(k);
  }
}

/**
 * Reserves one login attempt for this client, or returns false once its budget is spent.
 * The check and the count happen in one synchronous step, so a burst of parallel
 * requests can't all pass the check before any failure is recorded.
 */
export function takeLoginAttempt(ip: string, now = Date.now()): boolean {
  const key = loginClientKey(ip);
  const f = attempts.get(key);
  if (f && f.until > now) {
    if (f.n >= LOGIN_MAX_ATTEMPTS) return false;
    f.n++;
    f.until = now + LOGIN_WINDOW_MS;
    return true;
  }
  if (f) attempts.delete(key);
  pruneAttempts(now);
  attempts.set(key, { n: 1, until: now + LOGIN_WINDOW_MS });
  return true;
}

/** A correct password clears the client's count. */
export function loginSucceeded(ip: string) {
  attempts.delete(loginClientKey(ip));
}
