import type { PlatformId } from "./api";

/**
 * One-line, verified test-mode limits shown in the Connections drawer, plus the
 * docs page for each platform. Keep each note short and sourced in the docs page.
 */
export const PLATFORM_NOTES: Record<PlatformId, { minutes: number; note: string; docsUrl: string }> = {
  bluesky: { minutes: 2, note: "No developer app needed. Use an App Password. Up to 4 images per post, 2 MB each.", docsUrl: "https://docs.social0.app/self-host/bluesky" },
  x: { minutes: 10, note: "Pay-per-use: about $0.015 per post, $0.20 if it has a link. You buy credits first.", docsUrl: "https://docs.social0.app/self-host/x" },
  linkedin: { minutes: 10, note: "No review needed, but tokens last 60 days, so you reconnect about every two months.", docsUrl: "https://docs.social0.app/self-host/linkedin" },
  threads: { minutes: 15, note: "Only Threads Testers on your app can connect, which is fine for you. 250 posts a day.", docsUrl: "https://docs.social0.app/self-host/threads" },
  instagram: { minutes: 15, note: "Needs a public professional account added as tester. 100 API posts a day.", docsUrl: "https://docs.social0.app/self-host/instagram" },
  facebook: { minutes: 15, note: "You need a role on both the Page and the app. Dev mode only works for people with a role.", docsUrl: "https://docs.social0.app/self-host/facebook" },
  tiktok: { minutes: 15, note: "Unaudited apps can only post as Only me (private), for up to 5 users a day.", docsUrl: "https://docs.social0.app/self-host/tiktok" },
};
