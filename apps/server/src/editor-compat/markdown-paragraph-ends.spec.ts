/**
 * The block-start scan stops exactly where marked ends a paragraph, and the setext-heading check reads each list item
 * or other lexed string once. Fork-owned; the reader is editor-ext `ccc/markdown/block-starts.ts`.
 *
 * marked ends a paragraph at a GFM table's header line and delimiter row (cell counts unchecked); a paragraph that
 * starts with a header its table tokenizer refused is one no table ends. A scan that ran past a paragraph's end read
 * the rest of the text again from every paragraph, and a setext-heading check that scanned to the end of a list item
 * from every line read the item once per line. Pinned:
 *  - the interrupt and setext text-end shapes are the installed marked's own (a marked bump that changes them fails);
 *  - a seeded sweep: the scan stops where marked's paragraph rule ends, and the setext-heading check reads text with
 *    no block opener as marked's own does, with controls showing the sweeps reach those shapes;
 *  - the characters scanned stay a constant per input character at n and 4n, with controls that grow with n: a scan
 *    that runs past a table, and a reader with no per-string memo (`marked.lexer()` in a blockquote).
 * Its own file, so its large inputs add to no other spec file's worker heap.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import {
  SETEXT_FIRST_LINE,
  SETEXT_TEXT_ENDS,
  blockStartCounts,
  paragraphEndIndex,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { LIST_INTERRUPT, TABLE_DELIMITER, TABLE_HEADER } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-rules';
import { lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';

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
  '<x>', '|', '|a|b|', '|-|', '|-|-|', ':-', ' | ', '\u2028', '\n|a|b|\n|-|\n'];

describe('the paragraph ends the scan stops at are the installed marked\'s own', () => {
  it('a list item start with text after its marker', () => {
    expect(RULES.paragraph.source).toContain(`|${LIST_INTERRUPT}|`);
  });

  it('a GFM table: header line and delimiter row, then a line break or the end, with no cell count and no rows', () => {
    const head = String.raw` *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})`;
    expect(RULES.table.source.startsWith(`^${head}(?:\\n(`)).toBe(true);
    expect(RULES.paragraph.source).toContain(`|${head}(?:\\n|$)|`);
    expect(RULES.paragraph.source).not.toContain(RULES.table.source.slice(1));
  });

  // The `lheading` bound compares this source too, and leaves a rule of another shape to marked.
  it('the lines that keep a setext heading from starting, and the lines that end its text', () => {
    expect(RULES.lheading.source).toBe(
      `^(?!${SETEXT_FIRST_LINE})((?:.|\\n(?!${SETEXT_TEXT_ENDS}))+?)\\n {0,3}(=+|-+)[ \\t]*(?:\\n+|$)`,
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
/** The controls' narrower paragraph ends: no table, no HTML block, and a list item only with spaces after its marker. */
const NARROW_PARAGRAPH_END = new RegExp(
  `^([^\\n]+(?:\\n(?!${[
    String.raw` *\n`,
    String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n|$)`,
    String.raw` {0,3}(?:#{1,6}(?:[ \t\n]|$)|>|(?:[*+-]|1[.)]) +[^ \t\n])`,
    String.raw` {0,3}(?:\x60{3,}(?=[^\x60\n]*\n)|~{3,}(?!~))[^\n$:]*\n`,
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
  const before = blockStartCounts();
  convert(input);
  const after = blockStartCounts();
  const per = (count: keyof typeof after) => (after[count] - before[count]) / input.length;
  return {
    start: per('scanned'),
    setext: per('setextScanned'),
    closer: per('mathCloserRead'),
    callout: per('calloutCloserRead'),
  };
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
    ['paragraphs, each ended by a table', (n: number) => 'y\n|a|\n|-|\n    c\n'.repeat(n)],
  ])('%s', (_, unit) => {
    expectLinearCounts(unit, 2_000);
    // Control: the narrower paragraph ends let each paragraph's scan run to the end of the text.
    expect(narrowScanPerChar(unit(500))).toBeGreaterThan(100);
    expect(narrowScanPerChar(unit(2_000))).toBeGreaterThan(3 * narrowScanPerChar(unit(500)));
  }, 60_000);

  // A bare list marker does not end a paragraph, and a table header marked refuses leaves a paragraph no table ends
  // (markedjs/marked#4218): each text below is one paragraph after the first, and its scan reads it once.
  it.each([
    ['paragraph lines with a bare list marker between', (n: number) => 'p\n* \n'.repeat(n)],
    ['paragraph lines with a table header marked refuses between', (n: number) => 'p\n|a|b|\n|-|\n'.repeat(n)],
  ])('%s', (_, unit) => {
    expectLinearCounts(unit, 2_000);
    expect(stock.lexer(unit(50)).filter((t: { type: string }) => t.type === 'paragraph')).toHaveLength(1);
  }, 60_000);

  it.each([
    ['paragraphs, each ended by a table, then a heading', (n: number) => 'y\n|a|\n|-|\n# c\n'.repeat(n)],
    ['one long list item', (n: number) => '- a\n' + '  b\n'.repeat(n)],
    ['a list item read as top level after a nested list', (n: number) => '- a\n  - b\n' + '  p\n  * \n'.repeat(n)],
    ['refused tables in a blockquote', (n: number) => '> |a|b|\n> :-\n'.repeat(n)],
    ['blockquote paragraphs ended by tables, then a `$$` with no closer',
      (n: number) => '> y\n> |a|\n> |-|\n>     c\n'.repeat(n / 4) + '> $$ z\n' + '>\n> w\n'.repeat(n)],
  ])('%s', (_, unit) => {
    expectLinearCounts(unit, 2_000);
  }, 60_000);

  // `marked.lexer()` skips hooks, so it lexes with no call keys, and a blockquote's text gets no setext memo.
  // Indented code does not end a setext heading's text, so each paragraph's check reads on to the end.
  it('control: with no per-string memo, the setext check rereads a blockquote from every paragraph', () => {
    const unit = (n: number) => '> y\n> |a|\n> |-|\n>     c\n'.repeat(n);
    const small = perChar((s) => marked.lexer(s), unit(500)).setext;
    expect(small).toBeGreaterThan(100);
    expect(perChar((s) => marked.lexer(s), unit(2_000)).setext).toBeGreaterThan(3 * small);
  }, 60_000);
});

