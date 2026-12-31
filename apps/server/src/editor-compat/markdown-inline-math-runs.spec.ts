/**
 * Inline math reads a `$` run as a delimiter only whole. Fork-owned; the reader is editor-ext
 * `ccc/markdown/math-tokens.ts`.
 *
 * A run of one opens `$…$` (no whitespace just inside a `$`) and a run of two opens `$$…$$` (whitespace allowed there,
 * as the writer puts a block formula in a table cell), each closed by a run of the same length that a digit or a `$`
 * does not follow; a formula's text holds no unescaped `$` and not only whitespace. A run of three or more, the rest
 * of a run and a lone `$$` stay text, so prose with prices or a `$$$` keeps every character and gains no formula. One
 * table runs in a paragraph, a blockquote, a list item and a table cell; a `$$` pair that marked's block pass cuts out
 * as a block formula (a paragraph, a blockquote) runs in the list item and the table cell only.
 *
 * The tokenizer is also counted: each opener reads at most to the next `$` or the line's end, so the characters read
 * grow linearly with prose full of `$` runs, where a reader whose formula text may hold `$` reads to the line's end
 * from every opener (the control). The check for a `$` just before an opener reads one character of the run's text,
 * not the previous token's `raw`, which marked grows by concatenation along a run of text (the control: reading it
 * from every opener is quadratic).
 */
