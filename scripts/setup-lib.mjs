// Pure helpers for scripts/setup.mjs, kept apart so they can be unit tested.

/**
 * How to start `npm` / `npx`. On Windows they are .cmd shims, which Node only starts through
 * a shell (spawning them directly fails with EINVAL/ENOENT). The arguments here are fixed
 * words from this script, never user input, so joining them into one command line is safe.
 * @param {string} bin
 * @param {string[]} args
 * @param {string} [platform]
 * @returns {{ file: string; args: string[]; shell: boolean }}
 */
export function command(bin, args, platform = process.platform) {
  if (platform === "win32") return { file: [bin, ...args].join(" "), args: [], shell: true };
  return { file: bin, args, shell: false };
}

/**
 * Secret names from `wrangler secret list --format json`, or null when the output can't be read.
 * @param {string} stdout
 * @returns {Set<string> | null}
 */
export function parseSecretNames(stdout) {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start < 0 || end < start) return null;
  try {
    const list = JSON.parse(stdout.slice(start, end + 1));
    if (!Array.isArray(list)) return null;
    return new Set(list.map((s) => (s && typeof s.name === "string" ? s.name : "")).filter(Boolean));
  } catch {
    return null;
  }
}

/**
 * True when a failed deploy says R2 is off for the account. The word "R2" alone proves nothing:
 * wrangler lists the R2 bucket among the Worker's bindings whatever the failure was.
 * @param {string} output
 */
export function r2Disabled(output) {
  return /10042|enable R2/i.test(output);
}

/**
 * What to do when the deploy failed because wrangler had a question: its output is read by the
 * setup script, so it can't ask. Null for any other failure.
 * @param {string} output
 */
export function deployQuestion(output) {
  if (/workers\.dev subdomain/i.test(output))
    return "Your Cloudflare account has no workers.dev address yet. Open dash.cloudflare.com > Workers & Pages once (it creates one), then run `npm run setup` again.";
  if (/more than one account/i.test(output))
    return "Your login has more than one Cloudflare account. Pick one from the list above and run `CLOUDFLARE_ACCOUNT_ID=<id> npm run setup` (on Windows: set the variable first, then run setup).";
  return null;
}

/**
 * Which secrets to write. ENCRYPTION_KEY is written only when the Worker has none: replacing it
 * makes every stored token and app key undecryptable. ADMIN_PASSWORD is written when one was
 * typed, or generated when there is none yet; an empty answer on a re-run keeps the current one.
 * @param {{ existing: Set<string> | null; typedPassword: string }} a
 * @returns {{ ok: false } | { ok: true; password: "typed" | "generate" | "keep"; encryptionKey: "generate" | "keep" }}
 */
export function planSecrets({ existing, typedPassword }) {
  // Couldn't tell what is set: never risk replacing the encryption key.
  if (!existing) return { ok: false };
  return {
    ok: true,
    password: typedPassword ? "typed" : existing.has("ADMIN_PASSWORD") ? "keep" : "generate",
    encryptionKey: existing.has("ENCRYPTION_KEY") ? "keep" : "generate",
  };
}
