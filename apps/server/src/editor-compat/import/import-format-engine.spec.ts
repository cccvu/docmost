jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, runImportOp: jest.fn() };
});

import { runImportOp } from '../content-parse/content-parse.service';
import { ImportTaskFailure, importTaskError } from '../content-parse/import-limits';
import {
  formatImportPage,
  ImportBacklinkSet,
  importBacklinksTooManyMessage,
  MAX_IMPORT_BACKLINKS,
  pageLinkSubset,
  prepassImportHtml,
} from './import-format-engine';

/**
 * wiki-v2 issue 1032: the engine side of the `import-format` op (import-format-engine.ts) and the zip import's
 * backlink set:
 *   - what the engine sends the child: the page's link subset only, its zip context, the output cap, its queue;
 *   - the backlinks as compact de-duplicated pairs, in first-seen order, filtered and batched as upstream inserted
 *     them; past 1,000,000 distinct pairs the import fails (an authored message naming the limit), at the pair that
 *     crosses it, inside the transaction.
 */

const op = runImportOp as jest.Mock;
beforeEach(() => op.mockReset());

const meta = (id: string) => ({ id, title: id, slugId: `s-${id}` });

describe('pageLinkSubset', () => {
  it('keeps the link targets that are pages, in the order the page links to them', () => {
    const map = new Map([
      ['a.md', meta('A')],
      ['b.md', meta('B')],
      ['c.md', meta('C')],
    ]);
    expect(pageLinkSubset(['c.md', 'x.png', 'a.md'], map)).toEqual([
      ['c.md', meta('C')],
      ['a.md', meta('A')],
    ]);
  });
});

describe('formatImportPage / prepassImportHtml: what crosses to the child', () => {
  it('a zip page: its link subset, its context, the Markdown HTML cap, the import’s queue; counts logged, never content', async () => {
    op.mockResolvedValueOnce({ html: '<p>out</p>', backlinks: [{ sourcePageId: 'P', targetPageId: 'A', workspaceId: 'w' }], warnings: { ImportFormatter: 2 } });
    const queue = { principal: 'user:u', waitMs: 1, batch: true } as any;
    const logger = { warn: jest.fn() };
    const map = new Map([
      ['docs/a.md', meta('A')],
      ['docs/z.md', meta('Z')],
    ]);
    const out = await formatImportPage({
      html: '<a href="a.md">a</a>',
      linkTargets: ['docs/a.md'],
      currentFilePath: 'docs/p.md',
      filePathToPageMetaMap: map,
      creatorId: 'u',
      sourcePageId: 'P',
      workspaceId: 'w',
      spaceSlug: 'eng',
      queue,
      logger,
    });
    expect(op).toHaveBeenCalledWith(
      'import-format',
      {
        html: '<a href="a.md">a</a>',
        zip: { currentFilePath: 'docs/p.md', links: [['docs/a.md', meta('A')]], creatorId: 'u', sourcePageId: 'P', workspaceId: 'w', spaceSlug: 'eng' },
        maxChars: 8 * 1024 * 1024,
      },
      queue,
      { maxChars: 8 * 1024 * 1024 },
    );
    expect(out).toEqual({ html: '<p>out</p>', backlinks: [{ sourcePageId: 'P', targetPageId: 'A', workspaceId: 'w' }], pageIcon: undefined });
    expect(logger.warn).toHaveBeenCalledWith('Import format: ImportFormatter=2');
  });

  it('the single-file pre-pass: no zip context, an import-class queue by default', async () => {
    op.mockResolvedValueOnce({ html: '<p>n</p>' });
    await expect(prepassImportHtml('<p>x</p>')).resolves.toBe('<p>n</p>');
    const [name, payload, queue] = op.mock.calls[0];
    expect(name).toBe('import-format');
    expect(payload).toEqual({ html: '<p>x</p>', maxChars: 8 * 1024 * 1024 });
    expect(queue).toMatchObject({ class: 'import' });
  });
});

describe('ImportBacklinkSet', () => {
  const link = (s: string, t: string) => ({ sourcePageId: s, targetPageId: t, workspaceId: 'ignored' });
  const rows = (set: ImportBacklinkSet, valid: string[], size = 100) =>
    [...set.batches('w', new Set(valid), size)];

  it('de-duplicates, keeps first-seen order, drops pairs naming a page outside the import', () => {
    const set = new ImportBacklinkSet(['A', 'B', 'C']);
    set.add([link('A', 'B'), link('A', 'C'), link('A', 'B')]);
    set.add([link('B', 'A'), link('B', 'X'), link('A', 'C')]);
    expect(set.size).toBe(3);
    expect(rows(set, ['A', 'B', 'C'])).toEqual([
      [
        { sourcePageId: 'A', targetPageId: 'B', workspaceId: 'w' },
        { sourcePageId: 'A', targetPageId: 'C', workspaceId: 'w' },
        { sourcePageId: 'B', targetPageId: 'A', workspaceId: 'w' },
      ],
    ]);
  });

  it('inserts only pairs between pages that were inserted, in batches', () => {
    const set = new ImportBacklinkSet(['A', 'B', 'C']);
    set.add([link('A', 'B'), link('A', 'C'), link('B', 'C'), link('C', 'A')]);
    expect(rows(set, ['A', 'C'], 1)).toEqual([
      [{ sourcePageId: 'A', targetPageId: 'C', workspaceId: 'w' }],
      [{ sourcePageId: 'C', targetPageId: 'A', workspaceId: 'w' }],
    ]);
    expect(rows(set, [])).toEqual([]);
  });

  it('the limit is 1,000,000 distinct pairs', () => {
    expect(MAX_IMPORT_BACKLINKS).toBe(1_000_000);
    expect(importBacklinksTooManyMessage()).toBe(
      'Import failed: this export has more than 1,000,000 links between pages; split it into smaller exports and import them one at a time',
    );
  });

  it('exactly the limit is kept; one more distinct pair fails with the authored message (a repeat never does)', () => {
    const set = new ImportBacklinkSet(['A', 'B', 'C'], 3);
    set.add([link('A', 'B'), link('A', 'C'), link('B', 'A')]);
    expect(() => set.add([link('A', 'B'), link('B', 'A')])).not.toThrow(); // repeats at the limit
    let err: unknown;
    try {
      set.add([link('C', 'A')]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect((err as Error).message).toBe(
      'Import failed: this export has more than 3 links between pages; split it into smaller exports and import them one at a time',
    );
    // stored as is: path-free, never prefixed with a file (importTaskError passes an authored failure through)
    expect(importTaskError(err, { file: 'docs/a.md', logger: { error: jest.fn() } }).message).toBe((err as Error).message);
    expect(set.size).toBe(3);
  });

  it('at the real limit: 1,000 pages × 1,000 targets fit; the 1,000,001st distinct pair is refused', () => {
    const ids = Array.from({ length: 1_001 }, (_, i) => `p${i}`);
    const set = new ImportBacklinkSet(ids);
    for (let s = 0; s < 1_000; s++) {
      const out = [];
      for (let t = 0; t < 1_000; t++) out.push(link(ids[s], ids[t]));
      set.add(out);
    }
    expect(set.size).toBe(1_000_000);
    expect(() => set.add([link(ids[1_000], ids[0])])).toThrow(ImportTaskFailure);
  });
});
