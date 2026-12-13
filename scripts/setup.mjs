#!/usr/bin/env node
// One-time setup from a terminal: deploys the Worker (wrangler creates the D1
// database and R2 bucket for you), then sets the two secrets.
// Usage: npm run setup
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";

const wrangler = (args, opts = {}) =>
  spawnSync("npx", ["wrangler", ...args], { stdio: opts.input ? ["pipe", "inherit", "inherit"] : "inherit", input: opts.input, encoding: "utf8" });

function step(n, text) {
  console.log(`\n\x1b[32m${n}.\x1b[0m ${text}`);
}

async function main() {
  console.log("Social0 for Cloudflare: setup\n");

  step(1, "Checking you're logged in to Cloudflare");
  const who = spawnSync("npx", ["wrangler", "whoami"], { encoding: "utf8" });
  if (who.status !== 0 || /not authenticated/i.test(who.stdout + who.stderr)) {
    console.log("Opening the Cloudflare login…");
    if (wrangler(["login"]).status !== 0) process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  step(2, "Choose your admin password (at least 12 characters). Leave empty to generate one.");
  let password = (await rl.question("Admin password: ")).trim();
  rl.close();
  if (!password) {
    password = randomBytes(15).toString("base64url");
    console.log(`Generated password: \x1b[1m${password}\x1b[0m  (save it in your password manager now)`);
  } else if (password.length < 12) {
    console.error("That's too short. Run `npm run setup` again.");
    process.exit(1);
  }

  step(3, "Building and deploying (creates the D1 database `social0` and the R2 bucket `social0-media`)");
  execFileSync("npm", ["run", "build"], { stdio: "inherit" });
  const dep = spawnSync("npx", ["wrangler", "deploy"], { encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] });
  process.stdout.write(dep.stdout);
  process.stderr.write(dep.stderr);
  if (dep.status !== 0) {
    if (/R2|10042/i.test(dep.stdout + dep.stderr))
      console.error("\nR2 isn't enabled on this account yet. Open dash.cloudflare.com > R2 > Purchase R2 (it's $0 on the free tier, Cloudflare asks for a card), then run `npm run setup` again.");
    process.exit(1);
  }
  const url = (dep.stdout.match(/https:\/\/[^\s]+\.workers\.dev/) ?? [])[0];

  step(4, "Saving secrets");
  if (wrangler(["secret", "put", "ADMIN_PASSWORD"], { input: password }).status !== 0) process.exit(1);
  const key = randomBytes(32).toString("base64");
  if (wrangler(["secret", "put", "ENCRYPTION_KEY"], { input: key }).status !== 0) process.exit(1);

  console.log(`\n\x1b[32mDone.\x1b[0m Open ${url ?? "your workers.dev URL"} and sign in with your admin password.`);
  console.log("Next: Connections > Bluesky takes 2 minutes. Guides: https://docs.social0.app/self-host");
  console.log("Update later with: git pull && npm install && npm run deploy");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
