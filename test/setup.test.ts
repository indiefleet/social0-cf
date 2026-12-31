// The guided setup script's decisions (scripts/setup-lib.mjs).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { command, deployQuestion, parseSecretNames, planSecrets } from "../scripts/setup-lib.mjs";

it("a deploy keeps variables set in the dashboard, an ENCRYPTION_KEY saved as text among them", () => {
  expect(readFileSync("wrangler.jsonc", "utf8")).toMatch(/^\s*"keep_vars": true,$/m);
});

it("names the next step when wrangler wanted to ask something", () => {
  expect(deployQuestion("? Would you like to register a workers.dev subdomain now?")).toMatch(/run `npm run setup` again/);
  expect(deployQuestion("More than one account available but unable to select one in non-interactive mode.")).toMatch(/CLOUDFLARE_ACCOUNT_ID/);
  expect(deployQuestion("Uploaded social0\n  https://social0.me.workers.dev\nD1_ERROR")).toBeNull();
});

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

describe.skipIf(process.platform === "win32")("scripts/setup.mjs", () => {
  /** Runs the real script against stand-in npm/npx programs, answering the password prompt with Enter. */
  function setup(npx: string) {
    const bin = mkdtempSync(join(tmpdir(), "s0-setup-"));
    try {
      writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "npx"), `#!/bin/sh\n${npx}\n`, { mode: 0o755 });
      return spawnSync(process.execPath, ["scripts/setup.mjs"], { input: "\n", encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    } finally {
      rmSync(bin, { recursive: true });
    }
  }

  it("never saves a generated password it doesn't show, when a later secret fails", () => {
    const r = setup(`case "$*" in
      *"secret list"*) echo "[]";;
      *"put ADMIN_PASSWORD"*) echo SAVED_PASSWORD;;
      *"put ENCRYPTION_KEY"*) exit 1;;
    esac`);
    expect(r.status).toBe(1);
    expect(r.stdout.includes("SAVED_PASSWORD")).toBe(r.stdout.includes("Generated admin password"));
  });

  it("fails, and changes nothing, when there is no terminal to type the password in", () => {
    const bin = mkdtempSync(join(tmpdir(), "s0-setup-"));
    try {
      for (const name of ["npm", "npx"]) writeFileSync(join(bin, name), `#!/bin/sh\necho RAN "$@"\n`, { mode: 0o755 });
      const r = spawnSync(process.execPath, ["scripts/setup.mjs"], { input: "", encoding: "utf8", timeout: 20_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/terminal/);
      expect(r.stdout).not.toMatch(/deploy/);
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  it("blames R2 only when Cloudflare says R2 is off", () => {
    const table = "env.MEDIA (social0-media)   R2 Bucket";
    const other = setup(`case "$*" in *deploy*) echo "${table}"; echo "You need to register a workers.dev subdomain" >&2; exit 1;; esac`);
    expect(other.stderr).not.toMatch(/R2 isn't enabled/);
    const r2 = setup(`case "$*" in *deploy*) echo "${table}"; echo "Please enable R2 through the Cloudflare Dashboard. [code: 10042]" >&2; exit 1;; esac`);
    expect(r2.stderr).toMatch(/R2 isn't enabled/);
  });
});
