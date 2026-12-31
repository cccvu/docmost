/**
 * The block-start scan stops exactly where marked ends a paragraph, and the setext-heading check reads each list item
 * or other lexed string once. Fork-owned; the reader is editor-ext `ccc/markdown/block-starts.ts`.
 *
 * marked ends a paragraph at a GFM table's header line and delimiter row (cell counts unchecked) and at a list marker
 * with nothing after it. A scan that ran past those read the rest of the text again from every paragraph, and a
 * setext-heading check that scanned to the end of a list item from every line read the item once per line. Pinned:
 *  - the interrupt and setext text-end shapes are the installed marked's own (a marked bump that changes them fails);
 *  - a seeded sweep: the scan stops where marked's paragraph rule ends, and the setext-heading check reads text with
 *    no block opener as marked's own does, with controls showing the sweeps reach those shapes;
 *  - the characters scanned stay a constant per input character at n and 4n, with controls that grow with n: a scan
 *    that runs past a table or a bare list marker, and a reader with no per-string memo (`marked.lexer()` in a
 *    blockquote).
 * Its own file, so its large inputs add to no other spec file's worker heap.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import {
  HTML_TAGS,
  LIST_INTERRUPT,
  SETEXT_TEXT_ENDS,
  calloutCloserReadChars,
  closerReadChars,
  paragraphEndIndex,
  scannedChars,
  setextScannedChars,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';
import { TABLE_DELIMITER, TABLE_HEADER } from '@docmost/editor-ext/dist/lib/ccc/markdown/table-bounds';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const { Lexer, Marked, Tokenizer, marked } = fromEditorExt('marked');
const RULES = Lexer.rules.block.gfm;

const md = (markdown: string): string => markdownToHtml(markdown) as string;
const stock = new Marked();
stock.setOptions({ breaks: true });

function* inputs(seed: number, count: number, pieces: string[], maxPieces: number) {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = '';
    const len = 1 + Math.floor(next() * maxPieces);
    for (let k = 0; k < len; k++) text += pieces[Math.floor(next() * pieces.length)];
    yield text;
  }
}
/** Lines of every block kind; no `$` and no `:::`, so no block formula or callout can cut. */
const PIECES = ['\n', '\n', '\n', '\n\n', ' ', '    ', '\t', 'a', 'b c', '=', '===', '-', '---', '***', '___', '_ _ _',
  '* ', '*\t', '- ', '+ ', '1. ', '1)\t', '2. ', '  - ', '#', '# ', '>', '> ', '```', '~~~', '<div a', '<div>', '<!--',
  '<x>', '|', '|a|b|', '|-|', '|-|-|', ':-', ' | ', '\u2028'];

describe('the paragraph ends the scan stops at are marked 17\'s own', () => {
  it('a list item start, a bare marker included', () => {
    expect(RULES.paragraph.source).toContain(`|${LIST_INTERRUPT}|`);
  });

  it('a GFM table: header line and delimiter row, then a line break or the end, with no cell count', () => {
    const table = RULES.table.source;
    expect(table.startsWith(String.raw`^ *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})(?:\n(`)).toBe(true);
    // The rows group may match nothing, so the table ends the paragraph right after its delimiter row.
    expect(table.endsWith(String.raw`.*(?:\n|$))*)\n*|$)`)).toBe(true);
    expect(RULES.paragraph.source).toContain(table.slice(1));
  });

  it('the lines that end a setext heading\'s text', () => {
    expect(RULES.lheading.source).toBe(
      `^(?!${SETEXT_TEXT_ENDS})((?:.|\\n(?!\\s*?\\n|${SETEXT_TEXT_ENDS}))+?)\\n {0,3}(=+|-+) *(?:\\n+|$)`,
    );
  });
});

