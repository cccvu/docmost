/**
 * CCC #1781 — a `$$` inside an inline code span is text, not a block formula. Fork-owned; the reader is editor-ext
 * `ccc/markdown/code-spans.ts`, asked by the block-math cut (`ccc/markdown/block-starts.ts`) and the block-math
 * tokenizer (`ccc/markdown/math-block-open.ts`). A formula's closer ignores code spans: its body is LaTeX. It loads
 * only the built editor-ext. Counted, never timed.
 *
 * Pinned:
 *  - round trips of inline code holding `$$`, and reader rows, among them the one shape that reaches the tokenizer's
 *    check (a formula holding a backtick);
 *  - exhaustive sweeps: the formulas read, and the cuts made, match a naive emulation of the reader;
 *  - a warm production parser reads as a fresh one with the bounds registered first or last;
 *  - code-span lookups in any order answer as a fresh reader (the lookup gallops from its last answer);
 *  - the code-span reader's reads per character and comparisons per lookup stay constant at n and 4n, with controls
 *    that grow.
 */
import { createRequire } from 'node:module';
import { blockStartBounds, blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { codeSpanLookupCounts, noteLexedText, outsideCode } from '@docmost/editor-ext/dist/lib/ccc/markdown/code-spans';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import { htmlToJson } from '../collaboration/collaboration.util';
import { naiveInCode } from './markdown-code-spans.testkit';
import { type Json, findAll, md } from './markdown-fixtures.testkit';
import { expectRoundTrip, read } from './markdown-round-trip.testkit';

const { Marked, marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

const BLOCK_RE = /<div data-type="mathBlock" data-katex="true">([^<]*)<\/div>/g;
/** The block formulas of converted HTML, in order. */
const formulas = (html: string): string[] => Array.from(html.matchAll(BLOCK_RE), (m) => m[1]);
const BLOCK_HTML = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
const blocks = (page: Json): string[] => findAll(page, 'mathBlock').map((n) => n.attrs!.text as string);

describe('a `$$` in an inline code span is text', () => {
  it.each<[string, string, string]>([
    ['inline code holding a formula', '<p><code>$$x$$</code></p>', '`$$x$$`'],
    ['inline code holding `$$` alone', '<p>a <code>$$</code> b</p>', 'a `$$` b'],
    ['a code span written with two backticks', '<p><code>a`$$b$$</code></p>', '``a`$$b$$``'],
    [
      'a block formula after inline code holding `$$`',
      `<p>see <code>$$x$$</code></p>${BLOCK_HTML('y')}<p><code>$$</code> z</p>`,
      'see `$$x$$`\n\n$$\ny\n$$\n\n`$$` z',
    ],
    ['a formula holding a backtick stays one', BLOCK_HTML('a`b'), '$$\na\\`b\n$$'],
  ])('round trip: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
    expect(blocks(read(markdown))).toEqual(blocks(htmlToJson(html) as Json));
  });

  it.each<[string, string, string]>([
    ['the issue\'s shape', '`$$x$$`', '<p><code>$$x$$</code></p>\n'],
    ['mid-paragraph', 'see `$$x$$` here', '<p>see <code>$$x$$</code> here</p>\n'],
    ['a `$$` in code before a real formula', 'a `$$` b $$x$$', `<p>a <code>$$</code> b </p>\n${BLOCK_HTML('x')}`],
    ['a formula on the line after a code span', 'a `$$` b\n$$x$$', `<p>a <code>$$</code> b</p>\n${BLOCK_HTML('x')}`],
    ['a run closed only on a later line opens nothing here', 'a `b\n$$x$$ c`', `<p>a \`b</p>\n${BLOCK_HTML('x')}<p>c\`</p>\n`],
    ['a run with no closer of its length opens nothing', 'a ``$$x$$` b', `<p>a \`\`</p>\n${BLOCK_HTML('x')}<p>\` b</p>\n`],
    // the closer ignores code spans: the first `$$` after the opener closes, though the line reader puts it in one
    ['a formula whose closer a code span would hold', '$$a`$$ b`', `${BLOCK_HTML('a`')}<p>b\`</p>\n`],
    // The only pass that starts at a `$$` in a code span: after a formula holding a backtick, which the line reader
    // opens a span at. The tokenizer refuses there as the cut does (math-block-open.ts), so the `$$x$$` is inline.
    [
      'a `$$` the line reader puts in a span opened inside a formula: the tokenizer refuses',
      '$$a`$$$$x$$`',
      `${BLOCK_HTML('a`')}<p><span data-type="mathInline" data-katex="true">x</span>\`</p>\n`,
    ],
  ])('reads %s', (_name, markdown, html) => {
    expect(md(markdown)).toBe(html);
  });
});

/** Every string over `alphabet` of length at most `max`. */
function* strings(alphabet: string[], max: number): Generator<string> {
  let level = [''];
  yield '';
  for (let n = 1; n <= max; n++) {
    level = level.flatMap((s) => alphabet.map((c) => s + c));
    yield* level;
  }
}

/** Collects the rows where `got` and `want` differ (the first few), so a sweep asserts once. */
class Diffs {
  readonly rows: unknown[] = [];
  check(row: unknown, got: unknown, want: unknown): void {
    if (this.rows.length < 5 && JSON.stringify(got) !== JSON.stringify(want)) this.rows.push({ row, got, want });
  }
}

const ALPHABET = ['`', '$', 'x', ' ', '\n'];
/** A line that is a fence or indented code: not modelled below, so skipped. */
const UNMODELLED = /^(?: {0,3}```| {4})/m;

/**
 * The block formulas marked reads in `input` (leading whitespace trimmed, as `markdownToHtml` does) and how many of
 * them a `start()` cut opened, by hand, for text over `ALPHABET` with no fence or indented line. In a code span means
 * as `naiveInCode` reads the whole string: CommonMark's rule, with a span closed only on its own line (as the reader
 * does).
 *  - At a block's start, blank lines are skipped, and a formula opens at a `$$` not followed by a third `$`, not in a
 *    code span, with a closing `$$` at least three characters on: the first, code spans ignored.
 *  - Otherwise the block is a paragraph, up to a line break before a blank line; a formula cuts it at the first `$$`
 *    after its first character that opens so and does not follow a `$`. With none, the next block starts at its end.
 * With `blind`, code spans are not consulted: the reading before #1781.
 */
function naiveFormulas(input: string, blind = false): { formulas: string[]; cuts: number } {
  const s = input.trimStart();
  const code = naiveInCode(s);
  const closer = (at: number) => s.indexOf('$$', at + 3);
  const opens = (at: number) =>
    s.startsWith('$$', at) && s[at + 2] !== '$' && (blind || !code[at]) && closer(at) !== -1;
  const out: string[] = [];
  let cuts = 0;
  let p = 0;
  while (p < s.length) {
    const blank = /^(?:[ \t]*(?:\n|$))+/.exec(s.slice(p));
    if (blank !== null && blank[0].length > 0) {
      p += blank[0].length;
      continue;
    }
    let at = p;
    if (!opens(p)) {
      let end = p;
      while (end < s.length && !(s[end] === '\n' && /^[ \t]*\n/.test(s.slice(end + 1)))) end++;
      at = -1;
      for (let c = p + 1; c < end && at === -1; c++) if (s[c - 1] !== '$' && opens(c)) at = c;
      if (at === -1) {
        p = end;
        continue;
      }
      cuts++;
    }
    const close = closer(at);
    out.push(s.slice(at + 2, close).trim());
    p = close + 2;
  }
  return { formulas: out, cuts };
}

/** What each sweep reaches (anti-vacuity), a little under what it reached when written. */
const SWEEP_FORMULAS_MIN = 4_000;
const SWEEP_CUTS_MIN = 1_300;
const SWEEP_SHIFTED_MIN = 200;
const AFTER_SHIFTED_MIN = 130;

describe('exhaustive sweep against a naive emulation', () => {
  /** Converts `s`, checking its formulas and cuts; returns whether the pre-#1781 reading differs. */
  const sweep = (diffs: Diffs, s: string, tally: { formulas: number; cuts: number; shifted: number }) => {
    const before = blockStartCounts().mathCuts;
    const got = formulas(md(s));
    const cuts = blockStartCounts().mathCuts - before;
    const want = naiveFormulas(s);
    diffs.check(s, { formulas: got, cuts }, want);
    tally.formulas += got.length;
    tally.cuts += cuts;
    if (JSON.stringify(naiveFormulas(s, true).formulas) !== JSON.stringify(want.formulas)) tally.shifted++;
  };

  it('every string of up to 8 characters: formulas read and cuts made', () => {
    const diffs = new Diffs();
    const tally = { formulas: 0, cuts: 0, shifted: 0 };
    for (const s of strings(ALPHABET, 8)) if (!UNMODELLED.test(s)) sweep(diffs, s, tally);
    expect(diffs.rows).toEqual([]);
    expect(tally.formulas).toBeGreaterThan(SWEEP_FORMULAS_MIN);
    expect(tally.cuts).toBeGreaterThan(SWEEP_CUTS_MIN);
    // a `$$` in a code span the old reading took as a formula (anti-vacuity: the sweep reaches the fixed shape)
    expect(tally.shifted).toBeGreaterThan(SWEEP_SHIFTED_MIN);
  });

  // After a formula holding a backtick, a pass can start at a `$$` in a code span: the tokenizer's own check.
  it('every tail of up to 7 characters after a formula holding a backtick', () => {
    const diffs = new Diffs();
    const tally = { formulas: 0, cuts: 0, shifted: 0 };
    for (const tail of strings(ALPHABET, 7)) {
      const s = `$$\`$$${tail}`;
      if (!UNMODELLED.test(s)) sweep(diffs, s, tally);
    }
    expect(diffs.rows).toEqual([]);
    expect(tally.shifted).toBeGreaterThan(AFTER_SHIFTED_MIN);
  });
});

