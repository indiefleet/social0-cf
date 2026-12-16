// The consent URL startOAuth builds: PKCE challenge encoding per platform.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { startOAuth } from "../src/routes/oauth";
import { setAppCreds } from "../src/lib/store";
import { getPlatform } from "../src/platforms";
import { testEnv } from "./helpers/env";

async function challengeAndVerifier(platform: "tiktok" | "x", app: Record<string, string>) {
  const { env } = testEnv();
  await setAppCreds(env, platform, app);
  const r = await startOAuth(env, getPlatform(platform)!, "https://s0.test");
  if (!("redirectUrl" in r)) throw new Error(r.error);
  const u = new URL(r.redirectUrl);
  const row = await env.DB.prepare("SELECT verifier FROM oauth_states WHERE state = ?").bind(u.searchParams.get("state")).first<{ verifier: string }>();
  return { challenge: u.searchParams.get("code_challenge"), method: u.searchParams.get("code_challenge_method"), verifier: row!.verifier };
}

describe("startOAuth PKCE", () => {
  it("sends TikTok the hex SHA-256 of the stored verifier", async () => {
    const { challenge, method, verifier } = await challengeAndVerifier("tiktok", { clientKey: "k", clientSecret: "s" });
    expect(method).toBe("S256");
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("hex"));
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
  });

  it("sends X the RFC 7636 base64url challenge", async () => {
    const { challenge, verifier } = await challengeAndVerifier("x", { clientId: "i", clientSecret: "s" });
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });
});
