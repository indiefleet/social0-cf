import type { Platform, PlatformId } from "./types";
import { bluesky } from "./bluesky";
import { x } from "./x";
import { linkedin } from "./linkedin";
import { threads } from "./threads";
import { instagram } from "./instagram";
import { facebook } from "./facebook";
import { tiktok } from "./tiktok";

export const PLATFORMS: Record<PlatformId, Platform> = { bluesky, x, linkedin, threads, instagram, facebook, tiktok };
export const PLATFORM_ORDER: PlatformId[] = ["bluesky", "x", "linkedin", "threads", "instagram", "facebook", "tiktok"];

export function getPlatform(id: string): Platform | null {
  return (PLATFORMS as Record<string, Platform>)[id] ?? null;
}
