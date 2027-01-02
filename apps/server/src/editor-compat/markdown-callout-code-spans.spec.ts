/**
 * CCC — a callout opener or closer inside an inline code span is text. Fork-owned; the reader is editor-ext
 * `ccc/markdown/code-spans.ts`, used by `ccc/markdown/callout-close.ts` (`calloutClose`), `ccc/markdown/block-starts.ts`
 * (the candidate scan) and the callout tokenizer (`markdown/utils/callout.marked.ts`). It loads only the built editor-ext. Counted, never timed.
 *
 * Pinned:
 *  - the export rows, and the shapes of a code span: exact-length closer, same line, escapes;
 *  - an exhaustive sweep: the reader matches a naive per-line reader at every position, the callout closer matches a
 *    naive emulation of its rule with a `:::` in a code span or code block read as text, and with no backtick or
 *    backslash the tokenizer's tokens are byte-identical to upstream's rule's but for the two shapes the fork closes
 *    otherwise (#1750) and a `:::` in indented code (#1781, markdown-callout-fences.spec.ts);
 *  - a memo kept per lexed string answers as a fresh reader does, and a fresh parser reads as the production one;
 *  - the characters the reader reads stay a constant per input character at n and 4n, with a control that grows;
 *  - the hand-written remainder this reader does not follow marked on (a known limitation).
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartBounds, blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { noteLexedText, outsideCode } from '@docmost/editor-ext/dist/lib/ccc/markdown/code-spans';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import { naiveInCode } from './markdown-code-spans.testkit';

const { Marked, marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

const md = (markdown: string): string => markdownToHtml(markdown) as string;
const callouts = (html: string): number => html.match(/data-type="callout"/g)?.length ?? 0;
const CALLOUT = (x: string) => `<div data-type="callout" data-callout-type="info">${x}</div>`;
const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;

/** Upstream's callout tokenizer rule. */
const OLD_RULE = /^:::([a-zA-Z0-9]+)\s+([\s\S]+?):::/;
const OPENER = /^:::([a-zA-Z0-9]+)\s/;

/** Where the body of the callout opening `s` starts: past the whitespace after its type. */
const bodyStart = (s: string): number => {
  let i = 3 + OPENER.exec(s)![1].length;
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
};

/**
 * Which characters of a callout body in `s` are code blocks (#1781), for text with no container, tab-indented fence or
 * tilde: the body is read as a document from `start` (the first non-space character after the type), the rest of the
 * opener's line as paragraph text; a backtick fence runs to a closer at least as long, and a line indented four
 * columns where no paragraph is open is indented code.
 */
function naiveBlockCode(s: string, start: number): boolean[] {
  const code: boolean[] = new Array(s.length).fill(false);
  let fence = 0;
  let para = !s.slice(0, start).includes('\n');
  let lineStart = start;
  for (const line of s.slice(start).split('\n')) {
    let cols = 0;
    let i = 0;
    for (; line[i] === ' ' || line[i] === '\t'; i++) cols = line[i] === ' ' ? cols + 1 : cols + 4 - (cols % 4);
    const rest = line.slice(i);
    const run = /^`*/.exec(rest)![0].length;
    let hidden = false;
    if (lineStart === start && para) {
      // the rest of the opener's line
    } else if (fence > 0) {
      hidden = true;
      if (cols <= 3 && run >= fence && /^`*[ \t]*$/.test(rest)) fence = 0;
    } else if (rest === '') {
      para = false;
    } else if (cols >= 4 && !para) {
      hidden = true;
    } else if (cols <= 3 && run >= 3 && !rest.slice(run).includes('`')) {
      hidden = true;
      fence = run;
      para = false;
    } else {
      para = true;
    }
    if (hidden) for (let k = 0; k < line.length; k++) code[lineStart + k] = true;
    lineStart += line.length + 1;
  }
  return code;
}

/** Whether the `:::` at `p` in `s` is shaped like an opener: whitespace before it, then a type and a whitespace. */
const openerShaped = (s: string, p: number): boolean => /\s/.test(s[p - 1]) && OPENER.test(s.slice(p));

