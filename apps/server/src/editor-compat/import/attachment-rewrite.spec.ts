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

import * as nodeFs from 'fs';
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
  importFileName,
  MAX_ATTACHMENT_REFS_PER_PAGE,
  rewriteImportAttachments,
  runImportAttachments,
} from './attachment-rewrite';
import { attachmentPathKeys, type ImportPageAttachment, resolveAttachmentPath } from './attachment-refs';
import { candidateSubset, keyFilterOf } from './attachment-engine';
import { ImportBoundError, importHtmlBoundDetail } from './bounded-html';
import { importBoundReply } from './import-bounds';
import { IMPORT_SLICE_UNITS, ImportSlicer } from './import-slices';
import { checkAttachmentsReply, maxImportUploads } from './import-replies';
import { v7 } from 'uuid';
import { sanitizeFileName } from '../../common/helpers/utils';
import { runImportRefs } from './import-refs';
import { RAW_WALL_BACKSTOP_MS, STALL_MEASURABLE, STALL_SKIP_REASON, startStallMonitor, WITHIN_BUDGET, withinStallBudget } from './main-thread-stall.testkit';
import { resolveInternalLinkPath } from './internal-link-path';
import { unwrapScanStats } from './paragraph-unwrap';
import { buildAttachmentCandidates, resolveRelativeAttachmentPath } from '../../integrations/import/utils/import.utils';

/**
 * wiki-v2 issue 1032 / 1033: the zip import's attachment pass (attachment-rewrite.ts) and its engine-side helpers.
 *   - the per-page reference cap refuses before any upload is planned or any file is read;
 *   - an image's size is read from at most 1 MiB of the file, with the same answer;
 *   - the post-pass lookups and the paragraph unwrap are linear;
 *   - the candidate subset (the `import-refs` op, then the engine's lookups) gives the pass the same answers as the
 *     archive's whole map;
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

/**
 * The page's candidate subset as the engine gets it: the `import-refs` op (its own function, in process) with a filter
 * of the map's keys, then the engine's lookups (attachment-engine.ts).
 */
async function attachmentCandidateSubset(opts: {
  html: string;
  pageRelativePath: string;
  attachmentCandidates: Map<string, string>;
  pageAttachments?: ImportPageAttachment[];
}): Promise<Array<[string, string]>> {
  const filter = await keyFilterOf(opts.attachmentCandidates);
  const { keys } = runImportRefs({ html: opts.html, pageRelativePath: opts.pageRelativePath, pageAttachments: opts.pageAttachments, filter });
  return candidateSubset(keys, opts.attachmentCandidates);
}

// ───────────────────────────── the reference cap ─────────────────────────────

describe('wiki-v2 issue 1032 review: stored file names and attachment ids', () => {
  const upstream = (baseName: string) => {
    const ext = path.extname(baseName);
    return sanitizeFileName(path.basename(baseName, ext)) + ext.toLowerCase();
  };

  it.each(['photo.PNG', 'my pic.png', 'report.pdf', 'archive.tar.gz', '.env', 'aux.txt', 'notes', 'a b?c.JPG', 'é.png'])(
    '%s is stored under upstream’s name',
    (name) => {
      expect(importFileName(name).fileNameWithExt).toBe(upstream(name));
    },
  );

  it.each([
    ['aux', 'attachment', ''],
    ['CON', 'attachment', ''],
    ['nul', 'attachment', ''],
    ['com1', 'attachment', ''],
    ['???', 'attachment', ''],
    ['...', 'attachment', ''],
    ['..', 'attachment', ''],
    ['a.b\\c', 'a.bc', ''],
    [`a.${'x'.repeat(600)}`, `a.${'x'.repeat(253)}`, ''],
  ])('%s (no usable upstream name) is stored as %s', (name, stored, ext) => {
    expect(importFileName(name)).toEqual({ fileNameWithExt: stored, ext });
  });

  it('a page referencing such a file imports: the reply passes the engine’s check, under the ids the engine sent', async () => {
    const abs = scratchFile('aux', 'x');
    const candidates = new Map([['aux', abs]]);
    const attachmentIds = Array.from({ length: maxImportUploads(1, 0) }, () => v7());
    const req = request('<p><a href="aux">file</a></p>', candidates, { attachmentIds });
    const plan = checkAttachmentsReply(await runImportAttachments(req), {
      candidates: req.candidates,
      attachmentFolder: req.attachmentFolder,
      pageAttachments: [],
      attachmentIds,
      maxChars: req.maxChars,
      maxLinkTargets: 0,
    });
    expect(plan.uploads).toEqual([
      expect.objectContaining({ kind: 'file', attachmentId: attachmentIds[0], fileNameWithExt: 'attachment' }),
    ]);
    expect(plan.html).toContain(`/api/files/${attachmentIds[0]}/attachment`);
  });

  it('the pass takes the engine’s ids in order, and never more than it was sent', async () => {
    const a = scratchFile('one.png', 'x');
    const b = scratchFile('two.pdf', 'x');
    const candidates = new Map([['one.png', a], ['two.pdf', b]]);
    const html = '<p><a href="one.png">1</a><a href="two.pdf">2</a></p>';
    const ids = [v7(), v7()];
    const out = await runImportAttachments(request(html, candidates, { attachmentIds: ids }));
    expect(out.uploads.map((u) => u.attachmentId)).toEqual(ids);
    await expect(runImportAttachments(request(html, candidates, { attachmentIds: ids.slice(0, 1) }))).rejects.toThrow(
      /more uploads than attachment ids/,
    );
  });
});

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
// image-head.spec.ts pins the 1 MiB read bound itself; here, that the pass reads each image once.

