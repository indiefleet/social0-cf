// The guided setup script's decisions (scripts/setup-lib.mjs).
import { describe, expect, it } from "vitest";
import { command, parseSecretNames, planSecrets } from "../scripts/setup-lib.mjs";

describe("planSecrets", () => {
  it("first setup: generates both secrets", () => {
    expect(planSecrets({ existing: new Set(), typedPassword: "" })).toEqual({ ok: true, password: "generate", encryptionKey: "generate" });
  });
  it("re-run: never replaces an existing ENCRYPTION_KEY", () => {
    const existing = new Set(["ADMIN_PASSWORD", "ENCRYPTION_KEY"]);
    expect(planSecrets({ existing, typedPassword: "a-new-long-password" })).toEqual({ ok: true, password: "typed", encryptionKey: "keep" });
  });
  it("re-run with an empty answer keeps the current password", () => {
    expect(planSecrets({ existing: new Set(["ADMIN_PASSWORD", "ENCRYPTION_KEY"]), typedPassword: "" })).toMatchObject({ password: "keep" });
  });
  it("finishes a setup that stopped after the password was saved", () => {
    expect(planSecrets({ existing: new Set(["ADMIN_PASSWORD"]), typedPassword: "" })).toEqual({ ok: true, password: "keep", encryptionKey: "generate" });
  });
  it("changes nothing when the current secrets can't be read", () => {
    expect(planSecrets({ existing: null, typedPassword: "a-new-long-password" })).toEqual({ ok: false });
  });
});

describe("parseSecretNames", () => {
  it("reads wrangler's JSON, even with log lines around it", () => {
    const out = 'some banner\n[\n  { "name": "ADMIN_PASSWORD", "type": "secret_text" },\n  { "name": "ENCRYPTION_KEY", "type": "secret_text" }\n]\n';
    expect(parseSecretNames(out)).toEqual(new Set(["ADMIN_PASSWORD", "ENCRYPTION_KEY"]));
    expect(parseSecretNames("[]")).toEqual(new Set());
  });
  it("returns null for output it can't read", () => {
    expect(parseSecretNames("")).toBeNull();
    expect(parseSecretNames("✘ [ERROR] not authenticated")).toBeNull();
    expect(parseSecretNames("[not json")).toBeNull();
    expect(parseSecretNames('{"name":"x"}')).toBeNull();
  });
});

describe("command", () => {
  it("runs npm/npx directly on macOS and Linux", () => {
    expect(command("npx", ["wrangler", "deploy"], "linux")).toEqual({ file: "npx", args: ["wrangler", "deploy"], shell: false });
  });
  it("goes through the shell on Windows, where npm and npx are .cmd shims", () => {
    expect(command("npx", ["wrangler", "secret", "put", "ADMIN_PASSWORD"], "win32")).toEqual({
      file: "npx wrangler secret put ADMIN_PASSWORD",
      args: [],
      shell: true,
    });
  });
});