/**
 * The fork's closer rule run by hand with a `:::` in a code span (or, with `blocks`, a code block) read as text: the
 * index of the closing `:::` for `s` (a whole string, opener at 0), or -1. The first `:::` outside code two or more
 * characters past the type closes, unless it is shaped like an opener.
 */
function naiveClose(s: string, blocks = true): number {
  const m = OPENER.exec(s);
  if (m === null) return -1;
  const code = naiveInCode(s);
  const block = blocks ? naiveBlockCode(s, bodyStart(s)) : code.map(() => false);
  for (let p = 3 + m[1].length + 2; p + 3 <= s.length; p++) {
    if (s.startsWith(':::', p) && !code[p] && !block[p]) return openerShaped(s, p) ? -1 : p;
  }
  return -1;
}

/**
 * Where the fork's closer differs from upstream's rule for `s` (no code span): the first `:::` two or more characters
 * past the type is shaped like an opener (upstream closes there or later), or ends a whitespace run of two or more
 * after the type (upstream closes at a later `:::` when there is one: its `\s+` takes the run whole first).
 */
function divergence(s: string): 'opener' | 'run' | undefined {
  const typeEnd = 3 + OPENER.exec(s)![1].length;
  const first = s.indexOf(':::', typeEnd + 2);
  if (first === -1) return undefined;
  if (openerShaped(s, first)) return 'opener';
  return /^\s{2,}$/.test(s.slice(typeEnd, first)) && s.indexOf(':::', first + 1) !== -1 ? 'run' : undefined;
}

/** The tokenizer's token for `s` as a fresh reader reads it (no lexer, so no memo). */
const tokenize = (s: string) => (calloutExtension.tokenizer as (this: unknown, src: string) => unknown).call({ lexer: {} }, s);
/** The token `close` gives, as the tokenizer builds it. */
const tokenAt = (s: string, close: number) => {
  if (close === -1) return undefined;
  const type = OPENER.exec(s)![1];
  return {
    type: 'callout',
    calloutType: ['info', 'success', 'warning', 'danger'].includes(type) ? type : 'info',
    raw: s.slice(0, close + 3),
    text: s.slice(3 + type.length + 1, close).trim(),
  };
};

/** Collects the rows where `got` and `want` differ (the first few), so a sweep asserts once. */
class Diffs {
  readonly rows: unknown[] = [];
  check(row: unknown, got: unknown, want: unknown): void {
    if (this.rows.length < 5 && JSON.stringify(got) !== JSON.stringify(want)) this.rows.push({ row, got, want });
  }
}

/** Every string over `alphabet` of length at most `max`. */
function* strings(alphabet: string[], max: number): Generator<string> {
  let level = [''];
  yield '';
  for (let n = 1; n <= max; n++) {
    level = level.flatMap((s) => alphabet.map((c) => s + c));
    yield* level;
  }
}

describe('a callout opener or closer in a code span is text', () => {
  it.each<[string, string, string]>([
    [
      'the export of paragraphs `:::info x`, y, `:::`',
      '`:::info x`\n\ny\n\n`:::`',
      '<p><code>:::info x</code></p>\n<p>y</p>\n<p><code>:::</code></p>\n',
    ],
    ['an opener in code mid-paragraph, a real `:::` later', 'a `:::info x` b\n\nc :::', '<p>a <code>:::info x</code> b</p>\n<p>c :::</p>\n'],
    ['a closer in code: the callout closes at the real one', ':::info\n`:::`\nreal:::', CALLOUT('<p><code>:::</code><br>real</p>\n')],
    ['a callout holding inline code with `:::`', ':::info\na `b ::: c` d\n:::', CALLOUT('<p>a <code>b ::: c</code> d</p>\n')],
    ['on one line after a paragraph', 'p :::info a `:::` b::: q', `<p>p </p>\n${CALLOUT('<p>a <code>:::</code> b</p>\n')}<p>q</p>\n`],
    ['a closer of the same length past a shorter run', '`` a ` :::info b `` :::', '<p><code>a ` :::info b</code> :::</p>\n'],
    ['an escaped backslash before the backtick still opens code', 'a \\\\`:::info x` :::', '<p>a \\<code>:::info x</code> :::</p>\n'],
    ['after a block formula on the line', 'a $$x$$ `:::info b` :::', `<p>a </p>\n${BLOCK('x')}<p><code>:::info b</code> :::</p>\n`],
  ])('%s', (_name, markdown, html) => {
    expect(md(markdown)).toBe(html);
  });

  it.each<[string, string]>([
    ['an escaped backtick opens nothing', 'a \\`:::info x` b :::'],
    ['a run with no closer of its length on the line opens nothing', 'a ``:::info x` :::'],
    ['a run closed only on a later line opens nothing here', 'a `:::info x :::\nb`'],
  ])('%s: the opener still cuts', (_name, markdown) => {
    expect(callouts(md(markdown))).toBe(1);
  });
});

