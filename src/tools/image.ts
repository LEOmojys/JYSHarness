import type { ImageBlock } from "../core/types.ts";

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/** Bounded, signature-checked image attachments. Never interpret URLs or SVG. */
export function toolImage(bytes: Buffer): ImageBlock | undefined {
  if (bytes.length > MAX_IMAGE_BYTES || bytes.length < 12) return;
  const signature = bytes.subarray(0, 12).toString("hex");
  let mediaType: string;
  if (signature.startsWith("89504e470d0a1a0a") && bytes.subarray(-8, -4).toString() === "IEND") mediaType = "image/png";
  else if (signature.startsWith("ffd8ff") && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) mediaType = "image/jpeg";
  else if (/^52494646.{8}57454250$/.test(signature) && bytes.readUInt32LE(4) + 8 === bytes.length) mediaType = "image/webp";
  else return;
  return { type: "image", mediaType, data: bytes.toString("base64") };
}
