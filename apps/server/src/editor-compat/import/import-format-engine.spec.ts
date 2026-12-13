jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, runImportOp: jest.fn(), convertImportPage: jest.fn() };
});

import { TiptapTransformer } from '@hocuspocus/transformer';
import * as Y from 'yjs';
import { tiptapExtensions } from '../../collaboration/collaboration.util';
import { ContentNotAllowedException, JSON_WALK_SLICE_NODES } from '../../authz/collab-ingress/content-rules';
import { ContentTooComplexException, convertImportPage, runImportOp } from '../content-parse/content-parse.service';
import { ImportTaskFailure, importTaskError } from '../content-parse/import-limits';
import {
  formatImportPage,
  ImportBacklinkSet,
  importBacklinksTooManyMessage,
  MAX_IMPORT_BACKLINKS,
  isImportPagePassThrough,
  pageLinkSubset,
  parseImportPage,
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
  it('a zip page: its link subset, its context, the Markdown HTML cap, the import’s queue', async () => {
    op.mockResolvedValueOnce({ html: '<p>out</p>', backlinks: [{ sourcePageId: 'P', targetPageId: 'A', workspaceId: 'w' }] });
    const queue = { principal: 'user:u', waitMs: 1, batch: true } as any;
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
    expect(out).toEqual({ html: '<p>out</p>', backlinks: [{ sourcePageId: 'P', targetPageId: 'A', workspaceId: 'w' }] });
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

describe('wiki-v2 #1016 parseImportPage: an imported page is held to the content rules of every other write', () => {
  const convert = convertImportPage as jest.Mock;
  beforeEach(() => convert.mockReset());
  const queue = { principal: 'user:u', waitMs: 1 } as any;
  const p = (text = 'x') => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  const cell = (colspan = 1, attrs: Record<string, unknown> = {}) => ({ type: 'tableCell', attrs: { colspan, rowspan: 1, ...attrs }, content: [p()] });
  const table = (...rows: unknown[][]) => ({ type: 'doc', content: [{ type: 'table', content: rows.map((c) => ({ type: 'tableRow', content: c })) }] });
  const nested = (depth: number) => {
    let node: unknown = p();
    for (let i = 0; i < depth; i++) node = { type: 'blockquote', content: [node] };
    return { type: 'doc', content: [node] };
  };
  const reply = (content: unknown, ydoc: Uint8Array = new Uint8Array([1])) => ({ title: null, content, textContent: '', ydoc });
  const refusalOf = async (content: unknown) => {
    convert.mockResolvedValueOnce(reply(content));
    return parseImportPage('<p>x</p>', queue).then(
      () => null,
      (e) => e,
    );
  };

  it.each([
    ['two cells of colspan 600 in one row', table([cell(600), cell(600)]), { rule: 'table-size', node: 'table' }],
    ['2501 one-cell rows', table(...Array.from({ length: 2501 }, () => [cell()])), { rule: 'table-size', node: 'table' }],
    ['a 10,001-entry colwidth', table([cell(1, { colwidth: new Array(10_001).fill(1) })]), { rule: 'value-size', node: 'tableCell', attribute: 'colwidth' }],
  ])('%s: 400 content_not_allowed naming the rule', async (_name, content, body) => {
    const err = await refusalOf(content);
    expect(err).toBeInstanceOf(ContentNotAllowedException);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'content_not_allowed', ...body });
    expect(isImportPagePassThrough(err)).toBe(true);
  });

  it('element depth past the bound is 422 content_too_complex, as for every other write', async () => {
    const err = await refusalOf(nested(129));
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(err.getResponse()).toMatchObject({ code: 'content_too_complex' });
    expect(isImportPagePassThrough(err)).toBe(true);
  });

  it('honest content resolves, with what the child sent', async () => {
    const content = table([cell(1000)], ...Array.from({ length: 49 }, () => [cell()]));
    convert.mockResolvedValueOnce(reply(content));
    await expect(parseImportPage('<p>x</p>', queue, { format: 'markdown', anyHeadingLevel: true })).resolves.toMatchObject({
      prosemirrorJson: content,
    });
    expect(convert).toHaveBeenCalledWith('<p>x</p>', 'markdown', queue, { anyHeadingLevel: true });
  });

  it('scope: the Yjs bytes are held to their size only (ADR 0031 §9); the child builds them from the checked object', async () => {
    // The rules read the JSON. import-page.spec.ts pins that the child's Yjs state is built from that same object, so
    // the Yjs state holds to the same rules; a reply whose bytes were built from other content is not compared here.
    const other = Y.encodeStateAsUpdate(TiptapTransformer.toYdoc(table([cell(600), cell(600)]), 'default', tiptapExtensions));
    convert.mockResolvedValueOnce(reply({ type: 'doc', content: [p()] }, other));
    await expect(parseImportPage('<p>x</p>', queue)).resolves.toMatchObject({ prosemirrorJson: { type: 'doc' } });
  });

  it('wiki-v2 #1119: a large page is checked in slices, so the event loop runs while it is', async () => {
    const content = { type: 'doc', content: Array.from({ length: 4 * JSON_WALK_SLICE_NODES }, (_, i) => p(`line ${i}`)) };
    convert.mockResolvedValueOnce(reply(content));
    let turns = 0;
    let done = false;
    const count = () => {
      if (done) return;
      turns++;
      setImmediate(count);
    };
    const parsed = parseImportPage('<p>x</p>', queue);
    await Promise.resolve(); // the reply is in hand; from here the check runs
    setImmediate(count);
    await expect(parsed).resolves.toMatchObject({ prosemirrorJson: content });
    done = true;
    // two walks of 8N + 1 nodes, each yielding every N nodes, each yield two event-loop turns; a walk that stopped
    // yielding would leave about half of these
    const yields = 2 * Math.floor((8 * JSON_WALK_SLICE_NODES + 1) / JSON_WALK_SLICE_NODES);
    expect(turns).toBeGreaterThanOrEqual(2 * yields - 2);
  });

  it('isImportPagePassThrough: the converter refusals and the content rules pass through; anything else does not', () => {
    expect(isImportPagePassThrough(new ContentTooComplexException())).toBe(true);
    expect(isImportPagePassThrough(new ContentNotAllowedException({ rule: 'table-size', node: 'table' }))).toBe(true);
    expect(isImportPagePassThrough(new Error('x'))).toBe(false);
  });
});
