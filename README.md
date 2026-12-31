# Social0 for Cloudflare

Schedule posts to Bluesky, X, LinkedIn, Threads, Instagram, Facebook Pages and TikTok from your own Cloudflare account. It runs on the **free** Workers plan: one Worker, one D1 database, one R2 bucket, and a Durable Object per scheduled post. There's no server to babysit and no monthly bill.

This is the open-source, single-user edition of [Social0](https://social0.app). It's the same composer and publishing logic, cut down to what one person needs.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/indiefleet/social0-cf)

> Need teams, analytics, an inbox, more platforms or no setup at all? [Use social0.app](https://social0.app).

## What you get

- A composer with per-platform character counts, images and video up to 100 MB, and scheduling in your time zone.
- Posts list, post detail with per-platform status, and retry for failed deliveries.
- Durable scheduling: each delivery is a Durable Object alarm. Failures retry after 1, 5 and 20 minutes. Videos that need processing are polled until they're live. A cron check every 15 minutes re-arms any delivery whose alarm went missing.
- The Social0 CLI and MCP server work against your instance. Agents like Claude can draft and schedule for you.
- Tokens are encrypted at rest (AES-GCM). There's one admin password, stored as a Worker secret.

Not included (hosted Social0 only): teams and workspaces, analytics, inbox, auto-plug and auto-repost, webhooks.

## Deploy

### Option 1: the button

1. Click **Deploy to Cloudflare** above. Cloudflare copies this repo into your GitHub account and creates the Worker, the D1 database and the R2 bucket.
2. When it asks for secrets, set:
   - `ADMIN_PASSWORD`: the password you'll sign in with (12+ characters).
   - `ENCRYPTION_KEY`: any long random string. Run `openssl rand -base64 32` to make one. **Don't lose it.** Your connected accounts can't be decrypted without it.
3. Open your `*.workers.dev` URL and sign in.

If you skipped the secrets, add them in the Cloudflare dashboard under **Workers & Pages > social0 > Settings > Variables and Secrets** with the type **Secret**, then reload.

### Option 2: from a terminal

```bash
git clone https://github.com/indiefleet/social0-cf && cd social0-cf
npm install
npm run setup
```

`npm run setup` logs you in to Cloudflare, asks for an admin password (or generates one), deploys, and sets both secrets. It works on macOS, Linux and Windows, and it's safe to run again: it never replaces an existing `ENCRYPTION_KEY`, and leaving the password empty keeps your current one.

**R2 note:** Cloudflare asks you to enable R2 once per account (Dashboard > R2). That needs a card on file, but the free tier (10 GB storage) is $0.

### Updating

With the button, your copy of the repo redeploys on every push. It is a copy, not a GitHub fork, so there is no **Sync fork** button. Clone it and merge the new version:

```bash
git clone https://github.com/<you>/<your-copy> && cd <your-copy>
git remote add upstream https://github.com/indiefleet/social0-cf
git fetch upstream
git merge upstream/main --allow-unrelated-histories -X theirs --no-commit
git diff --cached wrangler.jsonc   # your own name, database_name, database_id and bucket_name must stay: put them back if they changed
git commit -am "Update Social0" && git push
```

If you deployed from a terminal:

```bash
git pull --autostash && npm install && npm run deploy
```

The database schema upgrades itself on the first request after a deploy. Before you go back to an older version, wait until no post shows "Publishing": the older code would upload a Facebook video that is still being processed again.

## Connect your platforms

Every platform except Bluesky needs you to create your own developer app. Because only you use it, it stays in **development/test mode** and never needs app review. Step-by-step guides are at **[docs.social0.app/self-host](https://docs.social0.app/self-host)**.

| Platform | What you need | Test-mode limits to know |
| --- | --- | --- |
| Bluesky | Handle + [app password](https://bsky.app/settings/app-passwords) | None. Free. Images up to 2 MB each (the current lexicon limit). |
| X | Your own X developer app (OAuth 2.0 client ID + secret) | X's API is **pay-per-use**: you buy credits upfront and each post costs about $0.015 ($0.20 if it contains a link). No free tier. |
| LinkedIn | A LinkedIn app with *Share on LinkedIn* + *Sign In with OpenID Connect* | Self-serve, no review. Tokens last 60 days, so you reconnect about every two months. Personal profile only. |
| Threads | A Meta app with the Threads use case; add yourself as a **Threads Tester** | Can only post to tester accounts (that's you). 250 posts/day. |
| Instagram | A Meta app with *Instagram API with Instagram Login*; your account added as a tester | Professional (Business/Creator) account required. 100 API posts/day. Images must be JPEG. Every post needs media. |
| Facebook Pages | A Meta app with Facebook Login; you're an admin of the app and the Page | Works for Pages you manage. Page tokens don't expire. |
| TikTok | A TikTok developer app with Login Kit + Content Posting API; your account in the sandbox | Until TikTok audits your app, posts are **private (only you can see them)**. Video only. |

## Use it from the CLI or an AI agent

Create an API key under **Settings > API keys**, then:

```bash
export SOCIAL0_API_URL=https://social0.<you>.workers.dev
export SOCIAL0_API_KEY=sk_live_...
npx social0 accounts
npx social0 schedule --content "Hello from my own Cloudflare" --platform bluesky --time "tomorrow 9am"
```

For Claude Desktop, Cursor and other MCP clients, use [`@social0/mcp`](https://www.npmjs.com/package/@social0/mcp) with the same two variables:

```json
{
  "mcpServers": {
    "social0": {
      "command": "npx",
      "args": ["-y", "@social0/mcp"],
      "env": { "SOCIAL0_API_URL": "https://social0.<you>.workers.dev", "SOCIAL0_API_KEY": "sk_live_..." }
    }
  }
}
```

## Free plan limits

Measured on a Workers Free account before building this:

| Limit | What it means here |
| --- | --- |
| 100 MB request body | Uploads max out at 100 MB. |
| 10 ms CPU per request | The dashboard and API usually use 2–10 ms (`wrangler tail` on a fresh Free-plan deploy showed a few warm requests up to about 25 ms, with no `exceededCpu` errors). |
| 30 s CPU per Durable Object alarm | Each publish step runs inside an alarm. Big videos upload in chunks across several alarms. |
| 50 subrequests per invocation | Publish steps keep under 45 calls and resume in the next alarm. |
| 100k requests/day, 5 GB D1, 10 GB R2 | Far more than one person's posting needs. |

## Hiding the social0.app link

The dashboard shows a small "Need teams or more platforms?" link. Set the `SHOW_SOCIAL0_LINK` variable to `false` to hide it.

## Development

```bash
cp .dev.vars.example .dev.vars   # set ADMIN_PASSWORD and ENCRYPTION_KEY
npm install
npm run dev        # Worker + built SPA on http://localhost:8787
npm run dev:web    # Vite dev server for the dashboard, proxying /api to the Worker
npm test           # unit tests
BASE=http://localhost:8787 ADMIN_PASSWORD=... node scripts/smoke.mjs   # end-to-end smoke test
```

Layout: `src/` is the Worker (Hono routes, D1 store, the `Delivery` Durable Object, and one file per platform in `src/platforms/`). `web/` is the React dashboard, built into `dist/` and served as static assets.

## License

[AGPL-3.0](LICENSE), same as Social0. If you run a modified version as a service for others, you have to share your changes.
