// The import formatter's slug helper is ESM-only; jest does not transform it (as bounded-html.spec.ts does).
jest.mock('@sindresorhus/slugify', () => ({
  __esModule: true,
  default: (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, ''),
}));

import { load, type CheerioAPI } from 'cheerio';
import { deriveColumnWidths, normalizeTableColumnWidths } from '../../integrations/import/utils/table-utils';
import { loadImportHtml, importHtmlBudget } from './bounded-html';
import { runImportFormat } from './import-prepass';
import {
  RAW_WALL_BACKSTOP_MS,
  STALL_MEASURABLE,
  STALL_SKIP_REASON,
  describeGap,
  startStallMonitor,
  type LoopGap,
} from './main-thread-stall.testkit';
import { COLLAB_LIMITS } from '../../authz/collab-ingress/content-rules';
import { CELL_SPAN_LIMITS, parseCellSpan } from '@docmost/editor-ext/dist/lib/ccc/table/safe-spans';

/**
 * #1024: the import pre-pass derives `colwidth` from `colspan`, `<colgroup>` and cell widths before the content reaches
 * the conversion worker. Spans are read as editor-ext's `parseCellSpan` reads them (1 when missing, not a finite number
 * or below 1, at most HTML's 1000), a table wider than 1000 columns keeps the schema default, and a pass over a document
 * writes at most 20,000 widths.
 * Honest tables come out as before. Runs in CI via the docmost-authz job's `src/editor-compat` root.
 */

const COLUMN_LIMIT = 1000;
const DOCUMENT_BUDGET = 20_000;

function normalize(html: string): string {
  const $ = load(html);
  normalizeTableColumnWidths($, $.root());
  return $.html();
}

/** Each table's first-row `colwidth` values, in document order; `undefined` where a cell has none. */
function firstRowColwidths(html: string): (string | undefined)[][] {
  const $ = load(html);
  return $('table')
    .toArray()
    .map((table) =>
      $(table)
        .find('> tbody > tr, > thead > tr, > tr')
        .first()
        .children('td, th')
        .toArray()
        .map((cell) => $(cell).attr('colwidth')),
    );
}

const entries = (colwidth: string | undefined): number => (colwidth === undefined ? 0 : colwidth.split(',').length);

const row = (cells: string): string => `<table><tbody><tr>${cells}</tr><tr><td>x</td></tr></tbody></table>`;