import { createRequire } from 'node:module';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import {
  inlineMathBoundaryChecks,
  inlineMathRawFallbacks,
  inlineMathReadChars,
  matchInlineMath,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/math-tokens';
import { htmlToJson } from '../collaboration/collaboration.util';
import { type Json, md } from './markdown-fixtures.testkit';

const INLINE = (x: string) => `<span data-type="mathInline" data-katex="true">${x}</span>`;
const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;

/** A row's expected inline content: text, or `{ f }` for a formula with source `f`. */
type Part = string | { f: string };
const html = (parts: Part[]) => parts.map((p) => (typeof p === 'string' ? p : INLINE(p.f))).join('');

/** Each context puts `w ` before the row's Markdown, so a row's leading `$` is not at a block start. */
const CONTEXTS = {
  paragraph: { markdown: (s: string) => `w ${s}`, html: (s: string) => `<p>w ${s}</p>\n` },
  blockquote: { markdown: (s: string) => `> w ${s}`, html: (s: string) => `<blockquote>\n<p>w ${s}</p>\n</blockquote>\n` },
  'list item': { markdown: (s: string) => `- w ${s}`, html: (s: string) => `<ul>\n<li>w ${s}</li>\n</ul>\n` },
  'table cell': {
    markdown: (s: string) => `| h |\n|---|\n| w ${s} |`,
    html: (s: string) =>
      `<table>\n<thead>\n<tr>\n<th>h</th>\n</tr>\n</thead>\n<tbody><tr>\n<td>w ${s}</td>\n</tr>\n</tbody></table>\n`,
  },
};
type Context = keyof typeof CONTEXTS;
const ALL: Context[] = ['paragraph', 'blockquote', 'list item', 'table cell'];
const NO_BLOCK_CUT: Context[] = ['list item', 'table cell'];

const RUNS: [string, Part[], Context[]][] = [
  // Formulas.
  ['$x$', [{ f: 'x' }], ALL],
  ['$$x$$', [{ f: 'x' }], NO_BLOCK_CUT],
  ['a $$x$$ b', ['a ', { f: 'x' }, ' b'], NO_BLOCK_CUT],
  ['$x$ and $$y$$', [{ f: 'x' }, ' and ', { f: 'y' }], NO_BLOCK_CUT],
  ['a $$ b $$ c', ['a ', { f: 'b' }, ' c'], NO_BLOCK_CUT],
  ['$$ a + b $$', [{ f: 'a + b' }], NO_BLOCK_CUT],
  [String.raw`$a\$b$`, [{ f: 'a$b' }], ALL],
  [String.raw`$$a\$b$$`, [{ f: 'a$b' }], NO_BLOCK_CUT],
  // A lone `$$` or a run of three or more stays text.
  ['a $$ b', ['a $$ b'], ALL],
  ['The price is $$$', ['The price is $$$'], ALL],
  ['I paid $5 and $$ for this', ['I paid $5 and $$ for this'], ALL],
  ['$$$x$$$', ['$$$x$$$'], ALL],
  ['a $$$$ b $$$$', ['a $$$$ b $$$$'], ALL],
  ['$$ $$ x', ['$$ $$ x'], NO_BLOCK_CUT],
  // Prices, and delimiters that do not flank the formula.
  ['$5 and $6', ['$5 and $6'], ALL],
  ['$ x$ and $x $', ['$ x$ and $x $'], ALL],
  ['$x$5', ['$x$5'], ALL],
  ['$$x$$5', ['$$x$$5'], NO_BLOCK_CUT],
  // A closer is never part of a longer run, and an opener's run must match its closer's.
  ['$x$$', ['$x$$'], ALL],
  ['$$x$', ['$$x$'], ALL],
  ['$x$$y$', ['$x$$y$'], ALL],
  ['$$a$b$$', ['$$a$b$$'], NO_BLOCK_CUT],
  // An escaped `$` is text, and the `$` after it may open.
  [String.raw`\$x$`, ['$x$'], ALL],
  [String.raw`\$$x$ y`, ['$', { f: 'x' }, ' y'], ALL],
  [String.raw`\$$$x$$`, ['$', { f: 'x' }], NO_BLOCK_CUT],
  // The rest of a run opens nothing: the previous token ends with a `$`.
  ['$$$x$', ['$$$x$'], ALL],
  ['$$$$x$', ['$$$$x$'], ALL],
  ['$$ $x$', ['$$ ', { f: 'x' }], ALL],
  ['$$$ $x$', ['$$$ ', { f: 'x' }], ALL],
  ['$$$ $$x$$', ['$$$ ', { f: 'x' }], NO_BLOCK_CUT],
];

/** Text and formulas in document order: `text` for a text node, `{ f }` for an inline formula. */
const inlineParts = (node: Json, out: Part[] = []): Part[] => {
  if (node.type === 'text') out.push(node.text!);
  else if (node.type === 'mathInline') out.push({ f: node.attrs!.text as string });
  for (const child of node.content ?? []) inlineParts(child, out);
  return out;
};

describe('a `$` run is an inline math delimiter only whole', () => {
  const rows = RUNS.flatMap(([markdown, parts, contexts]) => contexts.map((c) => [c, markdown, parts] as const));

  it.each(rows)('in a %s: %j', (context, markdown, parts) => {
    const { markdown: wrap, html: wrapHtml } = CONTEXTS[context];
    const out = md(wrap(markdown));
    expect(out).toBe(wrapHtml(html(parts)));
    const [first, ...rest] = parts;
    const expected: Part[] = typeof first === 'string' ? [`w ${first}`, ...rest] : ['w ', first, ...rest];
    expect(inlineParts(htmlToJson(out) as Json)).toEqual(context === 'table cell' ? ['h', ...expected] : expected);
  });

  it.each([
    ['$$\nx\n$$', BLOCK('x')],
    ['a $$x$$ b', `<p>a </p>\n${BLOCK('x')}<p> b</p>\n`],
    ['> a $$x$$ b', `<blockquote>\n<p>a </p>\n${BLOCK('x')}<p> b</p>\n</blockquote>\n`],
  ])('a `$$` pair outside a list or a table is still a block formula: %j', (markdown, out) => {
    expect(md(markdown)).toBe(out);
  });
});

/** The formula picked by the `$` run at the start: one opens `$…$`, two open `$$…$$`, three or more open nothing. */
const ONE = /^\$(?![\s$])((?:\\.|[^\\$\n\r\u2028\u2029])+?)(?<!\s)\$(?![\d$])/;
const TWO = /^\$\$((?:\\.|[^\\$\n\r\u2028\u2029])+?)\$\$(?![\d$])/;
const byRegex = (src: string) => {
  const m = src[1] !== '$' ? ONE.exec(src) : src[2] !== '$' ? TWO.exec(src) : null;
  return m && /\S/.test(m[1]) ? [m[0], m[1]] : null;
};
const PIECES = ['$', '$', '$$', '\\', '\\$', ' ', 'a', '5', '\n', '\u2028', '\t', 'x'];
function* seeded(seed: number, count: number) {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = '$';
    const len = Math.floor(next() * 12);
    for (let k = 0; k < len; k++) text += PIECES[Math.floor(next() * PIECES.length)];
    yield text;
  }
}

describe('the tokenizer reads as the regex its `$` run picks', () => {
  it('20,000 seeded inputs at the start of an inline run match the same', () => {
    const diffs: string[] = [];
    let formulas = 0;
    for (const src of seeded(1716, 20_000)) {
      const want = byRegex(src);
      if (want) formulas++;
      if (JSON.stringify(matchInlineMath({}, src, [])) !== JSON.stringify(want)) diffs.push(src);
    }
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(formulas).toBeGreaterThan(500); // the sweep holds formulas of both runs, not only refusals
  });
});

const { Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

/** Converts `markdown` with the real inline-math extension and returns every `src` its tokenizer saw at a `$`. */
function openerCalls(markdown: string): string[] {
  const calls: string[] = [];
  const m = new Marked();
  m.use({
    extensions: [
      {
        ...mathInlineExtension,
        tokenizer(this: { lexer: object }, src: string, tokens: unknown[]) {
          if (src.startsWith('$')) calls.push(src);
          return mathInlineExtension.tokenizer.call(this, src, tokens as never);
        },
      },
    ],
  });
  m.parse(markdown);
  return calls;
}
/** The control: what a reader whose formula text may hold `$` reads from an opener with no closer (to the line's end). */
const REACH_WITHOUT_EXCLUSION = /^\$+(?:\\.|[^\\\n\r\u2028\u2029])*/;
const controlRead = (calls: string[]) => calls.reduce((sum, src) => sum + REACH_WITHOUT_EXCLUSION.exec(src)![0].length, 0);

/**
 * Prose with prices, a lone `$$`, `$` runs and unclosed openers, on one line (one inline run). In a paragraph two
 * `$$` make a block formula, so its prose holds only longer runs.
 */
const PROSE = 'pay $5 and $$ or $$$ for x$y, $a b $$c d ';
const PARAGRAPH_PROSE = 'pay $5 and $$$$ or $$$ for x$y, $a b $c d ';
const line = (units: number, prose = PROSE) => `w ${prose.repeat(units)}`;

describe('the tokenizer reads each character a bounded number of times', () => {
  const readFor = (markdown: string) => {
    const before = inlineMathReadChars();
    const out = md(markdown);
    expect(out).not.toContain('data-type="math');
    return inlineMathReadChars() - before;
  };

  it.each([
    ['a paragraph', (n: number) => line(n, PARAGRAPH_PROSE)],
    ['a list item', (n: number) => `- ${line(n)}`],
    ['a table cell', (n: number) => `| h |\n|---|\n| ${line(n)} |`],
  ])('in %s, at n and 4n units of prose full of `$` runs', (_where, input) => {
    for (const n of [500, 2_000]) {
      const markdown = input(n);
      const perChar = readFor(markdown) / markdown.length;
      expect(perChar).toBeGreaterThan(0);
      expect(perChar).toBeLessThanOrEqual(2);
    }
  });

  it('control: a reader whose formula text may hold `$` reads quadratically on the same input', () => {
    const small = line(500);
    const large = line(2_000);
    const smallRead = controlRead(openerCalls(small));
    const largeRead = controlRead(openerCalls(large));
    expect(largeRead / large.length).toBeGreaterThan(2 * 100); // far past the bound above
    expect(largeRead / smallRead).toBeGreaterThan(12); // ~16x for 4x the input
  });
});

/** Every `$` opener the real tokenizer saw after a token, with the length of that token's `raw`. */
function rawBeforeOpeners(markdown: string): number[] {
  const lengths: number[] = [];
  const m = new Marked();
  m.use({
    extensions: [
      {
        ...mathInlineExtension,
        tokenizer(this: { lexer: object }, src: string, tokens: Array<{ type: string; raw: string }>) {
          const before = tokens[tokens.length - 1];
          if (src.startsWith('$') && before !== undefined && before.type !== 'escape') lengths.push(before.raw.length);
          return mathInlineExtension.tokenizer.call(this, src, tokens as never);
        },
      },
    ],
  });
  m.parse(markdown);
  return lengths;
}

describe('the character before an opener is read from the run, not from the previous token', () => {
  const input = (n: number) => `- ${line(n)}`;

  it('at n and 4n, the checks grow with n while reads of a token\'s `raw` stay at most one per inline run', () => {
    const checks: number[] = [];
    for (const n of [500, 2_000]) {
      const [c, f, r] = [inlineMathBoundaryChecks(), inlineMathRawFallbacks(), inlineMathReadChars()];
      const markdown = input(n);
      md(markdown);
      checks.push(inlineMathBoundaryChecks() - c);
      expect(inlineMathRawFallbacks() - f).toBeLessThanOrEqual(1); // one list item, one inline run
      expect((inlineMathReadChars() - r) / markdown.length).toBeLessThanOrEqual(2);
    }
    // Control: the input has `$` openers after a token throughout, in proportion to its length.
    expect(checks[0]).toBeGreaterThan(1_000);
    expect(checks[1]).toBeGreaterThan(3 * checks[0]);
  });

  it('a `raw` read is charged in full: a run lexed into an array that already holds a token', () => {
    const [f, r] = [inlineMathRawFallbacks(), inlineMathReadChars()];
    const before = { type: 'text', raw: 'x'.repeat(1_000) + '$', text: '' };
    expect(matchInlineMath({}, '$y$', [before] as never)).toBeNull();
    expect(inlineMathRawFallbacks() - f).toBe(1);
    expect(inlineMathReadChars() - r).toBeGreaterThan(1_000);
  });

  it('control: reading the previous token\'s `raw` at every opener reads quadratically on the same input', () => {
    const small = input(500);
    const large = input(2_000);
    const smallRead = rawBeforeOpeners(small).reduce((a, b) => a + b, 0);
    const largeRead = rawBeforeOpeners(large).reduce((a, b) => a + b, 0);
    expect(largeRead / large.length).toBeGreaterThan(100); // far past the bound above
    expect(largeRead / smallRead).toBeGreaterThan(12); // ~16x for 4x the input
  });
});