describe('image sizes', () => {
  it('the pass reads each image once per page, however often it is referenced', async () => {
    const abs = path.join(FIXTURES, 'zip-generic', 'assets', 'big-exif.jpg');
    const map = new Map([['big.jpg', abs]]);
    const opens = jest.spyOn(nodeFs, 'createReadStream');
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

describe('the references come from the DOM the pass loads; the engine only looks them up, in slices', () => {
  // Markup where text and attributes are easy to confuse: the keys must be what the pass's DOM holds.
  const tricky = [
    '<p><img src="a.png"><a href="b&amp;c.pdf">x</a></p>',
    '<script>"<!--"</script><img src="after-script.png"><style><img src="in-style.png"></style>',
    `<a href="${'long/'.repeat(5000)}x.pdf">l</a><img src="\u{1F600}\u{1F600}.png">`,
    '<svg><image href="s.png"/><a href="svg-a.pdf">s</a><foreignObject><img src="fo.png"></foreignObject></svg><img src=unquoted.png >',
    '<textarea><img src="t.png"></textarea><select><img src="sel.png"><style></style></select><img src="x\u0000y.png">',
    '<img src="a\r\nb.png" data-src="d.png"><div data-type="attachment" data-attachment-url="att.txt"></div>',
    '<template><img src="tpl.png"></template><noscript><img src="ns.png"></noscript><table><img src="foster.png"></table>',
  ];

  it.each(tricky.map((html, i) => [i, html] as const))('tricky page %i: every key the pass asks about is in the subset', async (_i, html) => {
    // A map holding every path the page could name (the pass's DOM decides which it asks about).
    const full = new Map<string, string>();
    for (const m of html.matchAll(/(?:src|href|data-src|data-attachment-url)=["']?([^"' >]+)/g)) {
      const raw = load(`<i title="${m[1]}">`)('i').attr('title')!; // the value as an attribute decodes it
      for (const key of attachmentPathKeys(raw.split('?')[0], 'dir').keys) full.set(key, `/abs/${key}`);
    }
    const subset = await attachmentCandidateSubset({ html, pageRelativePath: 'dir/page.html', attachmentCandidates: full });
    const recording = new RecordingMap(full);
    mockUuidCounter = 0;
    const withFull = await rewriteImportAttachments(request(html, full, { pageRelativePath: 'dir/page.html' }), recording);
    const subsetKeys = new Set(subset.map(([k]) => k));
    expect([...recording.asked].filter((k) => full.has(k) && !subsetKeys.has(k))).toEqual([]);
    mockUuidCounter = 0;
    expect(await runImportAttachments(request(html, full, { pageRelativePath: 'dir/page.html', candidates: subset }))).toEqual(withFull);
  });

  it('the filter keeps the reply to the map: a page naming 50,000 absent paths returns almost none of them', async () => {
    const map = new Map<string, string>();
    for (let i = 0; i < 1_000; i++) map.set(`a/${i}.png`, `/abs/${i}`);
    const html = Array.from({ length: 50_000 }, (_, i) => `<a href="other/${i}.pdf">l</a>`).join('') + '<img src="a/7.png">';
    const { keys } = runImportRefs({ html, pageRelativePath: 'page.html', filter: await keyFilterOf(map) });
    expect(keys).toContain('a/7.png');
    expect(keys.length).toBeLessThan(1_000); // 150,000 absent keys checked; under 1% pass the filter
  });

  if (!STALL_MEASURABLE) console.info(STALL_SKIP_REASON);
  (STALL_MEASURABLE ? it : it.skip)('a 250,000-entry map: the filter build and the lookups never hold the event loop for long', async () => {
    const N = 250_000;
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // One measured run on a FRESH map: keyFilterOf caches a filter per map, so a re-run on the same map would build nothing.
    const run = async () => {
      const map = new Map<string, string>();
      for (let i = 0; i < N; i++) map.set(`dir/sub/${i}-${'x'.repeat(40)}.png`, `/abs/${i}`);
      const keys = [...map.keys()];
      const slicers = { filter: new ImportSlicer(), lookups: new ImportSlicer() };
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      const stalls = startStallMonitor({ intervalMs: 1 });
      await settle(5); // the sampling timers are running before the work starts
      await keyFilterOf(map, slicers.filter);
      const subset = await candidateSubset(keys, map, slicers.lookups);
      await settle(20); // and sample once more after it ends
      const stall = stalls.stop();
      delay.disable();
      expect(subset).toHaveLength(N);
      // the primary checks: operation counts (each loop one unit per entry, paused every slice)
      for (const s of Object.values(slicers)) {
        expect(s.total).toBe(N);
        expect(s.maxSlice).toBeLessThanOrEqual(IMPORT_SLICE_UNITS);
        expect(s.pauses).toBeGreaterThanOrEqual(Math.ceil(N / IMPORT_SLICE_UNITS) - 1);
      }
      expect(delay.max / 1e6).toBeLessThan(RAW_WALL_BACKSTOP_MS);
      return stall;
    };
    // A few ms a slice on a laptop; the bound leaves room for a slow runner, and an unsliced run fails it. The stall
    // nets out waits for a CPU and GC pauses (main-thread-stall.testkit.ts, wiki-v2 #1119, #1743); the raw wall-clock
    // delay keeps the kit's backstop.
    expect(await withinStallBudget(run, 250)).toBe(WITHIN_BUDGET);
  }, 120_000);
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
  it('linkTargets are the link targets of the rewritten HTML the filter may hold, and cover every link the format stage resolves', async () => {
    let linked = 0;
    for (const page of goldenPages().filter((p) => p.fixture === 'zip-generic')) {
      const full = await buildAttachmentCandidates(path.join(FIXTURES, page.fixture));
      const without = await runImportAttachments(request(page.html, full, { pageRelativePath: page.filePath }));
      expect(without.linkTargets).toEqual([]); // no page map, no link targets
      const $ = load(without.html);
      const resolved = new Map<string, true>();
      for (const el of $('a[href]').toArray()) {
        const target = resolveInternalLinkPath($(el).attr('href')!, page.filePath);
        if (target !== null) resolved.set(target, true);
      }
      const linkFilter = await keyFilterOf(resolved);
      const out = await runImportAttachments(request(page.html, full, { pageRelativePath: page.filePath, linkFilter }));
      linked += resolved.size;
      expect(out.linkTargets).toEqual(expect.arrayContaining([...resolved.keys()]));
      const none = await runImportAttachments(request(page.html, full, { pageRelativePath: page.filePath, linkFilter: await keyFilterOf(new Map()) }));
      expect(none.linkTargets).toEqual([]);
    }
    expect(linked).toBeGreaterThan(0); // not vacuous
  });

  it('an output longer than maxChars is refused (chars)', async () => {
    const html = `<p>${'x'.repeat(1000)}</p>`;
    await expect(runImportAttachments(request(html, new Map(), { maxChars: 2000 }))).resolves.toBeDefined();
    const err = await rejection(runImportAttachments(request(html, new Map(), { maxChars: 500 })));
    expect(importHtmlBoundDetail(err)).toBe('chars');
  });

  it('the child-side modules import no logger and no Nest code', () => {
    for (const file of ['attachment-rewrite.ts', 'attachment-refs.ts', 'image-head.ts', 'import-refs.ts', 'key-filter.ts']) {
      const source = readFileSync(path.join(__dirname, file), 'utf8');
      const specifiers = [...source.matchAll(/^\s*(?:import|export)[^'"]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
      expect(specifiers.filter((s) => s.startsWith('@nestjs/') || /logger/i.test(s))).toEqual([]);
      expect(source).not.toMatch(/\bLogger\b|console\.|\.logger\b/);
      // the engine-side services are never loaded from the child path
      expect(specifiers.filter((s) => /\.service$|import\.utils$/.test(s))).toEqual([]);
    }
  });
});

// ───────────────────────────── where unreferenced attachments go ─────────────────────────────

describe('wiki-v2 issue 1053: unreferenced attachments are appended inside <body>, never after </html>', () => {
  // The Confluence-style caller's shape (import-golden.spec.ts): a Draw.io pair and attachments the page never names.
  const pageAttachments: ImportPageAttachment[] = [
    { href: 'attachments/100/diagram.drawio', fileName: 'diagram.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
    { href: 'attachments/100/diagram.drawio.png', fileName: 'diagram.drawio.png', mimeType: 'image/png' },
    { href: 'attachments/100/extra.txt', fileName: 'extra.txt', mimeType: 'text/plain' },
  ];

  it.each([
    ['a whole document', '<html><head><title>T</title></head><body><p>Body</p></body></html>'],
    ['a fragment', '<p>Body</p>'],
  ])('%s: the Draw.io diagram and the attachment are the body’s last children', async (_label, html) => {
    const full = await buildAttachmentCandidates(path.join(FIXTURES, 'confluence-style'));
    const out = await runImportAttachments(
      request(html, full, { pageRelativePath: 'Page.html', pageAttachments, isConfluenceImport: true }),
    );
    expect(out.html.endsWith('</body></html>')).toBe(true); // nothing after the document
    const $ = load(out.html);
    const appended = $('body').children().toArray().slice(-2).map((el) => $(el).attr('data-type'));
    expect(appended).toEqual(['drawio', 'attachment']);
    expect($('body > p').text()).toBe('Body');
    expect($.root().children().toArray().map((el) => (el as any).name)).toEqual(['html']);
  });
});