const WITH_FORMULA_MIN = 150;

describe('a warm parser reads as a fresh one', () => {
  function* inputs(seed: number, count: number) {
    const PIECES = ['`', '``', '$$', '$', 'x', ' ', '\n', '\n\n', '> ', '- ', '```\n', ':::info ', ':::', '\\'];
    let s = seed;
    const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
    for (let n = 0; n < count; n++) {
      let text = '';
      const len = 1 + Math.floor(next() * 14);
      for (let k = 0; k < len; k++) text += PIECES[Math.floor(next() * PIECES.length)];
      yield text;
    }
  }

  const ALL = [calloutExtension, mathBlockExtension, mathInlineExtension, highlightExtension];
  const parser = (order: 'first' | 'last') => {
    const m = new Marked();
    if (order === 'first') m.use(blockStartBounds);
    m.use({ extensions: ALL });
    if (order === 'last') m.use(blockStartBounds);
    m.setOptions({ breaks: true });
    return (s: string): string => String(m.parse(s));
  };

  it('the production parser, warm, reads as a fresh parser with the bounds registered first or last', () => {
    const diffs = new Diffs();
    let withFormula = 0;
    for (const raw of inputs(23, 3000)) {
      const input = raw.trimStart(); // as markdownToHtml reads it
      const html = md(input);
      diffs.check(['last', input], parser('last')(input), html);
      diffs.check(['first', input], parser('first')(input), html);
      if (formulas(html).length > 0) withFormula++;
    }
    expect(diffs.rows).toEqual([]);
    expect(withFormula).toBeGreaterThan(WITH_FORMULA_MIN);
  });

  it('the tokenizer\'s shape reads the same in either order', () => {
    for (const input of ['$$a`$$$$x$$`', 'p $$a`$$$$x$$`', '- $$a`$$$$x$$`']) {
      expect(parser('first')(input)).toBe(md(input));
      expect(parser('last')(input)).toBe(md(input));
    }
  });
});