describe('#1024 import table column widths', () => {
  it('T1: colspan 1e6 with a width gives exactly 1000 entries', () => {
    const [[cw]] = firstRowColwidths(normalize(row('<td colspan="1000000" width="1000000">a</td>')));
    expect(entries(cw)).toBe(COLUMN_LIMIT);
    expect(new Set(cw!.split(','))).toEqual(new Set(['1000']));
  });

  it('T2: colspan 1e6 without a width gives exactly 1000 default entries', () => {
    const [[cw]] = firstRowColwidths(normalize(row('<td colspan="1000000">a</td>')));
    expect(entries(cw)).toBe(COLUMN_LIMIT);
    expect(new Set(cw!.split(','))).toEqual(new Set(['150']));
  });

  it('T3: a span that is negative, zero or not a number reads as 1; an entity-encoded span is clamped', () => {
    for (const span of ['-5', '0', 'abc', '']) {
      expect(firstRowColwidths(normalize(row(`<td colspan="${span}">a</td><td>b</td>`)))).toEqual([['150', '150']]);
    }
    const [[cw]] = firstRowColwidths(normalize(row('<td colspan="&#53;0000000">a</td>')));
    expect(entries(cw)).toBe(COLUMN_LIMIT);
    // The writer's own read: a cell that already has a colwidth still advances by its clamped span.
    expect(firstRowColwidths(normalize(row('<td colwidth="77" colspan="-5">a</td><td>b</td>')))).toEqual([['77', '150']]);
  });

  it('T4: a table wider than 1000 columns gets no widths; exactly 1000 does', () => {
    expect(firstRowColwidths(normalize(row('<td colspan="600">a</td><td colspan="600">b</td>')))).toEqual([
      [undefined, undefined],
    ]);
    const many = row('<td colspan="1000">a</td>'.repeat(50));
    expect(firstRowColwidths(normalize(many))[0].every((cw) => cw === undefined)).toBe(true);

    const [[a, b]] = firstRowColwidths(normalize(row('<td colspan="500">a</td><td colspan="500">b</td>')));
    expect([entries(a), entries(b)]).toEqual([500, 500]);

    const colgroup = (n: number) =>
      `<table><colgroup>${'<col width="40">'.repeat(n)}</colgroup><tbody><tr><td colspan="${n}">a</td></tr></tbody></table>`;
    expect(firstRowColwidths(normalize(colgroup(COLUMN_LIMIT + 1)))).toEqual([[undefined]]);
    const [[wide]] = firstRowColwidths(normalize(colgroup(COLUMN_LIMIT)));
    expect(entries(wide)).toBe(COLUMN_LIMIT);
  });

  it('T5: a document gets at most 20,000 widths; the table that would pass it ends normalization', () => {
    const html = row('<td colspan="1000">a</td>').repeat(21) + row('<td>small</td>');
    const widths = firstRowColwidths(normalize(html)).map(([cw]) => cw);
    expect(widths.slice(0, 20).every((cw) => entries(cw) === COLUMN_LIMIT)).toBe(true);
    expect(widths.slice(20)).toEqual([undefined, undefined]);
    expect(widths.reduce((sum, cw) => sum + entries(cw), 0)).toBeLessThanOrEqual(DOCUMENT_BUDGET);

    // 20 × 999 leaves 20: a table of 21 ends normalization, so the one-column table after it is not written either.
    const ends = row('<td colspan="999">a</td>').repeat(20) + row('<td colspan="21">b</td>') + row('<td>c</td>');
    expect(firstRowColwidths(normalize(ends)).map(([cw]) => entries(cw))).toEqual([...Array(20).fill(999), 0, 0]);
  });

  it('T6: a second pass (the zip import normalizes twice) is byte-identical', () => {
    const html =
      row('<td width="80">a</td><td colspan="2" style="width: 120px">b</td>') +
      row('<td colspan="1000">a</td>').repeat(25) +
      row('<td colspan="5000" width="9">a</td><td colspan="-3">b</td>') +
      '<table><colgroup><col width="100"><col></colgroup><tr><td>a</td><td>b</td></tr></table>';
    const once = normalize(html);
    expect(normalize(once)).toBe(once);
  });

  it('T7: honest tables come out as before (golden)', () => {
    expect(
      normalize('<table><colgroup><col width="100"><col style="width: 200px"></colgroup><tr><td>a</td><td>b</td></tr></table>'),
    ).toBe(
      '<html><head></head><body><table><colgroup><col width="100"><col style="width: 200px"></colgroup><tbody><tr><td colwidth="100">a</td><td colwidth="200">b</td></tr></tbody></table></body></html>',
    );
    expect(normalize('<table><tr><td colspan="2" width="300">a</td></tr></table>')).toBe(
      '<html><head></head><body><table><tbody><tr><td colspan="2" width="300" colwidth="150,150">a</td></tr></tbody></table></body></html>',
    );
    expect(normalize('<table><tr><td colwidth="77">a</td><td>b</td></tr></table>')).toBe(
      '<html><head></head><body><table><tbody><tr><td colwidth="77">a</td><td colwidth="150">b</td></tr></tbody></table></body></html>',
    );
    // A Markdown-sourced table carries no widths: each column gets the default.
    expect(
      normalize('<table><thead><tr><th>h1</th><th>h2</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'),
    ).toBe(
      '<html><head></head><body><table><thead><tr><th colwidth="150">h1</th><th colwidth="150">h2</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></body></html>',
    );
  });

  it("T8: the column limit equals the collab guard's table width and editor-ext's colspan clamp", () => {
    expect(COLLAB_LIMITS.tableWidth).toBe(COLUMN_LIMIT);
    expect(CELL_SPAN_LIMITS.colspan).toBe(COLUMN_LIMIT);
    const [[cw]] = firstRowColwidths(normalize(row(`<td colspan="${CELL_SPAN_LIMITS.colspan + 1}">a</td>`)));
    expect(entries(cw)).toBe(CELL_SPAN_LIMITS.colspan);
    const wide = (n: number) => row('<td>a</td>'.repeat(n));
    expect(firstRowColwidths(normalize(wide(COLLAB_LIMITS.tableWidth)))[0].every((c) => c === '150')).toBe(true);
    expect(firstRowColwidths(normalize(wide(COLLAB_LIMITS.tableWidth + 1)))[0].every((c) => c === undefined)).toBe(
      true,
    );
  });

  it("T9: a span reads as editor-ext's parseCellSpan reads it", () => {
    for (const span of ['-5', '0', 'abc', '', '1.5', '7', ' 7', '+3', '0x10', '999', '1000', '1001', '1e6', '1e21', '9'.repeat(400)]) {
      const [[cw]] = firstRowColwidths(normalize(row(`<td colspan="${span}">a</td>`)));
      expect([span, entries(cw)]).toEqual([span, parseCellSpan(span, CELL_SPAN_LIMITS.colspan)]);
    }
  });

  it('T10: deriveColumnWidths builds no array for a table wider than 1000 columns on its own', () => {
    const derive = (html: string) => {
      const $ = load(html);
      return deriveColumnWidths($, $('table').first());
    };
    expect(derive(row('<td colspan="600" width="600">a</td><td colspan="600" width="600">b</td>'))).toBeNull();
    expect(derive(row('<td colspan="1000" width="1000">a</td>'))).toHaveLength(COLUMN_LIMIT);
    const colgroup = (n: number) => `<table><colgroup>${'<col width="40">'.repeat(n)}</colgroup><tr><td>a</td></tr></table>`;
    expect(derive(colgroup(COLUMN_LIMIT + 1))).toBeNull();
    expect(derive(colgroup(COLUMN_LIMIT))).toHaveLength(COLUMN_LIMIT);
  });
});

