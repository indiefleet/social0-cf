import type { PlatformId } from "./api";

/** Counts characters the way the Worker validates posts: user-perceived characters (graphemes). */
export function countChars(text: string): number {
  let n = 0;
  for (const _ of new Intl.Segmenter().segment(text)) n++;
  return n;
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