// `seekRegion` gallops from its last answer, forward or back; every answer must still be a fresh reader's.
describe('a lookup from any last answer answers as a fresh reader', () => {
  it('in order, in reverse and in seeded jumps, over lines of many code spans', () => {
    const PIECES = ['`a`', '``a``', '`', 'a', ' ', '$$', '\n'];
    let seed = 1781;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
    const diffs = new Diffs();
    let spans = 0;
    for (let n = 0; n < 60; n++) {
      let whole = '';
      while (whole.length < 1000) whole += PIECES[Math.floor(next() * (n % 2 === 0 ? 6 : 7))];
      const code = naiveInCode(whole);
      const want = (i: number) => {
        while (i < whole.length && code[i]) i++;
        return i;
      };
      const all = Array.from({ length: whole.length + 1 }, (_, i) => i);
      const jumps = all.map(() => Math.floor(next() * (whole.length + 1)));
      for (const order of [all, [...all].reverse(), jumps]) {
        const key = {};
        noteLexedText(key, whole);
        for (const i of order) diffs.check([whole, i], outsideCode(key, whole, i), want(i));
      }
      for (let i = 1; i < whole.length; i++) if (code[i] && !code[i - 1]) spans++;
    }
    expect(diffs.rows).toEqual([]);
    expect(spans).toBeGreaterThan(3_500); // dozens of spans per string (anti-vacuity)
  });
});

