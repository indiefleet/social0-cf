#!/usr/bin/env node
// Guided setup from a terminal: deploys the Worker (wrangler creates the D1
// database and R2 bucket for you), then sets the two secrets. Safe to run again:
// an existing ENCRYPTION_KEY is never replaced, and an empty password keeps yours.
// Usage: npm run setup
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { command, deployQuestion, parseSecretNames, planSecrets, r2Disabled } from "./setup-lib.mjs";

/** Run npm/npx. `input` is written to stdin (secrets go in this way, never as arguments). */
function run(bin, args, { input, capture = false } = {}) {
  const c = command(bin, args);
  const r = spawnSync(c.file, c.args, {
    shell: c.shell,
    encoding: "utf8",
    input,
    stdio: [input !== undefined ? "pipe" : "inherit", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"],
  });
  if (r.error) console.error(`Couldn't start ${bin}: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const wrangler = (args, opts) => run("npx", ["wrangler", ...args], opts);

function step(n, text) {
  console.log(`\n\x1b[32m${n}.\x1b[0m ${text}`);
}

async function main() {
  console.log("Social0 for Cloudflare: setup\n");

  step(1, "Checking you're logged in to Cloudflare");
  const who = wrangler(["whoami"], { capture: true });
  if (who.status !== 0 || /not authenticated/i.test(who.stdout + who.stderr)) {
    console.log("Opening the Cloudflare login…");
    if (wrangler(["login"]).status !== 0) process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  step(2, "Choose your admin password (at least 12 characters). Leave empty to keep your current one, or to generate one on a first setup.");
  // Without a terminal the input just ends, and the script used to stop here without a word, as if it had worked.
  const answer = await new Promise((resolve) => {
    rl.once("close", () => resolve(null));
    rl.question("Admin password: ").then(resolve, () => resolve(null));
  });
  if (answer === null) {
    console.error("\nNothing was typed and there is no terminal to ask on. Run `npm run setup` in a terminal. Nothing was deployed.");
    process.exit(1);
  }
  rl.close();
  const typedPassword = answer.trim();
  if (typedPassword && typedPassword.length < 12) {
    console.error("That's too short. Run `npm run setup` again.");
    process.exit(1);
  }

  step(3, "Building and deploying (creates the D1 database `social0` and the R2 bucket `social0-media`)");
  if (run("npm", ["run", "build"]).status !== 0) process.exit(1);
  const dep = wrangler(["deploy"], { capture: true });
  process.stdout.write(dep.stdout);
  process.stderr.write(dep.stderr);
  if (dep.status !== 0) {
    if (r2Disabled(dep.stdout + dep.stderr))
      console.error("\nR2 isn't enabled on this account yet. Open dash.cloudflare.com > R2 > Purchase R2 (it's $0 on the free tier, Cloudflare asks for a card), then run `npm run setup` again.");
    const hint = deployQuestion(dep.stdout + dep.stderr);
    if (hint) console.error(`\n${hint}`);
    process.exit(1);
  }
  const url = (dep.stdout.match(/https:\/\/[^\s]+\.workers\.dev/) ?? [])[0];

  step(4, "Saving secrets");
  const listed = wrangler(["secret", "list", "--format", "json"], { capture: true });
  const plan = planSecrets({ existing: listed.status === 0 ? parseSecretNames(listed.stdout) : null, typedPassword });
  if (!plan.ok) {
    process.stderr.write(listed.stderr);
    console.error(
      "\nCouldn't read the Worker's current secrets, so none were changed (replacing an existing ENCRYPTION_KEY would lock you out of your connected accounts). Run `npm run setup` again.",
    );
    process.exit(1);
  }

  // The password goes last: a generated one is shown only below, so nothing may fail after it is saved.
  if (plan.encryptionKey === "generate") {
    if (wrangler(["secret", "put", "ENCRYPTION_KEY"], { input: randomBytes(32).toString("base64") }).status !== 0) process.exit(1);
  } else {
    console.log("Keeping your existing ENCRYPTION_KEY (replacing it would make your connected accounts unreadable).");
  }
  let generated = null;
  if (plan.password !== "keep") {
    const password = plan.password === "typed" ? typedPassword : (generated = randomBytes(15).toString("base64url"));
    if (wrangler(["secret", "put", "ADMIN_PASSWORD"], { input: password }).status !== 0) process.exit(1);
  } else {
    console.log("Keeping your current admin password.");
  }

  if (generated) console.log(`\nGenerated admin password: \x1b[1m${generated}\x1b[0m  (save it in your password manager now)`);
  console.log(`\n\x1b[32mDone.\x1b[0m Open ${url ?? "your workers.dev URL"} and sign in with your admin password.`);
  console.log("Next: Connections > Bluesky takes 2 minutes. Guides: https://docs.social0.app/self-host");
  console.log("Update later with: git pull --autostash && npm install && npm run deploy");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
