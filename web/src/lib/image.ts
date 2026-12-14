import { UPLOAD_IMAGE_TYPES } from "../../../src/shared/limits";

const ACCEPTED: readonly string[] = UPLOAD_IMAGE_TYPES;

/**
 * Downscale/re-encode an image in the browser until it fits maxBytes. Returns the
 * original if it already fits and is a type the Worker accepts; anything else the
 * browser can decode (AVIF, BMP, HEIC on Safari) is converted to JPEG.
 */
export async function fitImage(file: File, maxBytes: number): Promise<{ blob: Blob; name: string }> {
  if (file.size <= maxBytes && ACCEPTED.includes(file.type)) return { blob: file, name: file.name };
  // Canvas flattens animation, so an oversized GIF cannot be shrunk here.
  if (file.type === "image/gif") throw new Error(`${file.name} is an animated GIF over ${fmtMB(maxBytes)}. Use a smaller GIF or a video.`);
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error(`${file.name} could not be read as an image. Use JPEG, PNG, GIF or WebP.`);

  let scale = Math.min(1, 4096 / Math.max(bmp.width, bmp.height));
  for (let attempt = 0; attempt < 8; attempt++) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#fff"; // JPEG has no alpha
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    for (const q of [0.9, 0.8, 0.7, 0.55]) {
      const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", q));
      if (blob && blob.size <= maxBytes) {
        bmp.close();
        return { blob, name: file.name.replace(/\.\w+$/, "") + ".jpg" };
      }
    }
    scale *= 0.8;
  }
  bmp.close();
  throw new Error(`${file.name} could not be compressed under ${fmtMB(maxBytes)}.`);
}

export const fmtMB = (b: number) => `${+(b / 1048576).toFixed(1)} MB`;