/** What each sweep reaches (anti-vacuity), a little under what it reached when written. */
const INCODE_MIN = 40_000;
const CLOSED_MIN = 9_000;
const SHIFTED_MIN = 300;
const IN_FENCE_MIN = 12;
const INDENTED_MIN = 100;
const MATCHED_MIN = 40_000;
const DIVERGED_MIN = 3_000;
const CUT_MIN = 500;
const WITH_CALLOUT_MIN = 250;

describe('exhaustive sweep', () => {
  const ALPHABET = [':', ' ', '\n', 'a', '`', '\\'];

  it('the reader matches a naive per-line reader at every position', () => {
    const diffs = new Diffs();
    let inCode = 0;
    for (const s of strings(['`', '\\', '\n', 'a', ':'], 7)) {
      const code = naiveInCode(s);
      for (let i = 0; i <= s.length; i++) {
        let want = i;
        while (want < s.length && code[want]) want++;
        diffs.check([s, i], outsideCode(undefined, s, i), want);
        if (code[i]) inCode++;
      }
    }
    expect(diffs.rows).toEqual([]);
    expect(inCode).toBeGreaterThan(INCODE_MIN); // the sweep reaches code spans (anti-vacuity)
  });

  it('the callout closer matches its rule run by hand, a `:::` in code read as text', () => {
    const diffs = new Diffs();
    let closed = 0;
    let shifted = 0;
    let inFence = 0;
    for (const tail of strings(ALPHABET, 7)) {
      for (const opener of [':::info ', ':::x1\n']) {
        const s = opener + tail;
        const want = naiveClose(s);
        diffs.check(s, tokenize(s), tokenAt(s, want));
        if (want !== -1) closed++;
        // a closer upstream's rule took inside a code span (anti-vacuity: the sweep reaches the in-code shape)
        const old = OLD_RULE.exec(s);
        if (old !== null && naiveInCode(s)[old[0].length - 3]) shifted++;
        // and one in a fenced code block (#1781)
        if (naiveClose(s, false) !== want) inFence++;
      }
    }
    expect(diffs.rows).toEqual([]);
    expect(closed).toBeGreaterThan(CLOSED_MIN);
    expect(shifted).toBeGreaterThan(SHIFTED_MIN);
    expect(inFence).toBeGreaterThan(IN_FENCE_MIN);
  });

  // Upstream's rule takes a `:::` in indented code too; the closer reads on past it (#1781).
  it('with no backtick or backslash, the tokens are byte-identical to the upstream rule but for two shapes and indented code', () => {
    const diffs = new Diffs();
    let matched = 0;
    let indented = 0;
    const diverged = { opener: 0, run: 0 };
    for (const tail of strings([':', ' ', '\n', 'a', '\t'], 8)) {
      for (const opener of [':::info ', ':::x1\n', ':::a  ']) {
        const s = opener + tail;
        const token = tokenize(s);
        diffs.check(s, token, tokenAt(s, naiveClose(s)));
        const shape = divergence(s);
        if (shape !== undefined) {
          diverged[shape]++;
          continue;
        }
        const old = OLD_RULE.exec(s);
        const upstream = old === null ? -1 : old[0].length - 3;
        diffs.check(['naive', s], naiveClose(s, false), upstream);
        if (naiveClose(s) !== upstream) {
          diffs.check(['in indented code', s], naiveBlockCode(s, bodyStart(s))[upstream], true);
          indented++;
          continue;
        }
        const want = old === null ? undefined : { type: 'callout', calloutType: tokenAt(s, 0).calloutType, raw: old[0], text: old[2].trim() };
        diffs.check(['upstream', s], token, want);
        if (old !== null) matched++;
      }
    }
    expect(diffs.rows).toEqual([]);
    expect(matched).toBeGreaterThan(MATCHED_MIN);
    expect(indented).toBeGreaterThan(INDENTED_MIN);
    expect(diverged.opener).toBeGreaterThan(DIVERGED_MIN);
    expect(diverged.run).toBeGreaterThan(DIVERGED_MIN);
  });

  // Every suffix of an opener after a paragraph: a cut, and so a callout, exactly where the tokenizer then matches.
  it('a cut is made exactly where the tokenizer then matches', () => {
    const diffs = new Diffs();
    let cut = 0;
    for (const tail of strings(ALPHABET, 6)) {
      const src = `:::info ${tail}`;
      const before = blockStartCounts().calloutCuts;
      const html = md(`a ${src}`);
      const cuts = blockStartCounts().calloutCuts - before;
      const closes = naiveClose(src) !== -1 ? 1 : 0;
      diffs.check(src, [cuts, callouts(html)], [closes, closes]);
      cut += cuts;
    }
    expect(diffs.rows).toEqual([]);
    expect(cut).toBeGreaterThan(CUT_MIN);
  });
});