// A cut is never made beyond a paragraph end marked then refuses (the table's cell counts differ, the bare marker's
// item is empty), so the next paragraph never merges back into the one before it: paragraphs split as stock marked's.
// marked strips the leading whitespace of the paragraph after a cut (markedjs/marked#4348), so `source` holds it.
describe('no paragraph merges across an interrupt marked refuses', () => {
  const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
  const CALLOUT = (x: string) => `<div data-type="callout" data-callout-type="info"><p>${x}</p>\n</div>`;
  it.each([
    ['p\n|a|b|\n|-|\nq $$x$$ r', BLOCK('x'), '$$x$$ '],
    ['a $$x$$ b\np\n|a|b|\n|-|\nq', BLOCK('x'), '$$x$$ '],
    ['p\n* \nq $$x$$ r', BLOCK('x'), '$$x$$ '],
    ['p\n*\t\nq $$x$$ r', BLOCK('x'), '$$x$$ '],
    ['p\n1. \nq :::info x::: r', CALLOUT('x'), ':::info x::: '],
    // After a refused header the paragraph reads on past a table marked would take elsewhere, so the cut after it
    // is made.
    ['p\n|a|b|\n|-|\nc|d\n-|-\ne $$x$$ f', BLOCK('x'), '$$x$$ '],
    ['|a|b|\n|-|\nc|d\n-|-\ne :::info x::: f', CALLOUT('x'), ':::info x::: '],
  ])('%j splits as stock marked, the cut aside', (markdown, block, source) => {
    const html = md(markdown);
    expect(html).toContain(block);
    expect(html.split(`</p>\n${block}<p>`).join(source)).toBe(stock.parse(markdown));
  });

  it('control: a valid table after the refused header holds a table only where no refused header comes first', () => {
    expect(stock.parse('c|d\n-|-\ne')).toContain('<table>');
    expect(stock.parse('p\n|a|b|\n|-|\nc|d\n-|-\ne')).not.toContain('<table>');
  });
});

describe('what decides a setext heading', () => {
  const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
  const INLINE = (x: string) => `<span data-type="mathInline" data-katex="true">${x}</span>`;
  it.each([
    // A block opener first: a paragraph, cut like one (a table's header line included).
    ['p\nq $$x$$\n-', `<p>p<br>q </p>\n${BLOCK('x')}<ul>\n<li></li>\n</ul>\n`],
    ['- a\n  b $$x$$\n  ===', `<ul>\n<li>a<br>b ${INLINE('x')}<br>===</li>\n</ul>\n`],
    // An underline first, past a paragraph end that does not end the heading's text (a table header marked refuses):
    // marked's heading, with no cut.
    ['a\n|b|c|\n|-|\nd $$x$$ e\n===', `<h1>a<br>|b|c|<br>|-|<br>d ${INLINE('x')} e</h1>\n`],
    ['a\n|b|c|\n|-|\nd :::info x::: e\n===', '<h1>a<br>|b|c|<br>|-|<br>d :::info x::: e</h1>\n'],
    ['- a\n  b\n  c\n  ===', '<ul>\n<li><h1>a<br>b<br>c</h1>\n</li>\n</ul>\n'],
    // A line or character that ends the text first: no heading.
    ['a\n<div b\nc $$x$$ d\n===', '<p>a</p>\n<div b\nc $$x$$ d\n==='],
    ['a\n*\t$$x$$\n===', `<p>a</p>\n<ul>\n<li>${BLOCK('x')}<pre><code>===\n</code></pre>\n</li>\n</ul>\n`],
    ['a\n*\t:::info x::: y\n===', '<p>a</p>\n<ul>\n<li><div data-type="callout" data-callout-type="info"><p>x</p>\n</div>y<br>===</li>\n</ul>\n'],
    ['a\n<div b\n> c\n===', '<p>a</p>\n<div b\n> c\n==='],
    // A list item's text line that could start a heading and did not: no later line of that text starts one.
    ['- a\u2028b\n  c\n  ===', '<ul>\n<li>a\u2028b<br>c<br>===</li>\n</ul>\n'],
    ['- a\u2028b\n\n  c\n  ===', '<ul>\n<li><p>a\u2028b</p>\n<h1>c</h1>\n</li>\n</ul>\n'],
    ['a\u2028b\n===', '<p>a\u2028b<br>===</p>\n'],
  ])('%j', (markdown, html) => {
    expect(md(markdown)).toBe(html);
  });
});
