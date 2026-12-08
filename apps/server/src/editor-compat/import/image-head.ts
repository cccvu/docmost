/**
 * wiki-v2 issue 1032 — an imported image's natural size, read from at most 1 MiB of the file.
 *
 * Fork-owned; runs in the converter child (attachment-rewrite.ts). Upstream read the WHOLE file (`fs.readFile`) for
 * every `<img>` without a width, so one page of large images held gigabytes. Here `image-dimensions`' own stream API
 * reads the file's first `maxBytes` (1 MiB) in 64 KiB chunks and stops at the first chunk that answers:
 *   - a file of at most 1 MiB gets the answer upstream's whole-file read gave (a prefix answers only once the bytes it
 *     reads are in it, so an answer on a prefix is the whole file's);
 *   - a larger file gets the answer its first 1 MiB holds: PNG, GIF and WebP carry their size in the first 30 bytes,
 *     JPEG in the SOF segment (behind the APP segments: EXIF, ICC, XMP), AVIF/HEIC in the `meta` box near the start.
 *     A file whose size lies past 1 MiB (a JPEG with over 1 MiB of APP segments, or an AVIF/HEIC file that stores its
 *     `mdat` box before `meta`) gets none: the caller's default width.
 */
import { createReadStream } from 'fs';
import { Readable } from 'stream';
import { imageDimensionsFromStream } from 'image-dimensions';

/** The most bytes read from one file. */
export const IMAGE_HEAD_MAX_BYTES = 1024 * 1024;

const CHUNK_BYTES = 64 * 1024;

export interface ImageSize {
  width: number;
  height: number;
}

/** The natural size of the image at `abs` from its first `maxBytes` bytes; any I/O error or unknown format is none. */
export async function readImageSize(abs: string, maxBytes: number = IMAGE_HEAD_MAX_BYTES): Promise<ImageSize | undefined> {
  const file = createReadStream(abs, { start: 0, end: maxBytes - 1, highWaterMark: CHUNK_BYTES });
  try {
    // Node's web stream and the DOM lib's `ReadableStream` type differ only in BYOB reader typing, which the library
    // never uses (it reads with `for await`).
    const web = Readable.toWeb(file) as unknown as Parameters<typeof imageDimensionsFromStream>[0];
    const d = await imageDimensionsFromStream(web);
    return d ? { width: d.width, height: d.height } : undefined;
  } catch {
    return undefined;
  } finally {
    file.destroy();
  }
}

/** `readImageSize`, once per file for the life of the cache (one page's pass). */
export function cachedImageSize(
  cache: Map<string, Promise<ImageSize | undefined>>,
  abs: string,
): Promise<ImageSize | undefined> {
  let pending = cache.get(abs);
  if (!pending) {
    pending = readImageSize(abs);
    cache.set(abs, pending);
  }
  return pending;
}