describe('memos answer as a fresh reader does', () => {
  function* inputs(seed: number, count: number) {
    const PIECES = ['`', '``', '\\', ':::info ', ':::', ' ', 'a', '\n', '\n\n', '> ', '- ', '$$', '|', '[l](u`v)'];
    let s = seed;
    const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
    for (let n = 0; n < count; n++) {
      let text = '';
      const len = 1 + Math.floor(next() * 14);
      for (let k = 0; k < len; k++) text += PIECES[Math.floor(next() * PIECES.length)];
      yield text;
    }
  }

  // block-starts.ts notes the whole string first (`noteLexedText`), from its pass record or the `blockTokens` call.
  it('a key queried on suffixes, in any order, answers as a fresh reader of the whole string', () => {
    const diffs = new Diffs();
    for (const whole of inputs(7, 2000)) {
      const key = {};
      noteLexedText(key, whole);
      const want = naiveInCode(whole);
      // the shortest suffix first and its last position first, so the memo is asked behind and ahead of what it read
      for (let from = whole.length; from >= 0; from -= 3) {
        const src = whole.slice(from);
        for (let i = src.length; i >= 0; i -= 2) {
          let next = from + i;
          while (next < whole.length && want[next]) next++;
          diffs.check([whole, from, i], outsideCode(key, src, i), next - from);
        }
      }
    }
    expect(diffs.rows).toEqual([]);
  });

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
    let withCallout = 0;
    for (const raw of inputs(11, 3000)) {
      const input = raw.trimStart(); // as markdownToHtml reads it
      const html = md(input);
      diffs.check(['last', input], parser('last')(input), html);
      diffs.check(['first', input], parser('first')(input), html);
      if (callouts(html) > 0) withCallout++;
    }
    expect(diffs.rows).toEqual([]);
    expect(withCallout).toBeGreaterThan(WITH_CALLOUT_MIN);
  });

  // The reader reads the line from its start in the lexed string, whichever extension consumed the pass before it.
  it('a block formula holding a backtick before an opener reads the same in either order', () => {
    const input = '$$a`b$$ :::info c` :::';
    expect(parser('first')(input)).toBe(md(input));
    expect(parser('last')(input)).toBe(md(input));
  });
});

