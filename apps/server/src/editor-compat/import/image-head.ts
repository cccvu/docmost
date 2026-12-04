/**
 * wiki-v2 issue 1032 — an imported image's natural size, read from at most 1 MiB of the file.
 *
 * Fork-owned; runs in the converter child (attachment-rewrite.ts). Upstream read the WHOLE file (`fs.readFile`) for
 * every `<img>` without a width, and `image-dimensions` copies it again, so one page of large images held gigabytes.
 * Here each file is read in bounded pieces, at most `maxBytesPerFile` bytes in all, and the answer is the one
 * `imageDimensionsFromData` gives for the whole file:
 *   - a file no larger than the first read (64 KiB), or no larger than 1 MiB: the whole file, exactly as upstream;
 *   - PNG, GIF, WebP: their size sits in the first 30 bytes, so the first 64 KiB give the same answer;
 *   - JPEG: the size is in the SOF segment, which may follow large APP (EXIF, ICC, XMP) segments. The segments are
 *     walked as `image-dimensions` walks them (same offsets, same refusals), reading only each segment's 2-byte marker
 *     and length (in 4 KiB windows), never the payloads it skips, within the byte budget;
 *   - anything else (AVIF, HEIC): the first 1 MiB, where their `meta` box sits in practice.
 * A file whose answer needs more than the budget gets no size (the caller's default width), never a longer read.
 */
import { promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import { imageDimensionsFromData } from 'image-dimensions';

export interface ImageHeadLimits {
  /** The first read of every file. */
  headBytes: number;
  /** The most bytes read from one file in all. */
  maxBytesPerFile: number;
  /** One read of the JPEG segment walk. */
  windowBytes: number;
}

export const IMAGE_HEAD_LIMITS: Readonly<ImageHeadLimits> = Object.freeze({
  headBytes: 64 * 1024,
  maxBytesPerFile: 1024 * 1024,
  windowBytes: 4 * 1024,
});

export interface ImageSize {
  width: number;
  height: number;
}

/** Bytes and reads spent (specs). */
export const imageHeadStats = { bytesRead: 0, reads: 0 };

const isJpeg = (b: Uint8Array) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Uint8Array) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isGif = (b: Uint8Array) => b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
const isWebp = (b: Uint8Array) =>
  b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45;

function fromData(bytes: Uint8Array): ImageSize | undefined {
  const d = imageDimensionsFromData(bytes);
  return d ? { width: d.width, height: d.height } : undefined;
}

class BoundedReader {
  private budget: number;
  private winPos = 0;
  private win: Buffer = Buffer.alloc(0);

  constructor(
    private readonly fh: FileHandle,
    readonly size: number,
    private readonly limits: ImageHeadLimits,
  ) {
    this.budget = limits.maxBytesPerFile;
  }

  /** The JPEG walk starts from the bytes already read. */
  seed(pos: number, bytes: Buffer): void {
    this.winPos = pos;
    this.win = bytes;
  }

  get left(): number {
    return this.budget;
  }

  /** Up to `len` bytes at `pos` (fewer at the end of the file or of the budget). */
  async read(pos: number, len: number): Promise<Buffer> {
    const n = Math.max(0, Math.min(len, this.size - pos, this.budget));
    if (n === 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await this.fh.read(buf, 0, n, pos);
    this.budget -= bytesRead;
    imageHeadStats.bytesRead += bytesRead;
    imageHeadStats.reads++;
    return buf.subarray(0, bytesRead);
  }

  /** A big-endian uint16 at `pos` (the caller checked it lies inside the file), or null when the budget is spent. */
  async u16(pos: number): Promise<number | null> {
    if (pos < this.winPos || pos + 2 > this.winPos + this.win.length) {
      this.win = await this.read(pos, this.limits.windowBytes);
      this.winPos = pos;
      if (this.win.length < 2) return null;
    }
    return this.win.readUInt16BE(pos - this.winPos);
  }
}

const SOF0 = 0xffc0;
const SOF3 = 0xffc3;

/**
 * `image-dimensions`' JPEG walk (types/jpeg.js) over the whole file, reading only the bytes it inspects. Returns the
 * size, `undefined` where the library returns nothing, and `null` when the budget ran out first.
 */
async function walkJpeg(r: BoundedReader): Promise<ImageSize | undefined | null> {
  const size = r.size;
  let offset = 2; // Start after the SOI marker.
  while (size >= offset + 2) {
    const marker = await r.u16(offset);
    if (marker === null) return null;
    offset += 2;
    if (marker >= SOF0 && marker <= SOF3) {
      if (size < offset + 7) return undefined; // height (offset + 3) or width (offset + 5) past the end
      const height = await r.u16(offset + 3);
      const width = await r.u16(offset + 5);
      if (height === null || width === null) return null;
      return { width, height };
    }
    if (size < offset + 2) return undefined; // Unexpected EOF when reading segment length.
    const segmentLength = await r.u16(offset);
    if (segmentLength === null) return null;
    offset += segmentLength;
    if (offset > size) return undefined;
  }
  return undefined;
}

/**
 * The natural size of the image at `abs`, as `imageDimensionsFromData(await fs.readFile(abs))` gives it (see the
 * header for the one difference: a file whose answer lies past the budget gets none). Any I/O error is no size.
 */
export async function readImageSize(
  abs: string,
  limits: ImageHeadLimits = IMAGE_HEAD_LIMITS,
): Promise<ImageSize | undefined> {
  let fh: FileHandle | undefined;
  try {
    fh = await fs.open(abs, 'r');
    const { size } = await fh.stat();
    const r = new BoundedReader(fh, size, limits);
    const head = await r.read(0, Math.min(size, limits.headBytes));
    if (head.length === size) return fromData(head);
    if (isPng(head) || isGif(head) || isWebp(head)) {
      const fixed = fromData(head);
      if (fixed) return fixed;
    }
    if (size <= limits.maxBytesPerFile) {
      // The whole file, as upstream read it.
      const rest = await r.read(head.length, size - head.length);
      return head.length + rest.length === size ? fromData(Buffer.concat([head, rest])) : undefined;
    }
    if (isJpeg(head)) {
      r.seed(0, head);
      const walked = await walkJpeg(r);
      if (walked) return walked;
      if (walked === null) return undefined; // the budget ran out before the answer
      return fromData(head); // no SOF: the other formats' signatures, read from the head
    }
    return fromData(Buffer.concat([head, await r.read(head.length, r.left)]));
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** `readImageSize`, once per file for the life of the cache (one page's pass). */
export function cachedImageSize(
  cache: Map<string, Promise<ImageSize | undefined>>,
  abs: string,
  limits?: ImageHeadLimits,
): Promise<ImageSize | undefined> {
  let pending = cache.get(abs);
  if (!pending) {
    pending = readImageSize(abs, limits);
    cache.set(abs, pending);
  }
  return pending;
}
