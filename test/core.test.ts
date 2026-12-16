import { describe, expect, it } from "vitest";
import { decrypt, encrypt, sign, verifySig, safeEqual, pkceChallenge } from "../src/lib/crypto";
import { rollupStatus } from "../src/lib/store";
import { SCHEMA } from "../src/db/schema";
import { checkUpload } from "../src/lib/media";

describe("crypto", () => {
  it("round-trips and rejects the wrong key", async () => {
    const ct = await encrypt("k1", "secret token");
    expect(await decrypt("k1", ct)).toBe("secret token");
    await expect(decrypt("k2", ct)).rejects.toThrow();
  });
  it("signs per purpose", async () => {
    const s = await sign("k", "media", "abc");
    expect(await verifySig("k", "media", "abc", s)).toBe(true);
    expect(await verifySig("k", "session", "abc", s)).toBe(false);
    expect(await verifySig("k", "media", "abd", s)).toBe(false);
  });
  it("compares in constant time", async () => {
    expect(await safeEqual("a", "a")).toBe(true);
    expect(await safeEqual("a", "b")).toBe(false);
  });
  it("makes RFC 7636 challenges", async () => {
    // Appendix B example.
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    // Same digest, hex-encoded (TikTok).
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", "hex")).toBe("13d31e961a1ad8ec2f16b10c4c982e0876a878ad6df144566ee1894acb70f9c3");
  });
});

describe("rollupStatus", () => {
  it("derives post status from deliveries", () => {
    expect(rollupStatus(["published", "published"])).toBe("published");
    expect(rollupStatus(["published", "failed"])).toBe("partial");
    expect(rollupStatus(["failed"])).toBe("failed");
    expect(rollupStatus(["running", "published"])).toBe("publishing");
  });
});

describe("schema", () => {
  it("splits into single statements", () => {
    const stmts = SCHEMA.split(";").map((s) => s.trim()).filter(Boolean);
    expect(stmts.length).toBeGreaterThan(8);
    for (const s of stmts) expect(s).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS/);
  });
});

describe("uploads", () => {
  it("enforces type and the Free plan's 100 MB cap", () => {
    expect(checkUpload("image/png", 1000)).toBeNull();
    expect(checkUpload("application/x-sh", 10)).toMatch(/Unsupported/);
    expect(checkUpload("video/mp4", 101 * 1024 * 1024)).toMatch(/100 MB/);
  });
});
