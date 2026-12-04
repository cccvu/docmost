// Deterministic ids, so two runs of the pass (whole map, subset) can be compared byte for byte.
let mockUuidCounter = 0;
jest.mock('uuid', () => {
  const actual = jest.requireActual('uuid');
  return {
    ...actual,
    v7: () => {
      const n = (mockUuidCounter++).toString(16).padStart(12, '0');
      return `00000000-0000-7000-8000-${n}`;
    },
  };
});

import { promises as fsp, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { load } from 'cheerio';
import { monitorEventLoopDelay } from 'perf_hooks';
import { Logger } from '@nestjs/common';
import { imageDimensionsFromData } from 'image-dimensions';
import {
  type ImportAttachmentsRequest,
  ImportAttachmentRefsError,
  MAX_ATTACHMENT_REFS_PER_PAGE,
  rewriteImportAttachments,
  runImportAttachments,
} from './attachment-rewrite';
import { attachmentCandidateSubset, attachmentPathKeys, resolveAttachmentPath } from './attachment-refs';
import { ImportBoundError, importHtmlBoundDetail } from './bounded-html';
import { importBoundReply } from './import-bounds';
import { imageHeadStats, readImageSize } from './image-head';
import { collectAttributeValues, collectAttributeValuesSliced, collectLinkTargets } from './link-targets';
import { resolveInternalLinkPath } from './internal-link-path';
import { unwrapScanStats } from './paragraph-unwrap';
import { buildAttachmentCandidates, resolveRelativeAttachmentPath } from '../../integrations/import/utils/import.utils';

/**
 * wiki-v2 issue 1032 / 1033: the zip import's attachment pass (attachment-rewrite.ts) and its engine-side helpers.
 *   - the per-page reference cap refuses before any upload is planned or any file is read;
 *   - an image's size is read from at most 1 MiB of the file, with the same answer;
 *   - the post-pass lookups and the paragraph unwrap are linear;
 *   - the candidate subset (attachment-refs.ts) gives the pass the same answers as the archive's whole map;
 *   - `linkTargets` are the link targets of the rewritten HTML; the output is capped;
 *   - the pass loads no logger and no Nest code (it runs in the converter child).
 */

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const EXPECTED = path.join(FIXTURES, 'expected');
const SCRATCH = mkdtempSync(path.join(os.tmpdir(), 'ccc-attachment-rewrite-'));

beforeAll(() => {
  Logger.overrideLogger(false); // upstream's resolver logs malformed paths (the parity reference below)
});
afterAll(async () => {
  await fsp.rm(SCRATCH, { recursive: true, force: true });
});
beforeEach(() => {
  mockUuidCounter = 0;
});

function request(html: string, candidates: Map<string, string>, extra: Partial<ImportAttachmentsRequest> = {}) {
  return {
    html,
    pageRelativePath: 'page.html',
    extractDir: SCRATCH,
    pageId: 'page-1',
    candidates: [...candidates],
    attachmentFolder: 'workspace-1/files',
    maxChars: 8 * 1024 * 1024,
    ...extra,
  } satisfies ImportAttachmentsRequest;
}

function scratchFile(name: string, bytes: Buffer | string): string {
  const abs = path.join(SCRATCH, name);
  writeFileSync(abs, bytes);
  return abs;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
}

/** Spies on every file read the pass could make. */
function spyFileReads() {
  const spies = [
    jest.spyOn(fsp, 'open'),
    jest.spyOn(fsp, 'readFile'),
    jest.spyOn(fsp, 'stat'),
    jest.spyOn(fsp, 'access'),
  ];
  return {
    calls: () => spies.reduce((n, s) => n + s.mock.calls.length, 0),
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}

// ───────────────────────────── the reference cap ─────────────────────────────

describe('the per-page attachment reference cap', () => {
  const pixel = scratchFile('cap-pixel.png', Buffer.from('not really an image'));
  const candidates = new Map([['a.png', pixel]]);
  // With a width, an image needs no size read; repeats of one file all count.
  const page = (n: number) => `<p>${'<img src="a.png" width="10">'.repeat(n)}</p>`;

  it(`${MAX_ATTACHMENT_REFS_PER_PAGE.toLocaleString('en-US')} references are rewritten`, async () => {
    const out = await runImportAttachments(request(page(MAX_ATTACHMENT_REFS_PER_PAGE), candidates));
    expect(out.uploads).toHaveLength(1); // one file, planned once
    expect(out.html.match(/data-attachment-id=/g)).toHaveLength(MAX_ATTACHMENT_REFS_PER_PAGE);
  });

  it('one more is refused before any upload is planned or any file is read, naming the limit', async () => {
    const reads = spyFileReads();
    try {
      const err = await rejection(runImportAttachments(request(page(MAX_ATTACHMENT_REFS_PER_PAGE + 1), candidates)));
      expect(err).toBeInstanceOf(ImportAttachmentRefsError);
      expect(err).toBeInstanceOf(ImportBoundError); // the engine answers it 422 content_too_complex
      expect(importHtmlBoundDetail(err)).toBe('attachments');
      expect((err as Error).message).toContain('more than 5,000 attachments on one page');
      // what crosses to the engine: the detail and the number, never text
      expect(importBoundReply(err)).toEqual({ ok: false, reason: 'too_complex', detail: 'attachments', limit: 5_000 });
      expect(reads.calls()).toBe(0);
      expect(mockUuidCounter).toBe(0); // no attachment id generated: nothing planned
    } finally {
      reads.restore();
    }
  });

  it('counts every element the pass would rewrite (all kinds), and only those', async () => {
    const kinds = [
      '<img src="a.png" width="1">',
      '<video src="a.png"></video>',
      '<audio src="a.png"></audio>',
      '<div data-type="attachment" data-attachment-url="a.png"></div>',
      '<a href="a.png">x</a>',
      '<div data-type="excalidraw" data-src="a.png"></div>',
      '<div data-type="drawio" data-src="a.png"></div>',
    ];
    const unresolved = '<img src="missing.png" width="1"><a href="https://example.com/a.png">x</a>'.repeat(50);
    const limits = { maxAttachmentRefs: kinds.length };
    await expect(rewriteImportAttachments(request(kinds.join('') + unresolved, candidates), new Map(candidates), limits)).resolves.toBeDefined();
    const err = await rejection(
      rewriteImportAttachments(request(kinds.join('') + kinds[4] + unresolved, candidates), new Map(candidates), limits),
    );
    expect(importHtmlBoundDetail(err)).toBe('attachments');
  });

  it('counts references that resolve only through an alias the Confluence metadata adds', async () => {
    const song = scratchFile('cap-201', 'mp3');
    const map = new Map([['attachments/200/201', song]]);
    const req = request('<a href="attachments/200/song.mp3">a</a>'.repeat(3), map, {
      pageAttachments: [{ href: 'attachments/200/201', fileName: 'song.mp3', mimeType: 'audio/mpeg' }],
    });
    const err = await rejection(rewriteImportAttachments(req, new Map(map), { maxAttachmentRefs: 2 }));
    expect(importHtmlBoundDetail(err)).toBe('attachments');
  });
});

// ───────────────────────────── bounded image reads ─────────────────────────────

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

/**
 * Counts the bytes every `FileHandle.read` returns, and every whole-file read, while `fn` runs: independent of
 * image-head.ts' own counters.
 */
async function countFileBytes<T>(fn: () => Promise<T>): Promise<{ result: T; bytes: number; reads: number; wholeFileReads: number }> {
  const probe = await fsp.open(__filename, 'r');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  let bytes = 0;
  let reads = 0;
  const realRead = proto.read;
  const readSpy = jest.spyOn(proto, 'read').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    const out = await realRead.apply(this, args);
    bytes += out.bytesRead;
    reads++;
    return out;
  });
  const readFileSpy = jest.spyOn(fsp, 'readFile');
  const handleReadFileSpy = jest.spyOn(proto, 'readFile');
  try {
    const result = await fn();
    return { result, bytes, reads, wholeFileReads: readFileSpy.mock.calls.length + handleReadFileSpy.mock.calls.length };
  } finally {
    readSpy.mockRestore();
    readFileSpy.mockRestore();
    handleReadFileSpy.mockRestore();
  }
}