/** Where marked's paragraph rule ends `text`, as the scan reports it: the line break, or the end of the text. */
const paragraphEnd = (paragraph: RegExp, text: string) => {
  const end = paragraph.exec(text)[0].length;
  return end === text.length - 1 ? text.length : end;
};
const scanEnd = (text: string) => {
  const at = paragraphEndIndex(text.slice(1));
  return at === -1 ? text.length : at + 1;
};
/** The controls' narrower paragraph ends: no table, and a list item only with text on its first line. */
const NARROW_PARAGRAPH_END = new RegExp(
  `^([^\\n]+(?:\\n(?!${[
    String.raw` *\n`,
    String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n|$)`,
    String.raw` {0,3}(?:#{1,6}(?:\s|$)|>|(?:[*+-]|1[.)]) +\S)`,
    String.raw` {0,3}(?:\x60{3,}(?=[^\x60\n]*\n)|~{3,}(?!~))[^\n$:]*\n`,
    String.raw`<\/?(?:${HTML_TAGS})(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)`,
  ].join('|')})[^\\n]+)*)`,
);

describe('a seeded sweep against marked', () => {
  // No `:` either: a fence line holding one is the scan's one narrower end (it is cut on that line, if anywhere).
  const texts = [...inputs(1717, 20_000, PIECES.filter((p) => !p.includes(':')), 30)].map((t) => `p${t}`);

  it('20,000 texts: the scan stops exactly where marked\'s paragraph ends', () => {
    const off = texts.filter((t) => scanEnd(t) !== paragraphEnd(RULES.paragraph, t));
    expect(off.slice(0, 5)).toEqual([]);
  });

  it('control: the sweep holds paragraphs that the narrower paragraph ends run past', () => {
    const off = texts.filter((t) => paragraphEnd(NARROW_PARAGRAPH_END, t) !== paragraphEnd(RULES.paragraph, t));
    expect(off.length).toBeGreaterThan(1_000);
  });

  /** A token list's block structure: each block's type and raw text, and the blocks inside a list or blockquote. */
  type Shape = Array<[string, string, Shape | Shape[] | 0]>;
  const shape = (tokens: Array<Record<string, any>>): Shape =>
    tokens.map((t) => [
      t.type,
      t.raw,
      t.type === 'list' ? t.items.map((i) => shape(i.tokens)) : t.type === 'blockquote' ? shape(t.tokens) : 0,
    ]);
  const real = (t: string) => shape(lexWithCallKeys(t, marked.defaults));
  const stockShape = (t: string) => shape(stock.lexer(t));
  const blocks = [...inputs(1718, 20_000, PIECES, 30)];

  it('20,000 texts with no block opener lex as in stock marked, setext headings included', () => {
    const off = blocks.filter((t) => JSON.stringify(real(t)) !== JSON.stringify(stockShape(t)));
    expect(off.slice(0, 5)).toEqual([]);
    expect(blocks.filter((t) => real(t).some(([type]) => type === 'heading')).length).toBeGreaterThan(1_000);
  });

  // The setext check reads past a paragraph end that does not end a heading's text, as marked does.
  it('control: the sweep holds setext headings whose text runs past a paragraph end', () => {
    const clipped = new Marked();
    clipped.use({
      tokenizer: {
        lheading(this: unknown, src: string) {
          return Tokenizer.prototype.lheading.call(this, src.slice(0, paragraphEnd(RULES.paragraph, src) + 1));
        },
      },
    });
    const off = blocks.filter((t) => JSON.stringify(shape(clipped.lexer(t))) !== JSON.stringify(stockShape(t)));
    expect(off.length).toBeGreaterThan(40);
  });
});

/** Characters each scan passed over and each closer search read, per input character, converting `input` once. */
const perChar = (convert: (s: string) => unknown, input: string) => {
  const before = [scannedChars(), setextScannedChars(), closerReadChars(), calloutCloserReadChars()];
  convert(input);
  const after = [scannedChars(), setextScannedChars(), closerReadChars(), calloutCloserReadChars()];
  const [start, setext, closer, callout] = after.map((v, i) => (v - before[i]) / input.length);
  return { start, setext, closer, callout };
};
/** Linear: at n and 4n, each scan passes over each character at most twice and each closer search reads it once. */
const expectLinearCounts = (unit: (n: number) => string, n: number) => {
  for (const input of [unit(n), unit(4 * n)]) {
    const c = perChar(md, input);
    expect(c.start).toBeLessThanOrEqual(2);
    expect(c.setext).toBeLessThanOrEqual(2);
    expect(c.closer).toBeLessThanOrEqual(1);
    expect(c.callout).toBeLessThanOrEqual(1);
    expect(c.start + c.setext).toBeGreaterThan(0);
  }
};
/** What a scan with the narrower ends passes over, from every top-level paragraph's start to its next such end. */
const narrowScanPerChar = (input: string) => {
  let at = 0;
  let read = 0;
  for (const token of stock.lexer(input)) {
    if (token.type === 'paragraph') read += paragraphEnd(NARROW_PARAGRAPH_END, input.slice(at));
    at += token.raw.length;
  }
  return read / input.length;
};

describe('the scans stay linear (counted, not timed)', () => {
  it.each([
    ['paragraphs, each ended by a bare list marker', (n: number) => 'p\n* \n'.repeat(n)],
    ['paragraphs, each ended by a table', (n: number) => 'y\n|a|\n|-|\n    c\n'.repeat(n)],
    ['paragraphs, each ended by a table marked then refuses', (n: number) => 'p\n|a|b|\n|-|\n'.repeat(n)],
  ])('%s', (_, unit) => {
    expectLinearCounts(unit, 2_000);
    // Control: the narrower paragraph ends let each paragraph's scan run to the end of the text.
    expect(narrowScanPerChar(unit(500))).toBeGreaterThan(100);
    expect(narrowScanPerChar(unit(2_000))).toBeGreaterThan(3 * narrowScanPerChar(unit(500)));
  }, 60_000);

  it.each([
    ['one long list item', (n: number) => '- a\n' + '  b\n'.repeat(n)],
    ['a list item read as top level after a nested list', (n: number) => '- a\n  - b\n' + '  p\n  * \n'.repeat(n)],
    ['refused tables in a blockquote', (n: number) => '> |a|b|\n> :-\n'.repeat(n)],
    ['blockquote paragraphs ended by tables, then a `$$` with no closer',
      (n: number) => '> y\n> |a|\n> |-|\n>     c\n'.repeat(n / 4) + '> $$ z\n' + '>\n> w\n'.repeat(n)],
  ])('%s', (_, unit) => {
    expectLinearCounts(unit, 2_000);
  }, 60_000);

  // `marked.lexer()` skips hooks, so it lexes with no call keys, and a blockquote's text gets no setext memo.
  it('control: with no per-string memo, the setext check rereads a blockquote from every line', () => {
    const unit = (n: number) => '> |a|b|\n> :-\n'.repeat(n);
    const small = perChar((s) => marked.lexer(s), unit(500)).setext;
    expect(small).toBeGreaterThan(100);
    expect(perChar((s) => marked.lexer(s), unit(2_000)).setext).toBeGreaterThan(3 * small);
  }, 60_000);
});

// A cut is never made beyond a paragraph end marked then refuses (the table's cell counts differ, the bare marker's
// item is empty), so the next paragraph never merges back into the one before it: paragraphs split as stock marked's.
describe('no paragraph merges across an interrupt marked refuses', () => {
  const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
  const CALLOUT = (x: string) => `<div data-type="callout" data-callout-type="info"><p>${x}</p>\n</div>`;
  it.each([
    ['p\n|a|b|\n|-|\nq $$x$$ r', BLOCK('x'), '$$x$$'],
    ['a $$x$$ b\np\n|a|b|\n|-|\nq', BLOCK('x'), '$$x$$'],
    ['p\n* \nq $$x$$ r', BLOCK('x'), '$$x$$'],
    ['p\n*\t\nq $$x$$ r', BLOCK('x'), '$$x$$'],
    ['p\n1. \nq :::info x::: r', CALLOUT('x'), ':::info x:::'],
  ])('%j splits as stock marked, the cut aside', (markdown, block, source) => {
    expect(md(markdown).split(`</p>\n${block}<p>`).join(source)).toBe(stock.parse(markdown));
  });
});

describe('what decides a setext heading', () => {
  const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
  const INLINE = (x: string) => `<span data-type="mathInline" data-katex="true">${x}</span>`;
  it.each([
    // A block opener first: a paragraph, cut like one (a table's header line included).
    ['p\nq $$x$$\n-', `<p>p<br>q </p>\n${BLOCK('x')}<ul>\n<li></li>\n</ul>\n`],
    ['- a\n  b $$x$$\n  ===', `<ul>\n<li>a<br>b ${INLINE('x')}<br>===</li>\n</ul>\n`],
    // An underline first, past a paragraph end that does not end the heading's text: marked's heading.
    ['a\n<div b\nc $$x$$ d\n===', `<h1>a<br>&lt;div b<br>c ${INLINE('x')} d</h1>\n`],
    // A list marker and a tab end the paragraph but not the heading's text, so no cut is made there: stock's heading.
    ['a\n*\t$$x$$\n===', '<h1>a<br>*\t$$x$$</h1>\n'],
    ['a\n*\t:::info x::: y\n===', '<h1>a<br>*\t:::info x::: y</h1>\n'],
    ['- a\n  b\n  c\n  ===', '<ul>\n<li><h1>a<br>b<br>c</h1>\n</li>\n</ul>\n'],
    // A line or character that ends the text first: no heading.
    ['a\n<div b\n> c\n===', '<p>a</p>\n<div b\n> c\n==='],
    ['a\u2028b\n===', '<p>a\u2028b<br>===</p>\n'],
  ])('%j', (markdown, html) => {
    expect(md(markdown)).toBe(html);
  });
});
