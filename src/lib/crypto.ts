const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function newId(prefix = ""): string {
  return prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
}

export async function sha256(s: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function derived(secret: string, purpose: string, usage: "aes" | "hmac"): Promise<CryptoKey> {
  const id = `${purpose}:${usage}:${secret}`;
  let k = keyCache.get(id);
  if (!k) {
    k = (async () => {
      const raw = await crypto.subtle.digest("SHA-256", enc.encode(`social0-cf:${purpose}:${secret}`));
      return usage === "aes"
        ? crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
        : crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    })();
    keyCache.set(id, k);
  }
  return k;
}

/** AES-256-GCM. Output: base64url(iv || ciphertext). */
export async function encrypt(secret: string, plaintext: string): Promise<string> {
  const key = await derived(secret, "data", "aes");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64url(out);
}

/** Stored data can't be decrypted: ENCRYPTION_KEY is not the one it was saved with. */
export class DecryptError extends Error {}

export async function decrypt(secret: string, data: string): Promise<string> {
  const key = await derived(secret, "data", "aes");
  try {
    const raw = fromB64url(data);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, key, raw.subarray(12));
    return dec.decode(pt);
  } catch (e) {
    throw new DecryptError(e instanceof Error ? e.message : String(e));
  }
}

export async function encryptJson(secret: string, v: unknown): Promise<string> {
  return encrypt(secret, JSON.stringify(v));
}

export async function decryptJson<T>(secret: string, data: string): Promise<T> {
  return JSON.parse(await decrypt(secret, data)) as T;
}

export async function sign(secret: string, purpose: string, payload: string): Promise<string> {
  const key = await derived(secret, purpose, "hmac");
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
}

export async function verifySig(secret: string, purpose: string, payload: string, sig: string): Promise<boolean> {
  const key = await derived(secret, purpose, "hmac");
  try {
    return await crypto.subtle.verify("HMAC", key, fromB64url(sig), enc.encode(payload));
  } catch {
    return false;
  }
}

/** Constant-time string compare via HMAC of both sides. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const key = await derived("compare", "eq", "hmac");
  const [x, y] = await Promise.all([
    crypto.subtle.sign("HMAC", key, enc.encode(a)),
    crypto.subtle.sign("HMAC", key, enc.encode(b)),
  ]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

/**
 * S256 PKCE challenge. RFC 7636 encodes the SHA-256 as base64url; TikTok's Login Kit expects
 * the same digest hex-encoded instead.
 */
export async function pkceChallenge(verifier: string, encoding: "base64url" | "hex" = "base64url"): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
  return encoding === "hex" ? [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") : b64url(digest);
}
