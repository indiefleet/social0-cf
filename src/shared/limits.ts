import type { PlatformId } from "./api";

/** Counts characters the way the Worker validates posts: user-perceived characters (graphemes). */
export function countChars(text: string): number {
  let n = 0;
  for (const _ of new Intl.Segmenter().segment(text)) n++;
  return n;
}

/** Their publishers measure text in UTF-16 units: over the cap LinkedIn refuses it and the others would cut it. */
const UTF16_COUNTED: readonly PlatformId[] = ["linkedin", "threads", "instagram", "tiktok"];

/** The length of `text` as this platform's publisher measures it. */
export function countFor(platform: PlatformId, text: string): number {
  return UTF16_COUNTED.includes(platform) ? text.length : countChars(text);
}

/** Upload types the Worker accepts (src/lib/media.ts checkUpload). */
export const UPLOAD_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export const UPLOAD_VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"] as const;

const MB = 1024 * 1024;
/** Largest still image each publisher accepts (src/platforms/*). Others take what the composer sends. */
const IMAGE_BYTE_CAPS: Partial<Record<PlatformId, { still: number; gif: number }>> = {
  bluesky: { still: 2_000_000, gif: 2_000_000 },
  x: { still: 5 * MB, gif: 15 * MB },
};
/** What the composer shrinks images to when no selected platform needs less. */
export const DEFAULT_IMAGE_CAP = 8 * MB;

/** The byte size an image of this type must fit to be accepted by every one of these platforms. */
export function imageByteCap(platforms: readonly PlatformId[], mime: string): number {
  const kind = mime === "image/gif" ? "gif" : "still";
  return Math.min(DEFAULT_IMAGE_CAP, ...platforms.map((p) => IMAGE_BYTE_CAPS[p]?.[kind] ?? DEFAULT_IMAGE_CAP));
}

/** Why this platform's publisher would refuse these files (reads after its name), or null. */
export function mediaProblem(platform: PlatformId, media: readonly { mime: string; size: number }[]): string | null {
  const images = media.filter((m) => m.mime.startsWith("image/"));
  for (const m of images) {
    const cap = IMAGE_BYTE_CAPS[platform]?.[m.mime === "image/gif" ? "gif" : "still"];
    if (cap && m.size > cap) return `accepts ${m.mime === "image/gif" ? "GIFs" : "images"} up to ${cap % MB ? cap / 1_000_000 : cap / MB} MB.`;
  }
  if (platform === "x" && images.length > 1 && images.some((m) => m.mime === "image/gif")) return "allows a GIF only on its own.";
  if (platform === "linkedin") {
    if (images.some((m) => m.mime === "image/webp")) return "accepts JPG, PNG and GIF images only.";
    if (media.some((m) => m.mime.startsWith("video/") && m.mime !== "video/mp4")) return "accepts MP4 video only.";
  }
  return null;
}