describe('wiki-v2 issue 1055: table widths through the import entry point, and the first-row lookup', () => {
  /** Every colwidth entry in the output HTML. */
  const allEntries = (html: string): number => {
    const $ = load(html);
    let n = 0;
    $('[colwidth]').each((_, el) => {
      n += entries($(el).attr('colwidth'));
    });
    return n;
  };
  const zip = { currentFilePath: 'a.html', links: [], creatorId: 'u1', sourcePageId: 'p1', workspaceId: 'w1' };
  const wideTables = row('<td colspan="1000">a</td>').repeat(DOCUMENT_BUDGET / COLUMN_LIMIT + 1);

  it('T11: the import-format op (the formatter on the bounded loader) keeps the column and document bounds', async () => {
    const single = await runImportFormat({ html: row('<td colspan="1000000">a</td>'), maxChars: 16 << 20 });
    expect(allEntries(single.html)).toBe(COLUMN_LIMIT);
    const many = await runImportFormat({ html: wideTables, maxChars: 16 << 20 });
    expect(allEntries(many.html)).toBe(DOCUMENT_BUDGET);
    // A zip page runs the formatter and then the single-file stage: the second pass writes nothing new.
    const zipped = await runImportFormat({ html: wideTables, maxChars: 16 << 20, zip });
    expect(allEntries(zipped.html)).toBe(DOCUMENT_BUDGET);
  });

  /** The first row the selector `> tbody > tr, > thead > tr, > tr` matches first, per table (document order). */
  const selectorFirstRow = ($: CheerioAPI, table: any) => table.find('> tbody > tr, > thead > tr, > tr').first();

  /** For each table: the one row whose own cells got a colwidth is the row the selector picks (or none, with none). */
  const expectSelectorRow = ($: CheerioAPI) => {
    $('table').each((_, el) => {
      const table = $(el);
      const expected = selectorFirstRow($, table).get(0);
      const written = table
        .children('tbody, thead, tfoot')
        .children('tr')
        .add(table.children('tr'))
        .filter((_, tr) => $(tr).children('[colwidth]').length > 0)
        .toArray();
      expect(written).toEqual(expected ? [expected] : []);
    });
  };

  it.each([
    ['tfoot first', '<table><tfoot><tr><td>f</td></tr></tfoot><tbody><tr><td>b</td></tr></tbody></table>'],
    ['empty thead, then tbody', '<table><thead></thead><tbody><tr><td>b</td></tr></tbody></table>'],
    ['empty tbody, then thead', '<table><tbody></tbody><thead><tr><th>h</th></tr></thead></table>'],
    ['tbody, then thead', '<table><tbody><tr><td>b</td></tr></tbody><thead><tr><th>h</th></tr></thead></table>'],
    ['caption and colgroup first', '<table><caption>c</caption><colgroup><col width="50"></colgroup><tr><td>a</td></tr></table>'],
    ['a comment before the row', '<table><!-- c --><tr><td>a</td></tr></table>'],
    ['a nested table in the first cell', '<table><tr><td><table><tr><td>in</td><td>2</td></tr></table></td></tr><tr><td>x</td></tr></table>'],
    ['no rows', '<table><caption>x</caption></table>'],
  ])('T12: the first-row lookup matches the selector: %s', (_name, html) => {
    const $ = load(html);
    normalizeTableColumnWidths($, $.root());
    expectSelectorRow($);
  });

  it('T12: a row that is the table’s own child, before its tbody, is the first row (as the selector reads it)', () => {
    for (const [html, mode] of [
      ['<table><tbody><tr><td>b</td></tr></tbody></table>', 'dom'],
      ['<table><thead/><tr><td>a</td></tr><tbody><tr><td>b</td></tr></tbody></table>', 'xml'],
    ] as const) {
      const $ = mode === 'xml' ? load(html, { xml: true }) : load(html);
      if (mode === 'dom') $('table').prepend('<tr><td>d</td></tr>');
      normalizeTableColumnWidths($, $.root());
      expectSelectorRow($);
    }
  });

  if (!STALL_MEASURABLE) console.info(STALL_SKIP_REASON);
  (STALL_MEASURABLE ? it : it.skip)('T12: 127 nested tables (the deepest the bounded loader admits) over 199,000 leaves normalize in time linear in the document', () => {
    const LEVELS = 127; // html + body + 4 open elements per level, 510 of 512
    const html = '<table><tbody><tr><td>'.repeat(LEVELS) + '<b></b>'.repeat(199_000) + '</td></tr></tbody></table>'.repeat(LEVELS);
    const $ = loadImportHtml(html); // reachable: within the element and depth caps
    expect(importHtmlBudget($)!.elements).toBeLessThanOrEqual(200_000);
    // Normalization against a linear walk of the same DOM, the fastest of REPS each: a relative bound holds under runner
    // load, while a per-table or per-cell rescan is over 100×. Each round times a pass on fresh input (its only DOM change
    // is colwidth) and then a second pass on the normalized result, where every first-row cell takes the colwidth skip
    // (a zip page's second pass, #1305).
    const REPS = 5;
    type Pass = { workMs: number; wallMs: number; gap?: LoopGap };
    const measure = (work: () => void): Pass => {
      const started = performance.now();
      // the most the pass's own work could be: GC pauses netted out (main-thread-stall.testkit.ts, wiki-v2 #1743)
      const monitor = startStallMonitor({ keepOverMs: 0 });
      try {
        work();
      } catch (e) {
        monitor.stop();
        throw e;
      }
      const { maxWorkHiMs, gaps } = monitor.stop();
      const wallMs = performance.now() - started;
      const gap = gaps.reduce<LoopGap | undefined>((worst, g) => (!worst || g.workHiMs > worst.workHiMs ? g : worst), undefined);
      return { workMs: maxWorkHiMs, wallMs, gap };
    };
    const walks: Pass[] = [];
    const freshNorms: Pass[] = [];
    const repeatNorms: Pass[] = [];
    for (let round = 0; round < REPS; round++) {
      let tables = 0;
      walks.push(
        measure(() => {
          tables = $.root().find('table').length;
        }),
      );
      expect(tables).toBe(LEVELS);
      $('[colwidth]').removeAttr('colwidth');
      expect($('[colwidth]').length).toBe(0);
      freshNorms.push(measure(() => normalizeTableColumnWidths($, $.root())));
      // each level's one first-row cell gets a colwidth
      expect($('[colwidth]').length).toBe(LEVELS);
      repeatNorms.push(measure(() => normalizeTableColumnWidths($, $.root())));
      expect($('[colwidth]').length).toBe(LEVELS);
    }
    const fastest = (passes: Pass[]) => passes.reduce((best, p) => (p.workMs < best.workMs ? p : best));
    const minWalk = fastest(walks);
    // The walk is floored at 1 ms for the bound, so a walk that rounds to 0 ms does not demand a 0 ms normalization.
    const verdict = (label: string, norms: Pass[]): string => {
      const minNorm = fastest(norms);
      const minNormWall = Math.min(...norms.map((p) => p.wallMs));
      const ratio = minNorm.workMs / Math.max(minWalk.workMs, 1);
      if (ratio < 10 && minNormWall < RAW_WALL_BACKSTOP_MS) return 'within budget';
      return [
        `fastest ${label} ${minNorm.workMs.toFixed(1)} ms vs fastest walk ${minWalk.workMs.toFixed(1)} ms: ratio ${ratio.toFixed(1)} (bound 10, walk floored at 1 ms); fastest ${label} raw wall ${minNormWall.toFixed(1)} ms (backstop ${RAW_WALL_BACKSTOP_MS} ms)`,
        `walk: ${minWalk.gap ? describeGap(minWalk.gap) : 'no gap recorded'}`,
        `${label}: ${minNorm.gap ? describeGap(minNorm.gap) : 'no gap recorded'}`,
      ].join('\n');
    };
    expect(verdict('normalization of fresh input', freshNorms)).toBe('within budget');
    expect(verdict('normalization of normalized input', repeatNorms)).toBe('within budget');
    let cell = $('body').children('table');
    const firstCell = (table: typeof cell) => table.children('tbody').children('tr').first().children('td').first();
    expect(firstCell(cell).attr('colwidth')).toBe('150');
    for (let i = 1; i < LEVELS; i++) cell = firstCell(cell).children('table');
    expect(cell.length).toBe(1);
    expect(firstCell(cell).attr('colwidth')).toBe('150');
  });
});