describe('the code-span reader stays linear, counted', () => {
  const N = 5_000;
  /** The characters the reader read per input character converting `input`. */
  const perChar = (convert: (s: string) => unknown, input: string): number => {
    const before = blockStartCounts().codeSpanRead;
    convert(input);
    return (blockStartCounts().codeSpanRead - before) / input.length;
  };
  /** Backtick runs of shrinking distinct lengths, none closed (#756's shape), about `n` characters in all. */
  const shrinkingRuns = (n: number): string => {
    let m = Math.floor(Math.sqrt(2 * n));
    let s = '';
    for (; m > 0; m--) s += '`'.repeat(m) + 'x';
    return s;
  };

  it.each<[string, (n: number) => string]>([
    ['an opener in code on every line of one paragraph', (n) => 'a `:::info x` b\n'.repeat(n)],
    ['a closer in code in every callout', (n) => ':::info a `:::` b :::\n'.repeat(n)],
    ['spans before one callout', (n) => '`a` '.repeat(n) + ':::info b :::'],
    ['unclosed runs of distinct lengths after an opener', (n) => `:::info ${shrinkingRuns(4 * n)} :::`],
    ['unclosed runs of distinct lengths before in-code openers', (n) => `${shrinkingRuns(4 * n)}\n${'`:::info x` '.repeat(n)}`],
  ])('%s: a constant per character at n and 4n', (_name, shape) => {
    const small = perChar(md, shape(N));
    const large = perChar(md, shape(4 * N));
    expect(small).toBeGreaterThan(0); // the reader ran (anti-vacuity)
    // each character: read on its line, scanned for backtick runs, and read again finding its line's end
    expect(small).toBeLessThanOrEqual(4);
    expect(large).toBeLessThanOrEqual(4);
    expect(large).toBeLessThanOrEqual(small * 1.25 + 0.05);
  });

  // marked.lexer() skips the provideLexer hook, so a blockquote's text has no per-string key: the pass is the key.
  it('with no per-string key, the pass keeps its reads', () => {
    const shape = (n: number) => `> ${'a `:::info x` b\n'.repeat(n)}`;
    const lex = (s: string) => marked.lexer(s);
    const small = perChar(lex, shape(N));
    const large = perChar(lex, shape(4 * N));
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(small * 1.25 + 0.05);
  });

  // The same count for a reader with no memo, asked at every opener as a scan would: it grows with n.
  it('control: a reader with no memo reads more per character as n grows', () => {
    const unmemoized = (s: string): void => {
      for (let k = s.indexOf(':::'); k !== -1; k = s.indexOf(':::', k + 1)) outsideCode(undefined, s, k);
    };
    const shape = (n: number) => 'a `:::info x` b\n'.repeat(n);
    const small = perChar(unmemoized, shape(N / 10));
    const large = perChar(unmemoized, shape((4 * N) / 10));
    expect(large).toBeGreaterThan(3 * small);
  });
});

// known limitation: marked reads these backticks otherwise; the reader follows a code span only on its own line,
// and reads a backtick wherever it stands. Pinned as they read today so a change to either is seen.
describe('known remainder: where the reader does not follow marked (a known limitation)', () => {
  it('a code span over a line break: its `:::info` still cuts (marked reads one code span)', () => {
    const html = md('a `b\n:::info c` :::');
    expect(callouts(html)).toBe(1);
    const stock = new Marked().lexer('a `b\n:::info c` d');
    expect(stock[0].tokens.map((t: { type: string }) => t.type)).toEqual(['text', 'codespan', 'text']);
  });

  it('a backtick in a link destination opens a code span to the next one on the line: the callout stays text', () => {
    const html = md('[a](x`y) :::info b `c` :::');
    expect(callouts(html)).toBe(0);
    expect(html).toBe('<p><a href="x%60y">a</a> :::info b <code>c</code> :::</p>\n');
  });

  // Read the same by a parser with no per-string key (`marked.lexer()` in a blockquote), which keys the pass.
  it('a `$$x$$` in a code span is no block formula (#1781), so the span keeps it and the callout after it cuts', () => {
    const input = '``$$x$$ y`` :::info a `` b :::';
    expect(md(input)).toBe(`<p><code>$$x$$ y</code> </p>\n${CALLOUT('<p>a `` b</p>\n')}`);
    expect(marked.lexer(`> ${input}`)[0].tokens.map((t: { type: string }) => t.type)).toEqual(['paragraph', 'callout']);
  });
});