describe('the code-span reader stays linear, counted', () => {
  const N = 5_000;
  /** Per input character: the characters the reader read; per lookup: the span starts compared. */
  const counted = (convert: (s: string) => unknown, input: string) => {
    const read0 = blockStartCounts().codeSpanRead;
    const { lookups: l0, probes: p0 } = codeSpanLookupCounts();
    convert(input);
    const { lookups, probes } = codeSpanLookupCounts();
    return {
      perChar: (blockStartCounts().codeSpanRead - read0) / input.length,
      lookups: lookups - l0,
      perLookup: (probes - p0) / Math.max(1, lookups - l0),
    };
  };

  /** Shapes with a lookup for every `$$`, about one per 2 to 4 characters. */
  const LOOKUP_SHAPES: [string, (n: number) => string][] = [
    ['a formula in code, many times on one line', (n) => '`$$x$$` '.repeat(n)],
    ['a formula in code on every line of one paragraph', (n) => 'a `$$x$$` b\n'.repeat(n)],
    ['a formula in code after each formula holding a backtick', (n) => '$$a`$$$$x$$`\n\n'.repeat(n)],
    ['formulas in code between real ones', (n) => '`$$` $$x$$ '.repeat(n)],
  ];
  const SHAPES: [string, (n: number) => string][] = [
    ['code spans, then a formula', (n) => '`a` '.repeat(n) + '$$x$$'],
    ...LOOKUP_SHAPES,
  ];

  it.each(SHAPES)('%s: a constant per character at n and 4n', (_name, shape) => {
    const small = counted(md, shape(N));
    const large = counted(md, shape(4 * N));
    expect(small.perChar).toBeGreaterThan(0); // the reader ran (anti-vacuity)
    // each character: read on its line, scanned for backtick runs, and read again finding its line's end
    expect(small.perChar).toBeLessThanOrEqual(4);
    expect(large.perChar).toBeLessThanOrEqual(4);
    expect(large.perChar).toBeLessThanOrEqual(small.perChar * 1.25 + 0.05);
  });

  // A lookup next to the last one compares a few span starts, however many spans come before it (`seekRegion`).
  it.each(LOOKUP_SHAPES)('%s: a constant per lookup at n and 4n', (_name, shape) => {
    const small = counted(md, shape(N));
    const large = counted(md, shape(4 * N));
    expect(small.lookups).toBeGreaterThanOrEqual(N); // every `$$` was looked up (anti-vacuity)
    expect(large.lookups).toBeGreaterThanOrEqual(4 * N);
    expect(small.perLookup).toBeLessThanOrEqual(4);
    expect(large.perLookup).toBeLessThanOrEqual(4);
    expect(large.perLookup).toBeLessThanOrEqual(small.perLookup * 1.25 + 0.05);
  });

  // After each formula on one line marked lexes the rest of the line as a blockquote, a string (and index) of its own:
  // a lookup near each string's start reads only that far, not to the line's end.
  const nested = (n: number) => 'a $$x$$>'.repeat(n / 40) + 'y'.repeat(n);
  it('a blockquote nested after each formula on one line: a constant per character at n and 4n', () => {
    const small = counted(md, nested(2_000));
    const large = counted(md, nested(8_000));
    expect(small.lookups).toBeGreaterThanOrEqual(2_000 / 40); // a lookup at each level (anti-vacuity)
    expect(large.lookups).toBeGreaterThanOrEqual(8_000 / 40);
    expect(small.perChar).toBeLessThanOrEqual(4);
    expect(large.perChar).toBeLessThanOrEqual(4);
    expect(large.perChar).toBeLessThanOrEqual(small.perChar * 1.25 + 0.05);
  });

  // The same levels, each a fresh index read to its line's end: the reads grow with the depth.
  it('control: reading each nested string to its line end reads more per character as n grows', () => {
    const toLineEnd = (s: string): void => {
      for (let k = s.indexOf('>'); k !== -1; k = s.indexOf('>', k + 1)) outsideCode({}, s.slice(k + 1), s.length - k - 2);
    };
    const small = counted(toLineEnd, nested(2_000));
    const large = counted(toLineEnd, nested(8_000));
    expect(large.perChar).toBeGreaterThan(3 * small.perChar);
  });

  // marked.lexer() skips the provideLexer hook, so a blockquote's text has no per-string key: the pass is the key.
  it('with no per-string key, the pass keeps its reads and its place', () => {
    const shape = (n: number) => `> ${'a `$$x$$` b\n'.repeat(n)}`;
    const lex = (s: string) => marked.lexer(s);
    const small = counted(lex, shape(N));
    const large = counted(lex, shape(4 * N));
    expect(small.perChar).toBeGreaterThan(0);
    expect(large.perChar).toBeLessThanOrEqual(small.perChar * 1.25 + 0.05);
    expect(large.lookups).toBeGreaterThanOrEqual(4 * N);
    expect(large.perLookup).toBeLessThanOrEqual(4);
  });

  // The same reads for a reader with no memo, asked at every `$$` as a scan would: they grow with n.
  it('control: a reader with no memo reads more per character as n grows', () => {
    const unmemoized = (s: string): void => {
      for (let k = s.indexOf('$$'); k !== -1; k = s.indexOf('$$', k + 1)) outsideCode(undefined, s, k);
    };
    const shape = (n: number) => 'a `$$x$$` b\n'.repeat(n);
    const small = counted(unmemoized, shape(N / 10));
    const large = counted(unmemoized, shape((4 * N) / 10));
    expect(large.perChar).toBeGreaterThan(3 * small.perChar);
  });

  // The same lookups answered by a search that walks the spans from the first: its comparisons grow with n.
  it('control: a lookup that walks the spans from the first compares more per lookup as n grows', () => {
    const walked = (s: string): number => {
      const code = naiveInCode(s);
      const starts: number[] = [];
      for (let i = 0; i < s.length; i++) if (code[i] && (i === 0 || !code[i - 1])) starts.push(i);
      let compared = 0;
      let lookups = 0;
      for (let k = s.indexOf('$$'); k !== -1; k = s.indexOf('$$', k + 1)) {
        lookups++;
        for (let j = 0; j < starts.length && starts[j] <= k; j++) compared++;
      }
      return compared / lookups;
    };
    const shape = LOOKUP_SHAPES[0][1];
    expect(walked(shape(4 * (N / 10)))).toBeGreaterThan(3 * walked(shape(N / 10)));
  });
});
