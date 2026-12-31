/**
 * wiki-v2 issue 1032 — the zip import's tree build runs in bounded slices (import-slices.ts).
 *
 * Pinned:
 *   - `sortSliced` sorts exactly as `Array.prototype.sort` for the comparators the tree build uses (stable, ties kept
 *     in input order), below and above the native-sort size;
 *   - `importPageLevels(map, slicer)` and `NotionFolderIndex.build` give the same answers as their synchronous forms;
 *   - `FileImportTaskService.processGenericImport` (seam §176), on a large Notion-style archive and a large flat one
 *     with a metadata file, never runs more than a slice's budget of units between two turns of the event loop
 *     (`maxSlice`, an operation count) and pauses as often as its work requires (`pauses`); the exact-total test pins
 *     that every loop is charged. Those are the primary checks. The longest main-thread stall between two samples
 *     (main-thread-stall.testkit.ts: wall-clock time minus run-queue wait, GC pauses netted out and re-measured while
 *     undecided, wiki-v2 #1743; a wide margin over a slice's ~10 ms) is a backstop only: at the 10,000-page cap an unsliced step takes about 100 ms, under its bound, so it cannot catch a
 *     missing slice on its own (wiki-v2 issue 1080). A concurrent ticker's raw gap keeps the kit's wall-clock backstop.
 * The archive's files are synthetic: the file system helpers are stubbed, so only the tree build runs.
 */
const mockFiles: { list: string[]; metadata: unknown } = { list: [], metadata: null };

jest.mock('../../integrations/import/utils/import.utils', () => {
  const actual = jest.requireActual('../../integrations/import/utils/import.utils');
  return {
    ...actual,
    collectMarkdownAndHtmlFiles: async () => mockFiles.list,
    buildAttachmentCandidates: async () => new Map(),
    readDocmostMetadata: async () => mockFiles.metadata,
  };
});
jest.mock('../content-parse/import-limits', () => {
  const actual = jest.requireActual('../content-parse/import-limits');
  // wiki-v2 issue 1035: the page cap (`assertImportPageCount`) runs for real, so every tree here stays within it
  return { ...actual, assertZipPageFilesWithinCap: async () => undefined, assertZipArchiveWithinBounds: async () => undefined };
});
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));

import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { encodeFilePath } from '../../integrations/import/utils/import.utils';
import { importPageLevels, type ImportLevelPage } from './import-page-levels';
import { IMPORT_SLICE_UNITS, ImportSlicer, NATIVE_SORT_MAX, sortSliced } from './import-slices';
import { RAW_WALL_BACKSTOP_MS, STALL_MEASURABLE, STALL_SKIP_REASON, startStallMonitor, type StallReport, WITHIN_BUDGET, withinStallBudget } from './main-thread-stall.testkit';
import { NotionFolderIndex } from './notion-folder-index';

jest.setTimeout(120_000);

/** A slicer that never pauses: the synchronous answer. */
const unbounded = () => new ImportSlicer(Number.POSITIVE_INFINITY, async () => undefined);

