import * as fs from 'fs';
import { promises as fsp, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { imageDimensionsFromData } from 'image-dimensions';
import { cachedImageSize, IMAGE_HEAD_MAX_BYTES, type ImageSize, readImageSize } from './image-head';

/**
 * wiki-v2 issue 1032: an imported image's size is read from at most 1 MiB of the file (image-head.ts), with
 * `image-dimensions`' stream API, and is the whole-file answer for every file of at most 1 MiB.
 */

const MiB = 1024 * 1024;
const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const SCRATCH = mkdtempSync(path.join(os.tmpdir(), 'ccc-image-head-'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function scratchFile(name: string, bytes: Buffer): string {
  const abs = path.join(SCRATCH, name);
  writeFileSync(abs, bytes);
  return abs;
}

/** A JPEG whose SOF0 segment follows `appSegments` APP1 segments of `appLength` bytes each. */
function jpegLayout(appSegments: number, appLength: number, width: number, height: number) {
  const parts: Array<{ at: number; bytes: Buffer }> = [{ at: 0, bytes: Buffer.from([0xff, 0xd8]) }];
  let offset = 2;
  for (let i = 0; i < appSegments; i++) {
    parts.push({ at: offset, bytes: Buffer.from([0xff, 0xe1, appLength >> 8, appLength & 0xff]) });
    offset += 2 + appLength;
  }
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03]);
  parts.push({ at: offset, bytes: sof });
  return { parts, end: offset + sof.length };
}

async function writeSparse(name: string, size: number, parts: Array<{ at: number; bytes: Buffer }>): Promise<string> {
  const abs = path.join(SCRATCH, name);
  const fh = await fsp.open(abs, 'w');
  try {
    await fh.truncate(size); // sparse where the file system supports it
    for (const p of parts) await fh.write(p.bytes, 0, p.bytes.length, p.at);
  } finally {
    await fh.close();
  }
  return abs;
}

/** The bytes every `fs.read` (what a file read stream calls) returns while `fn` runs, and any whole-file read. */
async function countFileBytes<T>(fn: () => Promise<T>): Promise<{ result: T; bytes: number; reads: number; wholeFileReads: number }> {
  let bytes = 0;
  let reads = 0;
  const realRead = fs.read;
  const readSpy = jest.spyOn(fs, 'read').mockImplementation(((...args: unknown[]) => {
    const cb = args[args.length - 1] as (err: unknown, n: number, buf: unknown) => void;
    (realRead as (...a: unknown[]) => void)(...args.slice(0, -1), (err: unknown, n: number, buf: unknown) => {
      if (!err) {
        bytes += n;
        reads++;
      }
      cb(err, n, buf);
    });
  }) as typeof fs.read);
  const readFileSpy = jest.spyOn(fsp, 'readFile');
  const syncSpy = jest.spyOn(fs, 'readFileSync');
  try {
    const result = await fn();
    return { result, bytes, reads, wholeFileReads: readFileSpy.mock.calls.length + syncSpy.mock.calls.length };
  } finally {
    readSpy.mockRestore();
    readFileSpy.mockRestore();
    syncSpy.mockRestore();
  }
}

const sizeOf = (bytes: Buffer): ImageSize | undefined => {
  const d = imageDimensionsFromData(new Uint8Array(bytes));
  return d ? { width: d.width, height: d.height } : undefined;
};

describe('image sizes are read from at most 1 MiB of the file (wiki-v2 issue 1032)', () => {
  it('the golden JPEG (SOF past 128 KB of APP segments): the whole-file answer, width 80', async () => {
    const abs = path.join(FIXTURES, 'zip-generic', 'assets', 'big-exif.jpg');
    const whole = sizeOf(readFileSync(abs));
    expect(whole?.width).toBe(80);
    const { result, wholeFileReads } = await countFileBytes(() => readImageSize(abs));
    expect(result).toEqual(whole);
    expect(wholeFileReads).toBe(0);
  });

  it('a 200 MB JPEG whose SOF lies past 900 KB of APP segments: found, within 1 MiB', async () => {
    const { parts } = jpegLayout(14, 0xffff, 1110, 291);
    const abs = await writeSparse('big.jpg', 200 * MiB, parts);
    const { result, bytes } = await countFileBytes(() => readImageSize(abs));
    expect(result).toEqual({ width: 1110, height: 291 });
    expect(bytes).toBeGreaterThan(900 * 1024); // it really did read that far
    expect(bytes).toBeLessThanOrEqual(MiB);
  });

  it('a 200 MB PNG: the first chunk only', async () => {
    const header = Buffer.from('89504e470d0a1a0a0000000d49484452000003e8000002bc08060000', 'hex');
    const abs = await writeSparse('big.png', 200 * MiB, [{ at: 0, bytes: header }]);
    const { result, bytes, reads } = await countFileBytes(() => readImageSize(abs));
    expect(result).toEqual({ width: 1000, height: 700 });
    expect(bytes).toBe(64 * 1024);
    expect(reads).toBe(1);
  });

  it('a 200 MB file whose size lies past 1 MiB, or of no known kind: no size, never more than 1 MiB', async () => {
    const zeros = await writeSparse('zeros.bin', 200 * MiB, []);
    const ftyp = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63]);
    const heic = await writeSparse('big.heic', 200 * MiB, [{ at: 0, bytes: ftyp }]);
    const deep = await writeSparse('deep.jpg', 200 * MiB, jpegLayout(25, 0xffff, 10, 10).parts); // SOF at ~1.6 MB
    for (const abs of [zeros, heic, deep]) {
      const { result, bytes } = await countFileBytes(() => readImageSize(abs));
      expect(result).toBeUndefined();
      expect(bytes).toBeLessThanOrEqual(MiB);
    }
  });

  it('files of at most 1 MiB get image-dimensions’ whole-file answer (random JPEG layouts, truncations)', async () => {
    let seed = 1032;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    let found = 0;
    for (let i = 0; i < 200; i++) {
      const chunks: number[] = [0xff, 0xd8];
      const segments = 5 + rand(60);
      for (let s = 0; s < segments; s++) {
        const len = rand(10) === 0 ? rand(2) : 2 + rand(8000);
        const marker = rand(25) === 0 ? 0xc0 + rand(4) : 0xe0 + rand(16);
        chunks.push(0xff, marker, len >> 8, len & 0xff);
        for (let k = 2; k < len; k++) chunks.push(rand(256));
      }
      let bytes = Buffer.from(chunks);
      if (rand(4) === 0) bytes = bytes.subarray(0, Math.max(3, rand(bytes.length)));
      const expected = sizeOf(bytes);
      expect(await readImageSize(scratchFile(`rand-${i}.jpg`, bytes))).toEqual(expected);
      if (expected) found++;
    }
    expect(found).toBeGreaterThan(10); // the corpus exercises the SOF branch, not only the misses

    // A file cut at every byte around its SOF segment, and around the 64 KiB chunk boundary.
    const { parts, end } = jpegLayout(1, 65_520, 321, 123);
    const full = Buffer.alloc(end);
    for (const part of parts) part.bytes.copy(full, part.at);
    for (let cut = end - 12; cut <= end; cut++) {
      const bytes = full.subarray(0, cut);
      expect(await readImageSize(scratchFile(`cut-${cut}.jpg`, bytes))).toEqual(sizeOf(bytes));
    }
    expect(await readImageSize(scratchFile('full.jpg', full))).toEqual({ width: 321, height: 123 });
  });

  it('an unreadable file has no size and never throws', async () => {
    await expect(readImageSize(path.join(SCRATCH, 'missing.png'))).resolves.toBeUndefined();
    await expect(readImageSize(SCRATCH)).resolves.toBeUndefined(); // a directory
  });

  it('cachedImageSize reads each file once per cache', async () => {
    const abs = path.join(FIXTURES, 'zip-generic', 'assets', 'big-exif.jpg');
    const cache = new Map<string, Promise<ImageSize | undefined>>();
    const streams = jest.spyOn(fs, 'createReadStream');
    try {
      const sizes = await Promise.all(Array.from({ length: 5 }, () => cachedImageSize(cache, abs)));
      expect(sizes.every((s) => s?.width === 80)).toBe(true);
      expect(streams.mock.calls.filter(([p]) => p === abs)).toHaveLength(1);
    } finally {
      streams.mockRestore();
    }
  });

  it('the bound is 1 MiB', () => {
    expect(IMAGE_HEAD_MAX_BYTES).toBe(MiB);
  });
});