describe('image sizes are read from at most 1 MiB of the file', () => {
  const MiB = 1024 * 1024;
  const measure = async (abs: string) => {
    const before = { ...imageHeadStats };
    const counted = await countFileBytes(() => readImageSize(abs));
    expect(counted.wholeFileReads).toBe(0);
    expect(counted.bytes).toBe(imageHeadStats.bytesRead - before.bytesRead); // the module's own count is honest
    return { size: counted.result, bytes: counted.bytes, reads: counted.reads };
  };

  it('a 200 MB JPEG whose SOF lies past 1.6 MB of APP segments: found, reading only the segment headers', async () => {
    const { parts } = jpegLayout(25, 0xffff, 1110, 291);
    const abs = await writeSparse('big.jpg', 200 * MiB, parts);
    const { size, bytes } = await measure(abs);
    expect(size).toEqual({ width: 1110, height: 291 });
    expect(bytes).toBeLessThanOrEqual(MiB);
    expect(bytes).toBeLessThan(256 * 1024); // the head and one small window per segment, never a payload
  });

  it('a 200 MB file of any other kind: never more than 1 MiB', async () => {
    const zeros = await writeSparse('zeros.bin', 200 * MiB, []);
    const ftyp = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63]);
    const heic = await writeSparse('big.heic', 200 * MiB, [{ at: 0, bytes: ftyp }]);
    const sof = jpegLayout(400, 0xffff, 10, 10).parts; // 400 segment windows exceed the budget: no answer, no longer read
    const deep = await writeSparse('deep.jpg', 200 * MiB, sof);
    for (const abs of [zeros, heic, deep]) {
      const { size, bytes } = await measure(abs);
      expect(size).toBeUndefined();
      expect(bytes).toBeLessThanOrEqual(MiB);
    }
  });

  it('a 200 MB PNG: the first read only', async () => {
    const header = Buffer.from('89504e470d0a1a0a0000000d49484452000003e8000002bc08060000', 'hex');
    const abs = await writeSparse('big.png', 200 * MiB, [{ at: 0, bytes: header }]);
    const { size, bytes, reads } = await measure(abs);
    expect(size).toEqual({ width: 1000, height: 700 });
    expect(bytes).toBe(64 * 1024);
    expect(reads).toBe(1);
  });

  it('the golden JPEG (SOF past 128 KB of APP segments): the same width, also through the segment walk', async () => {
    const abs = path.join(FIXTURES, 'zip-generic', 'assets', 'big-exif.jpg');
    const whole = imageDimensionsFromData(new Uint8Array(readFileSync(abs)))!;
    expect(whole.width).toBe(80);
    expect(await readImageSize(abs)).toEqual({ width: whole.width, height: whole.height });
    // A budget smaller than the file forces the walk.
    const before = imageHeadStats.bytesRead;
    const walked = await readImageSize(abs, { headBytes: 1024, maxBytesPerFile: 16 * 1024, windowBytes: 64 });
    expect(walked).toEqual({ width: whole.width, height: whole.height });
    expect(imageHeadStats.bytesRead - before).toBeLessThanOrEqual(16 * 1024);
  });

  it('the segment walk gives image-dimensions’ answer on random JPEG layouts (lengths 0..2000, truncations)', async () => {
    let seed = 1032;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const limits = { headBytes: 64, maxBytesPerFile: 8 * 1024, windowBytes: 16 };
    let found = 0;
    for (let i = 0; i < 300; i++) {
      const chunks: number[] = [0xff, 0xd8];
      const segments = 5 + rand(40);
      for (let s = 0; s < segments; s++) {
        const len = rand(10) === 0 ? rand(2) : 2 + rand(2000);
        const marker = rand(25) === 0 ? 0xc0 + rand(4) : 0xe0 + rand(16);
        chunks.push(0xff, marker, len >> 8, len & 0xff);
        for (let k = 2; k < len; k++) chunks.push(rand(256));
      }
      let bytes = Buffer.from(chunks);
      if (rand(4) === 0) bytes = bytes.subarray(0, Math.max(3, rand(bytes.length)));
      if (bytes.length <= limits.maxBytesPerFile) continue; // the walk is for files past the budget
      const abs = scratchFile(`rand-${i}.jpg`, bytes);
      const expected = imageDimensionsFromData(new Uint8Array(bytes));
      const ours = await readImageSize(abs, limits);
      expect(ours).toEqual(expected ? { width: expected.width, height: expected.height } : undefined);
      if (expected) found++;
    }
    expect(found).toBeGreaterThan(10); // the corpus exercises the SOF branch, not only the misses

    // A file cut at every byte around its SOF segment (the library's EOF refusals, one by one).
    const { parts, end } = jpegLayout(3, 4000, 321, 123);
    const full = Buffer.alloc(end);
    for (const part of parts) part.bytes.copy(full, part.at);
    for (let cut = end - 12; cut <= end; cut++) {
      const bytes = full.subarray(0, cut);
      const abs = scratchFile(`cut-${cut}.jpg`, bytes);
      const expected = imageDimensionsFromData(new Uint8Array(bytes));
      expect(await readImageSize(abs, limits)).toEqual(expected ? { width: expected.width, height: expected.height } : undefined);
    }
  });

  it('the pass reads each image once per page, however often it is referenced', async () => {
    const abs = path.join(FIXTURES, 'zip-generic', 'assets', 'big-exif.jpg');
    const map = new Map([['big.jpg', abs]]);
    const opens = jest.spyOn(fsp, 'open');
    try {
      const out = await runImportAttachments(request('<p><img src="big.jpg"></p>'.repeat(50), map));
      expect(out.html.match(/width="80"/g)).toHaveLength(50);
      expect(opens.mock.calls.filter(([p]) => p === abs)).toHaveLength(1);
    } finally {
      opens.mockRestore();
    }
  });
});