/** Deterministic pseudo-random numbers. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('sortSliced (wiki-v2 issue 1032)', () => {
  const names = (n: number, seed: number) => {
    const r = rng(seed);
    // few distinct names, so ties (stability) matter; mixed case and accents for localeCompare
    const pool = ['alpha', 'Alpha', 'beta', 'Bêta', 'gamma', 'Zeta', 'zeta', 'éclair', 'Page 2', 'Page 10', ''];
    return Array.from({ length: n }, (_, i) => ({ name: pool[Math.floor(r() * pool.length)], i }));
  };
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

  it.each([0, 1, 5, NATIVE_SORT_MAX, NATIVE_SORT_MAX + 1, 3 * NATIVE_SORT_MAX + 17, 20_000])(
    'is Array.prototype.sort for %i elements (localeCompare, with ties)',
    async (n) => {
      const input = names(n, n + 1);
      const expected = [...input].sort(byName).map((x) => x.i);
      const slicer = new ImportSlicer(512, async () => undefined);
      const got = [...input];
      await sortSliced(got, byName, slicer);
      expect(got.map((x) => x.i)).toEqual(expected);
      if (n > NATIVE_SORT_MAX) expect(slicer.pauses).toBeGreaterThan(0);
    },
  );

  it('is Array.prototype.sort for the metadata comparator when every page has a position (byte order)', async () => {
    const r = rng(7);
    const input = Array.from({ length: 9_000 }, (_, i) => ({ pos: `a${Math.floor(r() * 500).toString(36)}`, i }));
    const cmp = (a: { pos: string }, b: { pos: string }) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : 0);
    const expected = [...input].sort(cmp).map((x) => x.i);
    const got = [...input];
    await sortSliced(got, cmp, new ImportSlicer());
    expect(got.map((x) => x.i)).toEqual(expected);
  });
});

describe('the sliced forms answer as the synchronous ones (wiki-v2 issue 1032)', () => {
  it('importPageLevels(map, slicer) = importPageLevels(map), in slices of at most the budget', async () => {
    const map = new Map<string, ImportLevelPage>();
    const r = rng(3);
    for (let i = 0; i < 20_000; i++) {
      const parent = i > 0 && r() < 0.9 ? `p${Math.floor(r() * i)}` : null;
      map.set(`f${i}`, { id: `p${i}`, parentPageId: parent });
    }
    map.set('star', { id: 'star' });
    for (let i = 0; i < 5_000; i++) map.set(`s${i}`, { id: `s${i}`, parentPageId: 'star' }); // one page, many children
    const slicer = new ImportSlicer(256, async () => undefined);
    expect([...(await importPageLevels(map, slicer))]).toEqual([...importPageLevels(map)]);
    expect(slicer.maxSlice).toBeLessThanOrEqual(256);
    expect(slicer.pauses).toBeGreaterThan(20_000 / 256);
  });

  it('NotionFolderIndex.build claims as the constructor does', async () => {
    const pages = () => {
      const m = new Map<string, { name: string; filePath: string }>();
      for (let i = 0; i < 3_000; i++) {
        const id = (i * 2654435761).toString(16).padStart(32, '0').slice(-32);
        const key = i % 3 ? `D${i % 7}/Same ${id}.html` : `Same ${id}.html`;
        m.set(key, { name: 'Same', filePath: key });
      }
      return m;
    };
    const a = pages();
    const b = pages();
    const sync = new NotionFolderIndex(a);
    const sliced = await NotionFolderIndex.build(b, new ImportSlicer(64, async () => undefined));
    for (let i = 0; i < 4_000; i++) {
      const folder = { parentDir: i % 2 ? '.' : `D${i % 7}`, strippedName: 'Same', partialId: null, mdPath: `F${i}.md` };
      expect(sliced.claim(folder)).toBe(sync.claim(folder));
    }
    expect([...b.keys()]).toEqual([...a.keys()]);
  });
});

describe('FileImportTaskService.processGenericImport runs its tree build in slices (wiki-v2 issue 1032)', () => {
  class Stop extends Error {}
  const EXTRACT = '/tmp/ccc-import-slices';
  const hex32 = (i: number) => i.toString(16).padStart(32, '0');

  /** Runs the tree build to its first spill write (wiki-v2 #1051: where the conversion phase begins); returns the
   *  slicer it used, the longest raw wait for a turn (ms) and, where measurable, the main-thread stalls. */
  async function treeBuild(source: string): Promise<{ slicer: ImportSlicer; maxGapMs: number; stall: StallReport | null }> {
    const selectFrom = () => {
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'selectAll', 'where', 'orderBy', 'limit']) chain[m] = () => chain;
      chain.executeTakeFirst = async () => ({ slug: 'eng' });
      return chain;
    };
    const db = {
      selectFrom,
      transaction: jest.fn(() => ({
        execute: async () => {
          throw new Stop();
        },
      })),
    };
    const task = new FileImportTaskService(
      {} as never,
      {} as never,
      { nextPagePosition: async () => 'a0' } as never,
      {} as never,
      db as never,
      {} as never,
      {} as never,
      { emit: () => undefined } as never,
      {} as never,
      {} as never,
    );
    let slicer!: ImportSlicer;
    task.importSlicer = () => (slicer = new ImportSlicer());
    let spillOpened = false;
    task.importPageSpill = async () => {
      spillOpened = true; // wiki-v2 #1051: the spill is made right before the first page is converted into it
      throw new Stop();
    };
    // A concurrent ticker: the longest time the event loop went without a turn.
    let last = performance.now();
    let maxGapMs = 0;
    let ticking = true;
    const tick = () => {
      const now = performance.now();
      maxGapMs = Math.max(maxGapMs, now - last);
      last = now;
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    const stalls = STALL_MEASURABLE ? startStallMonitor({ intervalMs: 1 }) : null;
    await expect(
      task.processGenericImport({ extractDir: EXTRACT, fileTask: { id: 't', spaceId: 's', workspaceId: 'w', creatorId: 'u', source } as never }),
    ).rejects.toThrow(); // stopped at the spill (worded as a failed import)
    expect(spillOpened).toBe(true); // the tree build ran to its end, not to some earlier failure
    expect(db.transaction).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve)); // the ticker's turn after the last slice
    ticking = false;
    return { slicer, maxGapMs, stall: stalls?.stop() ?? null };
  }
  /**
   * Runs the tree build, re-run (a fresh slicer each time) while the stall backstop is undecided (wall-clock minus
   * run-queue wait, GC netted out: wiki-v2 #1743); every run also keeps the raw backstop. Returns the last run.
   */
  async function treeBuildWithoutLongHold(source: string): Promise<{ slicer: ImportSlicer }> {
    let built!: Awaited<ReturnType<typeof treeBuild>>;
    const measure = async () => {
      built = await treeBuild(source);
      expect(built.maxGapMs).toBeLessThan(RAW_WALL_BACKSTOP_MS);
      return built.stall;
    };
    if (!STALL_MEASURABLE) await measure();
    else expect(await withinStallBudget(async () => (await measure())!, 150)).toBe(WITHIN_BUDGET);
    return built;
  }

  if (!STALL_MEASURABLE) console.info(STALL_SKIP_REASON);

  // wiki-v2 issue 1035: sized to the 10,000-page cap (8,400 page files + 800 placeholders = 9,200 pages); a larger tree
  // is refused before its build (the page-file count) or during it (the folder count), so it cannot be built
  it('a Notion export at the page cap, each page with a same-named folder (matching, placeholders, levels)', async () => {
    const n = 4_000;
    mockFiles.metadata = null;
    mockFiles.list = [];
    for (let i = 0; i < n; i++) {
      mockFiles.list.push(path.join(EXTRACT, `P${i} ${hex32(i)}.html`));
      mockFiles.list.push(path.join(EXTRACT, `P${i}`, `C ${hex32(i + 10_000_000)}.html`));
      if (i % 10 === 0) mockFiles.list.push(path.join(EXTRACT, `Only${i}`, `Deep`, `D ${hex32(i + 20_000_000)}.html`));
    }
    const { slicer } = await treeBuildWithoutLongHold('notion');
    expect(slicer.maxSlice).toBeLessThanOrEqual(IMPORT_SLICE_UNITS + 64); // a slice, plus at most one page's path walk
    expect(slicer.pauses).toBeGreaterThan((10 * n) / IMPORT_SLICE_UNITS); // every step's loops paused
  });

  it('counts one unit per page (or per path segment walked) in every loop of the tree build', async () => {
    // n Notion pages, each with a same-named folder holding a child; every 10th also an `Only<i>/Deep/D` page. All
    // sibling buckets stay within NATIVE_SORT_MAX, so each sort is charged its length and the total is exact.
    const n = 1_500;
    const t = n / 10;
    mockFiles.metadata = null;
    mockFiles.list = [];
    for (let i = 0; i < n; i++) {
      mockFiles.list.push(path.join(EXTRACT, `P${i} ${hex32(i)}.html`));
      mockFiles.list.push(path.join(EXTRACT, `P${i}`, `C ${hex32(i + 10_000_000)}.html`));
      if (i % 10 === 0) mockFiles.list.push(path.join(EXTRACT, `Only${i}`, `Deep`, `D ${hex32(i + 20_000_000)}.html`));
    }
    const files = 2 * n + t; // page files
    const folders = n + 2 * t; // P<i>, Only<i>, Only<i>/Deep
    const pages = files + 2 * t; // P<i> folders claim their page; Only<i> and Only<i>/Deep become placeholders
    const roots = n + t;
    const expected =
      files + // the page map
      (n * 1 + n * 2 + t * 3) + // folders with content: the segments of each page's directory, + 1
      files + // root-level items
      folders + // the partial-id partition
      files + // the Notion index
      folders + // placeholders
      (n * 1 + t * 1 + n * 2 + t * 2 + t * 3) + // parent links: the segments walked, + 1
      pages + // sibling buckets
      roots + roots + // the root bucket's sort and positions
      2 * (n + 2 * t) + // each one-child bucket: its sort and its position
      pages + // the link map
      (pages + (pages + (pages - roots)) + pages); // the levels: three passes, and one unit per child link
    const { slicer } = await treeBuild('notion');
    expect(slicer.total).toBe(expected);
  });

  // wiki-v2 issue 1035: 9,999 sibling pages under one `Root` wrapper folder, which is skipped (not a page): just under the
  // 10,000-page cap; still far past NATIVE_SORT_MAX
  it('a flat Docmost export of 9,999 sibling pages with metadata positions (the sliced sort)', async () => {
    const n = 9_999;
    const pages: Record<string, { position: string }> = {};
    mockFiles.list = [];
    for (let i = 0; i < n; i++) {
      const rel = `Root/Page ${i} title.md`;
      mockFiles.list.push(path.join(EXTRACT, rel));
      pages[encodeFilePath(rel)] = { position: `a${(i * 7919) % n}` };
    }
    mockFiles.metadata = { source: 'docmost', pages };
    const { slicer } = await treeBuildWithoutLongHold('generic');
    expect(slicer.maxSlice).toBeLessThanOrEqual(IMPORT_SLICE_UNITS + 64);
    // wiki-v2 issue 1080: the tree build's other loops charge about 13 units per page, and the sliced sort of the one
    // 9,999-page bucket about 4.6 more (n for its runs, ~2.6n merging its five runs, n copying back): about 86 pauses.
    // A sort that charged nothing (a native sort of the whole bucket) would leave about 63.
    expect(slicer.pauses).toBeGreaterThan((15 * n) / IMPORT_SLICE_UNITS);
  });
});
