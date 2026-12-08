/**
 * wiki-v2 issue 1032 — the SVG an imported Draw.io diagram is stored as, written as a stream.
 *
 * Fork-owned; runs on the engine at upload time (import-attachment.service.ts). Upstream's `createDrawioSvg` read the
 * `.drawio` file and its PNG preview whole, base64-encoded both into one string and held the resulting Buffer until
 * the page's uploads ran: about 7 times the two files' size in memory per diagram (365 MB for a 50 MB pair, measured),
 * for every diagram of the page at once, and a pair past about 384 MB failed on the string length. It does no parsing,
 * only reads, UTF-8 decoding and base64, so it needs no DOM and no converter: this stream produces the SAME bytes in
 * constant memory, 64 KiB at a time:
 *   - the `.drawio` text is decoded as UTF-8 and encoded again (upstream's `readFile(…, 'utf-8')` then
 *     `Buffer.from(…)`), with a `StringDecoder` so a character split across reads, and any invalid byte (U+FFFD), come
 *     out exactly as one whole-file decode gives them;
 *   - both files are base64-encoded in chunks that are multiples of 3 bytes, which concatenate to the whole-file
 *     encoding;
 *   - a PNG preview that cannot be opened leaves the `<image>` out, as upstream's caught read did.
 *   - a read error after a file opened fails that diagram's upload, and so the import, naming the file (wiki-v2 issue
 *     1055); upstream's caught read of the preview dropped only the `<image>` in that case.
 * `bytes()` is the stream's length once it has ended: the attachment row's `fileSize` (upstream `svgBuffer.length`).
 */
import { promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import { Readable } from 'stream';
import { StringDecoder } from 'string_decoder';

const CHUNK = 64 * 1024; // a multiple of 3 is not needed: leftovers carry over

// Upstream's template, byte for byte (note the space after the first xmlns value).
const SVG_HEAD =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '      <svg xmlns="http://www.w3.org/2000/svg" \n' +
  '      xmlns:xlink="http://www.w3.org/1999/xlink"\n' +
  '      width="600"\n' +
  '      height="400"\n' +
  '      viewBox="0 0 600 400"\n' +
  '      content="';
const IMAGE_HEAD = '<image href="data:image/png;base64,';
const IMAGE_TAIL = '" width="100%" height="100%"/>';

async function* chunksOf(fh: FileHandle): AsyncGenerator<Buffer> {
  for (;;) {
    const buf = Buffer.allocUnsafe(CHUNK);
    const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
    if (bytesRead === 0) return;
    yield buf.subarray(0, bytesRead);
  }
}

/** Upstream's `Buffer.from(await fs.readFile(p, 'utf-8'))`, chunk by chunk. */
async function* utf8RoundTrip(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const decoder = new StringDecoder('utf8');
  for await (const chunk of chunks) {
    const text = decoder.write(chunk);
    if (text) yield Buffer.from(text, 'utf8');
  }
  const tail = decoder.end();
  if (tail) yield Buffer.from(tail, 'utf8');
}

/** The base64 encoding of the concatenated chunks, as ASCII chunks. */
async function* base64Of(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let carry: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const whole = bytes.length - (bytes.length % 3);
    if (whole > 0) yield Buffer.from(bytes.subarray(0, whole).toString('base64'), 'latin1');
    carry = Buffer.from(bytes.subarray(whole));
  }
  if (carry.length) yield Buffer.from(carry.toString('base64'), 'latin1');
}

export interface DrawioSvgStream {
  stream: Readable;
  /** Bytes the stream has produced (its full length once it has ended). */
  bytes(): number;
  /** Whether the PNG preview could not be opened, so the SVG has no `<image>` (known once the stream has started). */
  previewMissing(): boolean;
}

/** The diagram's SVG (upstream `createDrawioSvg(drawioPath, pngPath)`), as a stream. */
export function drawioSvgStream(drawioPath: string, pngPath?: string): DrawioSvgStream {
  let produced = 0;
  let previewMissing = false;

  async function* svg(): AsyncGenerator<Buffer> {
    const drawio = await fs.open(drawioPath, 'r');
    let png: FileHandle | undefined;
    try {
      if (pngPath) {
        try {
          png = await fs.open(pngPath, 'r');
          if (!(await png.stat()).isFile()) throw new Error('not a file');
        } catch {
          await png?.close().catch(() => undefined);
          png = undefined;
          previewMissing = true; // upstream: "Could not read PNG file for Draw.io diagram", no <image>
        }
      }
      yield Buffer.from(SVG_HEAD, 'utf8');
      yield* base64Of(utf8RoundTrip(chunksOf(drawio)));
      yield Buffer.from('">', 'utf8');
      if (png) {
        yield Buffer.from(IMAGE_HEAD, 'utf8');
        yield* base64Of(chunksOf(png));
        yield Buffer.from(IMAGE_TAIL, 'utf8');
      }
      yield Buffer.from('</svg>', 'utf8');
    } finally {
      await drawio.close().catch(() => undefined);
      await png?.close().catch(() => undefined);
    }
  }

  async function* counted(): AsyncGenerator<Buffer> {
    for await (const chunk of svg()) {
      produced += chunk.length;
      yield chunk;
    }
  }

  return { stream: Readable.from(counted()), bytes: () => produced, previewMissing: () => previewMissing };
}