// ───────────────────────────── linear lookups and moves ─────────────────────────────

/** Counts the steps of every Map `values()` iterator while `fn` runs (upstream's scans were `Array.from(values())`). */
async function countMapValueSteps(fn: () => Promise<unknown>): Promise<number> {
  const original = Map.prototype.values;
  let steps = 0;
  Map.prototype.values = function (this: Map<unknown, unknown>) {
    const it = original.call(this);
    return {
      next: () => {
        steps++;
        return it.next();
      },
      [Symbol.iterator]() {
        return this;
      },
    } as any;
  };
  try {
    await fn();
  } finally {
    Map.prototype.values = original;
  }
  return steps;
}

describe('linear cost', () => {
  const file = path.join(SCRATCH, 'linear-missing');

  /**
   * N distinct files, each linked once (as `g/i`) and listed in the page's metadata under another archive path (`f/i`,
   * the same file): the metadata pass must find each one already uploaded by its file, and the size pass each element's
   * entry by its id. (Missing files: their size reads fail fast, which the pass counts.)
   */
  const distinct = (n: number) => {
    const map = new Map<string, string>();
    for (let i = 0; i < n; i++) {
      map.set(`g/${i}.txt`, `${file}.${i}`);
      map.set(`f/${i}.txt`, `${file}.${i}`);
    }
    let html = '';
    for (let i = 0; i < n; i++) html += `<p><a href="g/${i}.txt">${i}</a></p>`;
    const pageAttachments = Array.from({ length: n }, (_, i) => ({ href: `f/${i}.txt`, fileName: `${i}.txt`, mimeType: 'text/plain' }));
    return { map, html, pageAttachments };
  };

  it('finding a processed entry by attachment id or by file is a lookup, not a scan of every entry', async () => {
    const steps = async (n: number) => {
      const { map, html, pageAttachments } = distinct(n);
      return countMapValueSteps(() =>
        rewriteImportAttachments(request(html, map, { pageAttachments }), new Map(map), { maxAttachmentRefs: n }),
      );
    };
    const small = await steps(500);
    const large = await steps(2000);
    // Upstream scanned every processed entry per element: 4x the elements cost 16x the steps.
    expect(large).toBeLessThanOrEqual(4 * small + 100);
  });

  it('10,000 images in one paragraph: each move out of the paragraph costs O(1) scans', async () => {
    const pixel = path.join(FIXTURES, 'zip-generic', 'assets', 'pixel.png');
    const map = new Map([['a.png', pixel]]);
    const run = async (n: number) => {
      const before = unwrapScanStats.childrenScanned;
      const started = performance.now();
      const out = await rewriteImportAttachments(
        request(`<p>${'<img src="a.png" width="1"> '.repeat(n)}</p>`, map),
        new Map(map),
        { maxAttachmentRefs: n },
      );
      expect(out.html.match(/<img /g)).toHaveLength(n);
      return { scanned: unwrapScanStats.childrenScanned - before, ms: performance.now() - started };
    };
    const small = await run(2_500);
    const large = await run(10_000);
    expect(large.scanned).toBeLessThanOrEqual(5 * small.scanned); // linear: 4x the images, about 4x the scans
    expect(large.ms).toBeLessThan(10_000); // upstream: about 22 s on a laptop
  });
});

