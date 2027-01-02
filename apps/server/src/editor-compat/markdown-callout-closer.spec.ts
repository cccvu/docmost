/**
 * CCC #1712 — a callout opener (`:::type`) cuts a paragraph only where the callout tokenizer then matches: the first
 * `:::` at least two characters after the type (one whitespace, one character of body) closes it, unless that one is
 * shaped like an opener (#1750): then nothing does. An opener with no closer cuts nothing, so marked merges nothing
 * back with a line break. Fork-owned; it loads only the built editor-ext (`ccc/markdown/block-starts.ts`,
 * `ccc/markdown/callout-close.ts`). Counted, never timed.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';

const md = (markdown: string): string => markdownToHtml(markdown) as string;
const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
const CALLOUT = (x: string) => `<div data-type="callout" data-callout-type="info"><p>${x}</p>\n</div>`;
const EMPTY_CALLOUT = '<div data-type="callout" data-callout-type="info"></div>';
const callouts = (html: string) => html.match(/data-type="callout"/g)?.length ?? 0;
/** Upstream's callout closer rule, with no code span involved: over the tails below, a closer exists where it matches. */
const TOKENIZER = /^:::([a-zA-Z0-9]+)\s+([\s\S]+?):::/;

/**
 * Converts `input` once and counts: the scan passes over each character at most twice, the callout closer search reads
 * each at most once, and the callout cuts returned.
 */
function counted(input: string): { html: string; cuts: number } {
  const before = blockStartCounts();
  const html = md(input);
  const after = blockStartCounts();
  expect((after.scanned - before.scanned) / input.length).toBeLessThanOrEqual(2);
  expect((after.calloutCloserRead - before.calloutCloserRead) / input.length).toBeLessThanOrEqual(1);
  return { html, cuts: after.calloutCuts - before.calloutCuts };
}

describe('an unclosed callout opener cuts nothing (#1712)', () => {
  it.each([
    ['a :::info b', '<p>a :::info b</p>\n'],
    ['Title :::info x\n===', '<h1>Title :::info x</h1>\n'],
    ['p\nq :::info b\nr', '<p>p<br>q :::info b<br>r</p>\n'],
    // The closer must start two characters after the type: one whitespace and one character of body.
    ['a :::info :::', '<p>a :::info :::</p>\n'],
    ['a :::info\n:::', '<p>a :::info<br>:::</p>\n'],
    // A blockquote is lexed as its own text: a `:::` after it closes nothing inside it.
    ['> a :::info b\n\nc :::', '<blockquote>\n<p>a :::info b</p>\n</blockquote>\n<p>c :::</p>\n'],
    ['- > a :::info b', '<ul>\n<li><blockquote>\n<p>a :::info b</p>\n</blockquote>\n</li>\n</ul>\n'],
    ['- a :::info b\n- c', '<ul>\n<li>a :::info b</li>\n<li>c</li>\n</ul>\n'],
  ])('%j', (markdown, html) => {
    const { html: out, cuts } = counted(markdown);
    expect(out).toBe(html);
    expect(cuts).toBe(0);
  });

  it('with no cut, a table interrupts the paragraph as in stock marked', () => {
    expect(md('p\nq :::info b | c\n|---|---|')).toBe(
      '<p>p</p>\n<table>\n<thead>\n<tr>\n<th>q :::info b</th>\n<th>c</th>\n</tr>\n</thead>\n</table>\n',
    );
  });

  it.each([
    ['an unclosed callout, then a closed formula', 'a :::info b $$x$$ c', `<p>a :::info b </p>\n${BLOCK('x')}<p>c</p>\n`],
    ['a closed formula, then an unclosed callout', 'a $$x$$ b :::info c', `<p>a </p>\n${BLOCK('x')}<p>b :::info c</p>\n`],
  ])('%s on one line: only the formula cuts', (_, markdown, html) => {
    const math = blockStartCounts().mathCuts;
    const { html: out, cuts } = counted(markdown);
    expect(out).toBe(html);
    expect(cuts).toBe(0);
    expect(blockStartCounts().mathCuts - math).toBe(1);
  });
});

describe('a closed callout opener still cuts (#1712)', () => {
  it.each([
    ['p :::info x::: q', `<p>p </p>\n${CALLOUT('x')}<p>q</p>\n`],
    ['Title :::info x::: y\n===', `<p>Title </p>\n${CALLOUT('x')}<h1>y</h1>\n`],
    // The closer at the first offset the tokenizer accepts, and after whitespace that spans lines.
    ['a :::info  :::', `<p>a </p>\n${EMPTY_CALLOUT}`],
    ['a :::info\n\n:::', `<p>a </p>\n${EMPTY_CALLOUT}`],
    ['a :::info\nb\n:::', `<p>a </p>\n${CALLOUT('b')}`],
    // A later paragraph's `:::` closes it, as the tokenizer reads.
    ['a :::info b\n\nc :::', '<p>a </p>\n<div data-type="callout" data-callout-type="info"><p>b</p>\n<p>c</p>\n</div>'],
    ['> a :::info b :::', `<blockquote>\n<p>a </p>\n${CALLOUT('b')}</blockquote>\n`],
  ])('%j', (markdown, html) => {
    const { html: out, cuts } = counted(markdown);
    expect(out).toBe(html);
    expect(cuts).toBe(1);
  });

  // Every suffix of an opener over whitespace and `:`: a cut, and so a callout, exactly where the tokenizer matches, and
  // otherwise the text untouched (no line break before the opener, no dropped space).
  it('cuts exactly where the callout tokenizer matches', () => {
    const alphabet = [' ', '\n', ':'];
    let tails = [''];
    for (let n = 0; n < 7; n++) tails = tails.flatMap((t) => (t.length < n ? [t] : [t, ...alphabet.map((c) => t + c)]));
    let matched = 0;
    for (const opener of [':::info', ':::x1']) {
      for (const tail of new Set(tails)) {
        const src = opener + tail;
        const { html, cuts } = counted(`a ${src}`);
        const matches = TOKENIZER.test(src);
        matched += matches ? 1 : 0;
        expect([src, cuts, callouts(html)]).toEqual([src, matches ? 1 : 0, matches ? 1 : 0]);
        if (!matches) expect(html.startsWith(`<p>a ${opener}`)).toBe(true);
      }
    }
    expect(matched).toBeGreaterThan(100);
  });
});

describe('callout cuts stay linear, counted (#1712)', () => {
  const N = 20_000;

  it('an unclosed opener in every blockquote: no cut, no line break', () => {
    const { html, cuts } = counted('> a :::info b\n\n'.repeat(N));
    expect(cuts).toBe(0);
    expect(callouts(html)).toBe(0);
    expect(html).not.toContain('<br>');
  });

  // The next opener's `:::` closes no callout (#1750), so no opener pairs with another: all stay text.
  it.each([N, N + 1])('an opener on every line (%i lines): no cut, no callout', (lines) => {
    const { html, cuts } = counted('a :::info b\n'.repeat(lines));
    expect(cuts).toBe(0);
    expect(callouts(html)).toBe(0);
  });

  it('a long paragraph after an unclosed opener is searched once', () => {
    const { cuts } = counted('a :::info b ' + 'c\n'.repeat(N));
    expect(cuts).toBe(0);
  });
});
