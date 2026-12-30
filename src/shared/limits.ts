import type { PlatformId } from "./api";

/** Counts characters the way the Worker validates posts: user-perceived characters (graphemes). */
export function countChars(text: string): number {
  let n = 0;
  for (const _ of new Intl.Segmenter().segment(text)) n++;
  return n;
}

/** Their publishers measure text in UTF-16 units: over the cap LinkedIn refuses it and the others would cut it. */
const UTF16_COUNTED: readonly PlatformId[] = ["linkedin", "instagram", "tiktok"];

/** Code points X counts as one character; every other one counts as two. */
const X_SINGLE: readonly [from: number, to: number][] = [[0, 0x10ff], [0x2000, 0x200d], [0x2010, 0x201f], [0x2032, 0x2037]];
const X_LINK_LENGTH = 23;
/** X also turns a domain without https:// into a link. These are the usual endings; X knows them all. */
const X_LINK =
  /(?<![a-z0-9@$#])https?:\/\/[!-~]+|(?<![a-z0-9@$#_./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|edu|gov|info|biz|io|ai|app|dev|co|me|tv|gg|fm|so|sh|to|ly|xyz|tech|online|site|store|shop|blog|cloud|design|studio|agency|news|live|page|link|club|world|today|life|uk|us|eu|de|fr|es|it|nl|ch|at|be|se|no|dk|fi|pl|pt|ie|in|jp|cn|kr|br|mx|ca|au|nz|za|ru|tr)(?![a-z0-9@_-])(?::\d+)?(?:\/[!-~]*)?/gi;

/** X's weighted length: a link or domain is 23 whatever its real length, an emoji 2, a Chinese, Japanese or Korean character 2. */
function countX(text: string): number {
  let n = 0;
  const rest = text.normalize("NFC").replace(X_LINK, (link) => {
    n += X_LINK_LENGTH;
    return (link.includes("(") ? /[.,;:!?'"\]]*$/ : /[.,;:!?'")\]]*$/).exec(link)![0];
  });
  for (const { segment } of new Intl.Segmenter().segment(rest)) {
    const points = [...segment].map((ch) => ch.codePointAt(0)!);
    const emoji = EMOJI.test(segment) && (points.length > 1 || points[0] > 0x10ff);
    if (emoji) n += 2;
    else for (const p of points) n += X_SINGLE.some(([from, to]) => p >= from && p <= to) ? 1 : 2;
  }
  return n;
}

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;

/** Threads counts an emoji as its UTF-8 bytes (developers.facebook.com/docs/threads/posts). */
function countThreads(text: string): number {
  let n = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    const emoji = EMOJI.test(segment) && (segment.length > 1 || segment > "\u10ff");
    n += emoji ? new TextEncoder().encode(segment).length : segment.length;
  }
  return n;
}

/** The length of `text` as this platform's publisher measures it. */
export function countFor(platform: PlatformId, text: string): number {
  if (platform === "x") return countX(text);
  if (platform === "threads") return countThreads(text);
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

const IMAGE_TYPES: Partial<Record<PlatformId, readonly string[]>> = {
  instagram: ["image/jpeg"],
  threads: ["image/jpeg", "image/png"],
  facebook: ["image/jpeg", "image/png", "image/gif"],
  linkedin: ["image/jpeg", "image/png", "image/gif"],
};
/** Image types all of these platforms document; the composer converts the others to JPEG. */
export function imageTypesFor(platforms: readonly PlatformId[]): string[] {
  return UPLOAD_IMAGE_TYPES.filter((t) => platforms.every((p) => IMAGE_TYPES[p]?.includes(t) ?? true));
}

/** Why this platform's publisher would refuse these files (reads after its name), or null. */
export function mediaProblem(platform: PlatformId, media: readonly { mime: string; size: number }[]): string | null {
  const images = media.filter((m) => m.mime.startsWith("image/"));
  for (const m of images) {
    const cap = IMAGE_BYTE_CAPS[platform]?.[m.mime === "image/gif" ? "gif" : "still"];
    if (cap && m.size > cap) return `accepts ${m.mime === "image/gif" ? "GIFs" : "images"} up to ${cap % MB ? cap / 1_000_000 : cap / MB} MB.`;
  }
  if (platform === "x" && images.length > 1 && images.some((m) => m.mime === "image/gif")) return "allows a GIF only on its own.";
  if (platform === "instagram" || platform === "threads") {
    // Instagram documents JPEG only, but PNG is let through: it was never seen refused here.
    if (images.some((m) => m.mime !== "image/jpeg" && m.mime !== "image/png")) return "accepts JPG and PNG images only.";
    if (media.some((m) => m.mime === "video/webm")) return "accepts MP4 and MOV video only.";
  }
  if (platform === "facebook" && images.some((m) => m.mime === "image/webp")) return "accepts JPG, PNG and GIF images only.";
  if (platform === "linkedin") {
    if (images.some((m) => m.mime === "image/webp")) return "accepts JPG, PNG and GIF images only.";
    if (media.some((m) => m.mime.startsWith("video/") && m.mime !== "video/mp4")) return "accepts MP4 video only.";
  }
  return null;
}