// ───────────────────────────── candidate subset parity ─────────────────────────────

/** A Map that records every key looked up. */
class RecordingMap extends Map<string, string> {
  readonly asked = new Set<string>();
  override has(key: string): boolean {
    this.asked.add(key);
    return super.has(key);
  }
  override get(key: string): string | undefined {
    this.asked.add(key);
    return super.get(key);
  }
}

type GoldenPage = { fixture: string; filePath: string; html: string; pageAttachments?: any[]; confluence?: boolean };

function goldenPages(): GoldenPage[] {
  const pages: GoldenPage[] = [];
  for (const fixture of ['zip-generic', 'zip-notion', 'zip-notion-wrapped']) {
    const stages = JSON.parse(readFileSync(path.join(EXPECTED, `${fixture}.stages.json`), 'utf8'));
    for (const st of stages) pages.push({ fixture, filePath: st.filePath, html: st.inputHtml });
  }
  pages.push({
    fixture: 'confluence-style',
    filePath: 'Page.html',
    html: readFileSync(path.join(FIXTURES, 'confluence-style', 'Page.html'), 'utf8'),
    confluence: true,
    pageAttachments: [
      { href: 'attachments/100/diagram.drawio', fileName: 'diagram.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
      { href: 'attachments/100/diagram.drawio.png', fileName: 'diagram.drawio.png', mimeType: 'image/png' },
      { href: 'attachments/100/report.pdf', fileName: 'report.pdf', mimeType: 'application/pdf' },
      { href: 'attachments/100/notes.txt', fileName: 'notes.txt', mimeType: 'text/plain' },
      { href: 'attachments/100/extra.txt', fileName: 'extra.txt', mimeType: 'text/plain' },
      { href: 'attachments/100/~drawio~scratch.tmp', fileName: '~drawio~scratch.tmp', mimeType: 'application/octet-stream' },
      { href: 'attachments/200/201', fileName: 'song.mp3', mimeType: 'audio/mpeg' },
    ],
  });
  return pages;
}

describe('the candidate subset gives the pass the same answers as the whole map', () => {
  const pages = goldenPages();
  const maps = new Map<string, Map<string, string>>();
  beforeAll(async () => {
    for (const fixture of new Set(pages.map((p) => p.fixture))) {
      maps.set(fixture, await buildAttachmentCandidates(path.join(FIXTURES, fixture)));
    }
  });

  it.each(pages.map((p) => [`${p.fixture}/${p.filePath}`, p] as const))('%s', async (_label, page) => {
    const full = maps.get(page.fixture)!;
    const req = (candidates: Map<string, string>) =>
      request(page.html, candidates, {
        pageRelativePath: page.filePath,
        extractDir: path.join(FIXTURES, page.fixture),
        pageAttachments: page.pageAttachments,
        isConfluenceImport: page.confluence,
      });
    const subset = await attachmentCandidateSubset({
      html: page.html,
      pageRelativePath: page.filePath,
      attachmentCandidates: full,
      pageAttachments: page.pageAttachments,
    });

    // Every key the pass asks the whole map about, that the map holds, is in the subset.
    const recording = new RecordingMap(full);
    mockUuidCounter = 0;
    const withFull = await rewriteImportAttachments(req(full), recording);
    const subsetKeys = new Set(subset.map(([k]) => k));
    const missing = [...recording.asked].filter((k) => full.has(k) && !subsetKeys.has(k));
    expect(missing).toEqual([]);

    // And the outputs are identical.
    mockUuidCounter = 0;
    const withSubset = await runImportAttachments({ ...req(full), candidates: subset });
    expect(withSubset).toEqual(withFull);
  });

  // Each key class the pass can look up, on pages the golden corpus does not cover.
  const synthetic: Array<{ label: string; html: string; map: Array<[string, string]>; pageAttachments?: any[]; confluence?: boolean }> = [
    {
      label: 'prefixes, escapes, every element kind, raw text',
      html:
        '<p><a href="/download/attachments/9/x.pdf">x</a> <img src="./img/a%20b.png"> <img src="../up.png"> ' +
        '<video src="v.mp4?x=1"></video> <audio src="dir2/../s.mp3"></audio> ' +
        '<div data-type="attachment" data-attachment-url="%E0%A4%A.txt"></div> ' +
        '<div data-type="excalidraw" data-src="d/e.excalidraw"></div></p>' +
        '<script>"<!--"</script><img src="after-script.png">',
      map: [
        ['attachments/9/x.pdf', '/abs/x.pdf'],
        ['dir/img/a b.png', '/abs/a b.png'],
        ['up.png', '/abs/up.png'],
        ['dir/v.mp4', '/abs/v.mp4'],
        ['dir/s.mp3', '/abs/s.mp3'],
        ['dir/%E0%A4%A.txt', '/abs/bad.txt'],
        ['dir/d/e.excalidraw', '/abs/e.excalidraw'],
        ['dir/after-script.png', '/abs/after.png'],
        ['dir/unrelated.png', '/abs/unrelated.png'],
      ],
    },
    {
      label: 'a Draw.io pair named by a raw href that is not its decoded path',
      html: '<p><img src="attachments/100/my%2520d.drawio.png"></p>',
      map: [
        ['attachments/100/my%20d.drawio', scratchFile('my%20d.drawio', '<mxfile/>')],
        ['attachments/100/my%20d.drawio.png', scratchFile('my%20d.drawio.png', 'png')],
      ],
      pageAttachments: [
        { href: 'attachments/100/my%20d.drawio', fileName: 'my d.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
        { href: 'attachments/100/my%20d.drawio.png', fileName: 'my d.drawio.png', mimeType: 'image/png' },
      ],
      confluence: true,
    },
    {
      label: 'an alias key the archive already holds, never referenced by the HTML',
      html: '<p>No references.</p>',
      map: [
        ['attachments/100/extra.txt', '/abs/extra.txt'],
        ['attachments/100/notes2.txt', '/abs/other.txt'],
      ],
      pageAttachments: [{ href: 'attachments/100/extra.txt', fileName: 'notes2.txt', mimeType: 'text/plain' }],
      confluence: true,
    },
  ];

  it.each(synthetic.map((p) => [p.label, p] as const))('synthetic: %s', async (_label, page) => {
    const full = new Map(page.map);
    const req = (candidates: Array<[string, string]>) =>
      request(page.html, full, {
        pageRelativePath: 'dir/page.html',
        candidates,
        pageAttachments: page.pageAttachments,
        isConfluenceImport: page.confluence,
      });
    const subset = await attachmentCandidateSubset({
      html: page.html,
      pageRelativePath: 'dir/page.html',
      attachmentCandidates: full,
      pageAttachments: page.pageAttachments,
    });
    const recording = new RecordingMap(full);
    mockUuidCounter = 0;
    const withFull = await rewriteImportAttachments(req([...full]), recording);
    const subsetKeys = new Set(subset.map(([k]) => k));
    expect([...recording.asked].filter((k) => full.has(k) && !subsetKeys.has(k))).toEqual([]);
    mockUuidCounter = 0;
    expect(await runImportAttachments(req(subset))).toEqual(withFull);
    expect(subsetKeys.has('dir/unrelated.png')).toBe(false);
    expect(withFull.uploads.length).toBeGreaterThan(0);
  });

  it('the subset is small: only what the page references', async () => {
    const page = pages.find((p) => p.filePath === 'Guide.md')!;
    const subset = await attachmentCandidateSubset({
      html: page.html,
      pageRelativePath: page.filePath,
      attachmentCandidates: maps.get('zip-generic')!,
    });
    expect(subset).toEqual([]);
  });

  it('an alias key the archive already holds is in the subset (the pass must not add it again)', async () => {
    const page = pages.find((p) => p.fixture === 'confluence-style')!;
    const full = new Map(maps.get('confluence-style')!);
    full.set('attachments/200/song.mp3', path.join(FIXTURES, 'confluence-style', 'attachments', '100', 'notes.txt'));
    const req = (candidates: Array<[string, string]>) =>
      request(page.html, full, {
        pageRelativePath: page.filePath,
        candidates,
        pageAttachments: page.pageAttachments,
        isConfluenceImport: true,
      });
    const subset = await attachmentCandidateSubset({
      html: page.html,
      pageRelativePath: page.filePath,
      attachmentCandidates: full,
      pageAttachments: page.pageAttachments,
    });
    mockUuidCounter = 0;
    const withFull = await runImportAttachments(req([...full]));
    mockUuidCounter = 0;
    const withSubset = await runImportAttachments(req(subset));
    expect(withFull.candidateAliases).toEqual([]);
    expect(withSubset).toEqual(withFull);
  });

  it('aliases flow across pages exactly as upstream wrote them into the shared map', async () => {
    const page = pages.find((p) => p.fixture === 'confluence-style')!;
    const full = new Map(maps.get('confluence-style')!);
    const out = await runImportAttachments(
      request(page.html, full, {
        pageRelativePath: page.filePath,
        candidates: await attachmentCandidateSubset({ html: page.html, pageRelativePath: page.filePath, attachmentCandidates: full, pageAttachments: page.pageAttachments }),
        pageAttachments: page.pageAttachments,
        isConfluenceImport: true,
      }),
    );
    expect(out.candidateAliases).toEqual([['attachments/200/song.mp3', full.get('attachments/200/201')]]);
  });
});

describe('the engine reads the references in bounded slices', () => {
  const NAMES = new Set(['src', 'href', 'data-src', 'data-attachment-url']);
  const tricky = [
    '<p><img src="a.png"><a href="b&amp;c.pdf">x</a></p>',
    '<script>"<!--"</script><img src="after-script.png"><style><img src="in-style.png"></style>',
    `<a href="${'long/'.repeat(5000)}x.pdf">l</a><img src="\u{1F600}\u{1F600}.png">`,
    '<svg><image href="s.png"/><foreignObject><img src="fo.png"></foreignObject></svg><img src=unquoted.png >',
    '<textarea><img src="t.png"></textarea><select><img src="sel.png"><style></style></select><img src="x\u0000y.png">',
    '<img src="a\r\nb.png" data-src="d.png"><div data-type="attachment" data-attachment-url="att.txt"></div>',
  ];

  it('sliced reading gives exactly the whole-string reading, whatever the slice boundaries', async () => {
    const pages = [...tricky, ...goldenPages().map((p) => p.html)];
    for (const html of pages) {
      const whole = collectAttributeValues(html, NAMES);
      for (const slice of [1, 2, 3, 7, 64, 1000]) {
        expect(await collectAttributeValuesSliced(html, NAMES, slice)).toEqual(whole);
      }
    }
  });

  it('a 4 MiB page never holds the event loop for long (slices of 64 Ki characters)', async () => {
    const map = new Map<string, string>();
    for (let i = 0; i < 10_000; i++) map.set(`a/${i}.png`, `/abs/${i}`);
    const html = Array.from({ length: 160_000 }, (_, i) => `<p><img src="a/${i}.png"> <a href="b%20${i}.pdf">l</a></p>`).join('');
    expect(html.length).toBeGreaterThan(4 * 1024 * 1024);
    const delay = monitorEventLoopDelay({ resolution: 1 });
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    delay.enable();
    await settle(5); // the sampling timer is running before the work starts
    const subset = await attachmentCandidateSubset({ html, pageRelativePath: 'page.html', attachmentCandidates: map });
    await settle(20); // and samples once more after it ends
    delay.disable();
    expect(subset).toHaveLength(10_000);
    // About 20 ms a slice on a laptop; the bound leaves room for a slow runner, and a whole-string run fails it.
    expect(delay.max / 1e6).toBeLessThan(250);
  });
});

describe('the resolver is upstream’s resolveRelativeAttachmentPath', () => {
  it('same answer on every combination of prefixes, escapes and directories', () => {
    const map = new Map<string, string>();
    for (const key of ['a.png', 'dir/a.png', 'attachments/1/x.pdf', 'dir/sub/b c.txt', 'b c.txt', 'up.txt', '%E0%A4%A.txt']) {
      map.set(key, `/abs/${key}`);
    }
    const raws = [
      'a.png', './a.png', '/a.png', '//a.png', '../up.txt', 'sub/b%20c.txt', 'b%20c.txt', '%E0%A4%A.txt',
      'download/attachments/1/x.pdf', '/download/attachments/1/x.pdf', 'attachments/1/x.pdf', 'missing.png', '',
      './../dir/a.png', 'sub/../a.png',
    ];
    for (const raw of raws) {
      for (const pageDir of ['.', 'dir', 'dir/sub', 'other']) {
        expect(resolveAttachmentPath(raw, pageDir, map)).toBe(resolveRelativeAttachmentPath(raw, pageDir, map));
        const resolved = resolveRelativeAttachmentPath(raw, pageDir, map);
        if (resolved) expect(attachmentPathKeys(raw, pageDir).keys).toContain(resolved);
      }
    }
  });
});

// ───────────────────────────── link targets, output cap, child loadability ─────────────────────────────

describe('link targets and the output cap', () => {
  it('linkTargets are the link targets of the rewritten HTML, and cover every link the format stage resolves', async () => {
    for (const page of goldenPages().filter((p) => p.fixture === 'zip-generic')) {
      const full = await buildAttachmentCandidates(path.join(FIXTURES, page.fixture));
      const out = await runImportAttachments(request(page.html, full, { pageRelativePath: page.filePath }));
      expect(out.linkTargets).toEqual(collectLinkTargets(out.html, page.filePath));
      const $ = load(out.html);
      for (const el of $('a[href]').toArray()) {
        const resolved = resolveInternalLinkPath($(el).attr('href')!, page.filePath);
        if (resolved !== null) expect(out.linkTargets).toContain(resolved);
      }
    }
  });

  it('an output longer than maxChars is refused (chars)', async () => {
    const html = `<p>${'x'.repeat(1000)}</p>`;
    await expect(runImportAttachments(request(html, new Map(), { maxChars: 2000 }))).resolves.toBeDefined();
    const err = await rejection(runImportAttachments(request(html, new Map(), { maxChars: 500 })));
    expect(importHtmlBoundDetail(err)).toBe('chars');
  });

  it('the child-side modules import no logger and no Nest code', () => {
    for (const file of ['attachment-rewrite.ts', 'attachment-refs.ts', 'image-head.ts']) {
      const source = readFileSync(path.join(__dirname, file), 'utf8');
      const specifiers = [...source.matchAll(/^\s*(?:import|export)[^'"]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
      expect(specifiers.filter((s) => s.startsWith('@nestjs/') || /logger/i.test(s))).toEqual([]);
      expect(source).not.toMatch(/\bLogger\b|console\.|\.logger\b/);
      // the engine-side services are never loaded from the child path
      expect(specifiers.filter((s) => /\.service$|import\.utils$/.test(s))).toEqual([]);
    }
  });
});
