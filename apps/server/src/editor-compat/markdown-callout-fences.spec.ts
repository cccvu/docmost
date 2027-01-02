/**
 * CCC #1781 — a `:::` in fenced or indented code, at any container depth, neither closes a callout nor opens one.
 * Fork-owned; the reader is editor-ext `ccc/markdown/code-fences.ts`, asked by `ccc/markdown/callout-close.ts` for the
 * callout tokenizer and for `ccc/markdown/block-starts.ts`'s cuts. It loads only the built editor-ext. Counted, never
 * timed.
 *
 * Pinned:
 *  - round trips of the writer's shapes (code holding `:::` in a callout, in a quote or list item in one, under `10. `);
 *  - read-back rows for hand-written shapes (tilde, longer and unclosed fences, indented code, tabs, GFM tables);
 *  - an opener in a fence or a list item's code is text, a top-level one still opens, and a cut is made only where
 *    the tokenizer then reads a callout;
 *  - differential sweeps against stock marked: no chosen closer and no callout opener is inside a code block;
 *  - earlier content that ends in a resolved state does not change a later callout; the memo answers as a fresh walk;
 *  - counted rows at n and 4n, each with a control that grows, among them one line of many list markers, whose
 *    thematic-break tests the walk bounds (`fenceRuleRead`);
 *  - the rule copies (block-rules.ts) against the installed marked, and the known remainder.
 */
import { createRequire } from 'node:module';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { blockStartBounds, blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import * as rules from '@docmost/editor-ext/dist/lib/ccc/markdown/block-rules';
import { calloutCloseAt, setThematicBreakGuard } from '@docmost/editor-ext/dist/lib/ccc/markdown/code-fences';
import { outsideCode } from '@docmost/editor-ext/dist/lib/ccc/markdown/code-spans';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import { type Json, doc, md, para, text } from './markdown-fixtures.testkit';

const { Marked, Lexer } = createRequire(require.resolve('@docmost/editor-ext'))('marked');
const stock = new Marked();

const callouts = (html: string): number => html.match(/data-type="callout"/g)?.length ?? 0;
const TYPED = /:::[A-Za-z0-9]+\s/y;
/** Whether the `:::` at `at` in `t` is shaped like an opener: whitespace before it, then a type and a whitespace. */
const shaped = (t: string, at: number): boolean => {
  TYPED.lastIndex = at;
  return /\s/.test(t[at - 1] ?? '') && TYPED.test(t);
};
const CALLOUT = (x: string) => `<div data-type="callout" data-callout-type="info">${x}</div>`;
const CODE = (x: string, lang?: string) => `<pre><code${lang ? ` class="language-${lang}"` : ''}>${x}</code></pre>\n`;
/** A GFM table with header cells `a` and `b`, and the given body rows of two cells. */
const TABLE = (...rows: [string, string][]) =>
  '<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n' +
  (rows.length ? `<tbody>${rows.map(([c, d]) => `<tr>\n<td>${c}</td>\n<td>${d}</td>\n</tr>\n`).join('')}</tbody>` : '') +
  '</table>\n';

const callout = (...content: Json[]): Json => ({ type: 'callout', attrs: { type: 'info' }, content });
const code = (src: string): Json => ({ type: 'codeBlock', attrs: { language: 'js' }, content: [text(src)] });
const quote = (...content: Json[]): Json => ({ type: 'blockquote', content });
const li = (...content: Json[]): Json => ({ type: 'listItem', content });
const bullet = (...items: Json[]): Json => ({ type: 'bulletList', content: items });
const ordered = (start: number, ...items: Json[]): Json => ({ type: 'orderedList', attrs: { start }, content: items });
const task = (checked: boolean, ...content: Json[]): Json => ({ type: 'taskItem', attrs: { checked }, content });
const tasks = (...items: Json[]): Json => ({ type: 'taskList', content: items });

/** The page without what the reader adds on its own: block ids, the zero indent, a toggle's closed state. */
function shape(node: Json): Json {
  const attrs = Object.entries(node.attrs ?? {}).filter(([k, v]) => k !== 'id' && k !== 'indent' && k !== 'open' && v !== null);
  return {
    type: node.type,
    ...(attrs.length ? { attrs: Object.fromEntries(attrs) } : {}),
    ...(node.content ? { content: node.content.map(shape) } : {}),
    ...(node.marks ? { marks: node.marks } : {}),
    ...(node.text !== undefined ? { text: node.text } : {}),
  };
}
const read = (markdown: string): Json => shape(htmlToJson(md(markdown)) as Json);
/** What a callout line walk counted while `fn` ran. */
const counting = <T>(fn: () => T): { out: T; undetermined: number; read: number; steps: number } => {
  const before = blockStartCounts();
  const out = fn();
  const after = blockStartCounts();
  return {
    out,
    undetermined: after.fenceUndetermined - before.fenceUndetermined,
    read: after.fenceRead - before.fenceRead,
    steps: after.fenceSteps - before.fenceSteps,
  };
};

/** Eight containers, alternating list items and quotes, around `block`. */
const deepPage = (block: Json): Json =>
  bullet(li(para(text('a')), quote(ordered(3, li(para(text('b')), quote(bullet(li(para(text('c')), quote(ordered(1, li(para(text('d')), quote(block))))))))))));

/**
 * The page exports as exactly `markdown`, which reads back as `back` (the page unless given) with no line the walk
 * could not read, and exports the same again.
 */
function roundTrips(page: Json, markdown: string, back: Json = page): void {
  expect(jsonToMarkdown(page)).toBe(markdown);
  const { out: again, undetermined } = counting(() => read(markdown));
  expect(again).toEqual(shape(back));
  expect(undetermined).toBe(0);
  expect(jsonToMarkdown(again)).toBe(markdown);
}

describe('a `:::` in a code block in a callout closes nothing (#1781)', () => {
  // A fenced block reads back with the newline that ends its last line.
  it.each<[string, Json, string, Json]>([
    [
      'a code block holding `:::`, then a paragraph',
      doc(callout(code(':::\nend'), para(text('after')))),
      ':::info\n```js\n:::\nend\n```\n\nafter\n:::',
      doc(callout(code(':::\nend\n'), para(text('after')))),
    ],
    [
      'a code block holding a fence and `:::` (a longer fence)',
      doc(callout(code('```\n:::\n```'))),
      ':::info\n````js\n```\n:::\n```\n````\n:::',
      doc(callout(code('```\n:::\n```\n'))),
    ],
    [
      'in a blockquote',
      doc(callout(quote(code(':::\nx')))),
      ':::info\n> ```js\n> :::\n> x\n> ```\n:::',
      doc(callout(quote(code(':::\nx\n')))),
    ],
    [
      'in a `10. ` list item, in a blockquote indented four spaces',
      doc(callout(ordered(10, li(para(text('a')), quote(code(':::\nx')))))),
      ':::info\n10. a\n\n    > ```js\n    > :::\n    > x\n    > ```\n:::',
      doc(callout(ordered(10, li(para(text('a')), quote(code(':::\nx\n')))))),
    ],
    [
      'in a bullet list item',
      doc(callout(bullet(li(para(text('a')), code(':::\nx'))))),
      ':::info\n- a\n\n  ```js\n  :::\n  x\n  ```\n:::',
      doc(callout(bullet(li(para(text('a')), code(':::\nx\n'))))),
    ],
    [
      'in a to-do item',
      doc(callout(tasks(task(false, para(text('a')), code(':::'))))),
      ':::info\n- [ ] a\n\n  ```js\n  :::\n  ```\n:::',
      doc(callout(tasks(task(false, para(text('a')), code(':::\n'))))),
    ],
    [
      'eight containers deep',
      doc(callout(deepPage(code(':::')))),
      ':::info\n- a\n\n  > 3. b\n  > \n  >    > - c\n  >    > \n  >    >   > 1. d\n  >    >   > \n  >    >   >    > ```js\n  >    >   >    > :::\n  >    >   >    > ```\n:::',
      doc(callout(deepPage(code(':::\n')))),
    ],
    [
      'two callouts in a row, the first holding code',
      doc(callout(code(':::')), callout(para(text('b')))),
      ':::info\n```js\n:::\n```\n:::\n\n:::info\nb\n:::',
      doc(callout(code(':::\n')), callout(para(text('b')))),
    ],
    [
      'a callout after a closed code block that holds an opener',
      doc(code(':::info\n:::'), callout(para(text('x')))),
      '```js\n:::info\n:::\n```\n\n:::info\nx\n:::',
      doc(code(':::info\n:::\n'), callout(para(text('x')))),
    ],
  ])('%s', (_name, page, markdown, back) => {
    roundTrips(page, markdown, back);
  });

  it.each<[string, string, string]>([
    ['a tilde fence', ':::info\n~~~\n:::\n~~~\n:::', CALLOUT(CODE(':::\n'))],
    ['a fence closes only at a run as long', ':::info\n````\n:::\n```\n:::\n````\n:::', CALLOUT(CODE(':::\n```\n:::\n'))],
    ['a backtick fence does not close at tildes', ':::info\n```\n:::\n~~~\n:::\n```\n:::', CALLOUT(CODE(':::\n~~~\n:::\n'))],
    ['a closing fence with spaces and a tab after it', ':::info\n```\n:::\n``` \t\nx\n:::', CALLOUT(`${CODE(':::\n')}<p>x</p>\n`)],
    ['a fence indented three spaces', ':::info\n   ```\n:::\n   ```\n:::', CALLOUT(CODE(':::\n'))],
    ['indented code', ':::info\nx\n\n    :::\n\ny\n:::', CALLOUT(`<p>x</p>\n${CODE(':::\n')}<p>y</p>\n`)],
    ['tab-indented code', ':::info\nx\n\n\t:::\n:::', CALLOUT(`<p>x</p>\n${CODE(':::\n')}`)],
    // An indented line continues a paragraph: its `:::` closes.
    ['an indented paragraph line', ':::info\nx\n    y :::', CALLOUT('<p>x<br>y</p>\n')],
    // A fence left open in a list item ends with the item.
    ['an unclosed fence in a list item', ':::info\n- ```\n  :::\n:::', CALLOUT(`<ul>\n<li>${CODE(':::\n')}</li>\n</ul>\n`)],
    // A fence four columns into a `- ` item is in the item: two columns of indentation relative to its content.
    ['a fence in a list item past column three', ':::info\n- a\n\n    ```\n    :::\n    ```\n:::', CALLOUT(`<ul>\n<li><p>a</p>\n${CODE(':::\n')}</li>\n</ul>\n`)],
    // An indented marker (not on the body's first line, whose indentation marked trims): the item's content column is
    // 4, so a line at column 6 is two columns into it, and one at column 3 outside it.
    [
      'a fence in an indented list item, then text',
      ':::info\np\n\n  - a\n\n      ```\n      x\n      ```\n      b :::',
      CALLOUT(`<p>p</p>\n<ul>\n<li><p>a</p>\n${CODE('x\n')}<p>  b</p>\n</li>\n</ul>\n`),
    ],
    [
      'a fence outside an indented list item',
      ':::info\np\n\n  - a\n\n   ```\n:::\n   ```\n:::',
      CALLOUT(`<p>p</p>\n<ul>\n<li>a</li>\n</ul>\n${CODE(':::\n')}`),
    ],
    // marked expands the tab from the marker's column: the item's content is at column 4, the fence outside it.
    // Relative to the item's content column, the fence closed: the next line of the item is text.
    [
      'a `:::` after a closed fence in a `10. ` item',
      ':::info\n10. a\n\n    ```\n    x\n    ```\n    b :::',
      CALLOUT(`<ol start="10">\n<li><p>a</p>\n${CODE('x\n')}<p>b</p>\n</li>\n</ol>\n`),
    ],
    [
      'a `:::` after a closed fence in a quote in a `10. ` item',
      ':::info\n10. a\n\n    > ```\n    > x\n    > ```\n    > b :::',
      CALLOUT(`<ol start="10">\n<li><p>a</p>\n<blockquote>\n${CODE('x\n')}<p>b</p>\n</blockquote>\n</li>\n</ol>\n`),
    ],
    ['a tab after a list marker', ':::info\n-\ta\n\n  ```\n  :::\n  ```\n:::', CALLOUT(`<ul>\n<li>a</li>\n</ul>\n${CODE(':::\n')}`)],
    ['a tab after a list marker, the fence in the item', ':::info\n-\ta\n\n    ```\n    :::\n    ```\n:::', CALLOUT(`<ul>\n<li><p>a</p>\n${CODE(':::\n')}</li>\n</ul>\n`)],
    ['the rest of a closer\'s line starts a line', ':::info\nx\n:::```\n:::\n```', `${CALLOUT('<p>x</p>\n')}${CODE(':::\n')}`],
  ])('%s', (_name, markdown, html) => {
    const { out, undetermined } = counting(() => md(markdown));
    expect(out).toBe(html);
    expect(undetermined).toBe(0);
  });

  it('a fence left open to the end of the callout: no closer, text as stock marked reads it', () => {
    const input = ':::info\n```\n:::';
    expect(md(input)).toBe(stock.parse(input));
    expect(callouts(md(input))).toBe(0);
  });
});

describe('a GFM table in a callout (#1781)', () => {
  const cell = (type: 'tableHeader' | 'tableCell', t: string): Json => ({ type, content: [para(text(t))] });
  const table: Json = {
    type: 'table',
    content: [
      { type: 'tableRow', content: [cell('tableHeader', 'h')] },
      { type: 'tableRow', content: [cell('tableCell', 'x')] },
    ],
  };
  // The writer puts the closer right after the table's last row: marked reads it there as a row would be, not code.
  it.each<[string, Json, string]>([
    ['a list item ending in a table', doc(callout(bullet(li(para(text('a')), table)))), ':::info\n- a\n\n  | h   |\n  | --- |\n  | x   |\n:::'],
    ['a to-do ending in a table', doc(callout(tasks(task(false, para(text('a')), table)))), ':::info\n- [ ] a\n\n  | h   |\n  | --- |\n  | x   |\n:::'],
    [
      'a list item ending in a table, then another callout',
      doc(callout(bullet(li(para(text('a')), table))), para(text('mid')), callout(para(text('second')))),
      ':::info\n- a\n\n  | h   |\n  | --- |\n  | x   |\n:::\n\nmid\n\n:::info\nsecond\n:::',
    ],
  ])('%s round-trips', (_name, page, markdown) => {
    const back = read(markdown);
    expect(jsonToMarkdown(page)).toBe(markdown);
    expect(callouts(md(markdown))).toBe(markdown.split(':::info').length - 1);
    expect(jsonToMarkdown(back)).toBe(markdown);
  });

  // marked's table rows end at indented code, so a `:::` there closes nothing; stock marked reads each body the same.
  it.each<[string, string, string]>([
    ['a table, then indented code holding `:::`', ':::info\na|b\n-|-\n    c :::\n:::', CALLOUT(`${TABLE()}${CODE('c :::\n')}`)],
    ['body rows, then indented code', ':::info\na|b\n-|-\nc|d\ne\n    f :::\n:::', CALLOUT(`${TABLE(['c', 'd'], ['e', ''])}${CODE('f :::\n')}`)],
    ['a table that ends a paragraph', ':::info\nx\na|b\n-|-\n    c :::\n:::', CALLOUT(`<p>x</p>\n${TABLE()}${CODE('c :::\n')}`)],
    ['a blank line of spaces ends the table', ':::info\na|b\n-|-\n  \n    c :::\n:::', CALLOUT(`${TABLE()}${CODE('c :::\n')}`)],
    // Fewer delimiter cells than header cells: marked refuses the table, so the lines stay a paragraph and it closes.
    ['a header and delimiter row of other cell counts', ':::info\na|b|c\n-|-\n    d :::\n:::', `${CALLOUT('<p>a|b|c<br>-|-<br>d</p>\n')}<p>:::</p>\n`],
  ])('%s', (_name, markdown, html) => {
    const { out, undetermined } = counting(() => md(markdown));
    expect(out).toBe(html);
    expect(undetermined).toBe(0);
  });

  // A list marker ends a table row but not a paragraph, and a blank line holding a tab ends no table row: the walk
  // is undetermined until a line at column 0 after a blank line.
  it.each<[string, string, string]>([
    ['a list marker right after a table', ':::info\na|b\n-|-\n- c\n\nd\n:::', CALLOUT(`${TABLE()}<ul>\n<li>c</li>\n</ul>\n<p>d</p>\n`)],
    ['a blank line holding a tab after a table', ':::info\na|b\n-|-\n \t\n\nd :::\n:::', `${CALLOUT(`${TABLE()}<p>d</p>\n`)}<p>:::</p>\n`],
  ])('%s: undetermined, then read again after a blank line', (_name, markdown, html) => {
    const { out, undetermined } = counting(() => md(markdown));
    expect(out).toBe(html);
    expect(undetermined).toBeGreaterThan(0);
  });
});

describe('a callout whose first `:::` is shaped like an opener is text, and that `:::` opens (#1750, #1781)', () => {
  const WARNING = (x: string) => `<div data-type="callout" data-callout-type="warning">${x}</div>`;
  // The body reads the line after the opener as a document's first line (a list, indented code), the lines around it
  // as a paragraph: the walk reads on from the opener's line as it stood before the body.
  it.each<[string, string, string]>([
    ['a `10. ` line the body reads as a list', ':::info\n10. a\n:::warning y\n:::', `<p>:::info<br>10. a</p>\n${WARNING('<p>y</p>\n')}`],
    ['an indented line the body reads as code', ':::info\n    a\n:::warning y\n:::', `<p>:::info<br>a</p>\n${WARNING('<p>y</p>\n')}`],
    ['on the opener\'s line', ':::info x :::warning y :::', `<p>:::info x </p>\n${WARNING('<p>y</p>\n')}`],
    ['a heading line the body reads as a heading', ':::info\n# h\n:::warning y\n:::', `<p>:::info</p>\n<h1>h</h1>\n${WARNING('<p>y</p>\n')}`],
    // the `:::a` the first body stopped at is text (`textUntil`), though it would open once `:::info` is text (#1817)
    ['an opener-shaped `:::` with no closer of its own', ':::info :::a\n:::warning y\n:::', `<p>:::info :::a</p>\n${WARNING('<p>y</p>\n')}`],
    // an opener-shaped line in a fence is code: the callout closes after it
    ['in a fence', ':::info\n```\n:::warning x\n```\n:::', CALLOUT(CODE(':::warning x\n'))],
  ])('%s', (_name, markdown, html) => {
    const { out, undetermined } = counting(() => md(markdown));
    expect(out).toBe(html);
    expect(undetermined).toBe(0);
  });
});

describe('an opener in code or out of place is text (#1781)', () => {
  it.each<[string, string, string]>([
    ['on a fence line, past a paragraph', 'a\n``` :::info x :::\n```', `<p>a</p>\n${CODE('', ':::info')}`],
    ['in a fence in a `10. ` list item', '10. a\n\n    ```\n    :::info x\n    :::\n    ```', `<ol start="10">\n<li><p>a</p>\n${CODE(':::info x\n:::\n')}</li>\n</ol>\n`],
    [
      'in a fence in a `10. ` list item in a callout',
      ':::info\n10. a\n\n    ```\n    :::info x\n    :::\n    ```\n:::',
      CALLOUT(`<ol start="10">\n<li><p>a</p>\n${CODE(':::info x\n:::\n')}</li>\n</ol>\n`),
    ],
    ['in indented code', 'a\n\n    :::info x\n    :::', `<p>a</p>\n${CODE(':::info x\n:::\n')}`],
    // A table's delimiter row ends the paragraph before its header line, which then starts a list holding a fence.
    [
      'in a fence info string, on a line a table interrupt starts',
      'p\n10. ``` :::info x :::|b\n-|-\n',
      `<p>p</p>\n<ol start="10">\n<li>${CODE('', ':::info')}</li>\n</ol>\n<p>-|-</p>\n`,
    ],
    // The same for a line that opens an HTML block no paragraph is ended by: the walk leaves that line's `:::` text.
    ['on an HTML line a table delimiter row follows', 'p\n<x>\n-|-\n:::info y :::', '<p>p<br><x><br>-|-<br>:::info y :::</p>\n'],
  ])('%s', (_name, markdown, html) => {
    expect(md(markdown)).toBe(html);
  });

  it.each<[string, string, string]>([
    ['at the top level', ':::info x\n:::', CALLOUT('<p>x</p>\n')],
    ['after a closed fence', '```\n:::\n```\n:::info x\n:::', `${CODE(':::\n')}${CALLOUT('<p>x</p>\n')}`],
    ['in a `10. ` list item, out of code', '10. a\n\n    :::info x\n    :::', `<ol start="10">\n<li><p>a</p>\n${CALLOUT('<p>x</p>\n')}</li>\n</ol>\n`],
    ['mid-paragraph', 'p :::info x ::: q', `<p>p </p>\n${CALLOUT('<p>x</p>\n')}<p>q</p>\n`],
  ])('control: %s it still opens', (_name, markdown, html) => {
    expect(md(markdown)).toBe(html);
  });

  // The cut and the tokenizer ask the same walk: a cut is made only where the tokenizer then reads a callout.
  it.each<[string, number]>([
    ['a\n``` :::info x :::\n```', 0],
    ['a :::info x :::', 1],
    ['a\n    :::info x :::', 1],
    ['> a :::info x\n> ```\n> :::\n> ```\n> :::', 1],
    // A tab after a quote marker: the walk cannot tell the quote's indentation, so nothing there opens (fail safe).
    ['> \t```\n\np :::info x :::', 0],
    ['p\n10. ``` :::info x :::|b\n-|-', 0],
  ])('%j: cuts agree with the tokenizer', (markdown, want) => {
    const before = blockStartCounts().calloutCuts;
    const html = md(markdown);
    expect([blockStartCounts().calloutCuts - before, callouts(html)]).toEqual([want, want]);
  });
});

/** A deterministic generator (the specs' LCG). */
const lcg = (seed: number) => () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
function* randomTexts(seed: number, count: number, pieces: string[], max: number): Generator<string> {
  const next = lcg(seed);
  for (let n = 0; n < count; n++) {
    let s = '';
    const len = 1 + Math.floor(next() * max);
    for (let k = 0; k < len; k++) s += pieces[Math.floor(next() * pieces.length)];
    yield s;
  }
}
const PIECES = ['```', '~~~', '````', ':::', 'a', 'b', ' ', '  ', '    ', '\n', '\n\n', '> ', '- ', '10. ', '1. ', '\t',
  '<div>', '<!-- ', '-->', '|', '# ', '===', '---', '  - ', '   > ', 'x :::', '<pre>', '</pre>', ':-', '* '];
/** The same with a GFM table's header and delimiter row. */
const TABLE_PIECES = [...PIECES, 'a|b\n-|-\n'];

/** Whether a stock marked token tree holds `mark` inside a code block. */
function inCodeBlock(tokens: { type: string; raw: string; tokens?: unknown[]; items?: unknown[] }[], mark: string): boolean {
  return tokens.some(
    (t) =>
      (t.type === 'code' && t.raw.includes(mark)) ||
      inCodeBlock((t.tokens ?? []) as typeof tokens, mark) ||
      inCodeBlock((t.items ?? []) as typeof tokens, mark),
  );
}
/** `s` with the `:::` at `at` replaced by a mark of the same length that no Markdown rule reads. */
const marked3 = (s: string, at: number): string => `${s.slice(0, at)}ZZQ${s.slice(at + 3)}`;
/** `s` as markdownToHtml reads it: front matter and leading whitespace dropped. */
const asRead = (s: string): string => s.replace(/^\s*---[\s\S]*?---\s*/, '').trimStart();
const tokenize = (s: string) => (calloutExtension.tokenizer as (this: unknown, src: string) => { raw: string } | undefined).call({ lexer: {} }, s);

/** Reach of each sweep (anti-vacuity), a little under what it reached when written. */
const DIFF_CLOSED_MIN = 5_000;
const DIFF_HIDDEN_MIN = 1_000;
const DIFF_IDEAL_SHARE = 0.99;
const OPENER_CODE_MIN = 2_500;
const OPENER_OPENS_MIN = 10_000;
// With tables: a list marker, a lazy line or a blank line holding a tab right after a table leaves the walk
// undetermined (fail safe), so fewer closers are the ideal one.
const TABLE_CLOSED_MIN = 4_800;
const TABLE_HIDDEN_MIN = 1_000;
const TABLE_IDEAL_SHARE = 0.97;
const TABLE_CODE_MIN = 2_800;
const TABLE_OPENS_MIN = 10_000;
const PREFIX_MIN = 1_500;
const MEMO_CLOSED_MIN = 240;
const WARM_CALLOUT_MIN = 360;

/** A sweep's pieces and its reach. */
interface Sweep {
  pieces: string[];
  closed: number;
  hidden: number;
  ideal: number;
  code: number;
  opens: number;
}
const SWEEPS: [string, Sweep][] = [
  ['block shapes', { pieces: PIECES, closed: DIFF_CLOSED_MIN, hidden: DIFF_HIDDEN_MIN, ideal: DIFF_IDEAL_SHARE, code: OPENER_CODE_MIN, opens: OPENER_OPENS_MIN }],
  ['block shapes and GFM tables', { pieces: TABLE_PIECES, closed: TABLE_CLOSED_MIN, hidden: TABLE_HIDDEN_MIN, ideal: TABLE_IDEAL_SHARE, code: TABLE_CODE_MIN, opens: TABLE_OPENS_MIN }],
];

describe('differential sweeps against stock marked (#1781)', () => {
  // The body is read as stock marked reads it from its first character: the chosen closer is never in a code block,
  // and the ideal is the first `:::` out of code two or more characters past the type, or none when that one is shaped
  // like an opener (#1750), but where the walk is undetermined (fail safe, later or none).
  it.each(SWEEPS)('%s: no chosen closer is inside a code block of the body', (_name, sweep) => {
    const bad: string[] = [];
    let closed = 0;
    let hidden = 0;
    let ideal = 0;
    let total = 0;
    for (const body of randomTexts(3, 20_000, sweep.pieces, 12)) {
      if (!body.includes(':::')) continue;
      const s = `:::info\n${body}`;
      total++;
      let b = 7;
      while (b < s.length && /\s/.test(s[b])) b++;
      const token = tokenize(s);
      const close = token === undefined ? -1 : token.raw.length - 3;
      let best = -1;
      let stop = Infinity;
      for (let c = s.indexOf(':::', 9); c !== -1 && stop === Infinity; c = s.indexOf(':::', c + 1)) {
        if (outsideCode(undefined, s, c) !== c) continue;
        if (inCodeBlock(stock.lexer(marked3(s, c).slice(b)), 'ZZQ')) hidden++;
        else {
          stop = c;
          if (!shaped(s, c)) best = c;
        }
      }
      if (close !== -1) {
        closed++;
        if (inCodeBlock(stock.lexer(marked3(s, close).slice(b)), 'ZZQ') && bad.length < 5) bad.push(s);
      }
      if (close === best) ideal++;
      else if (close !== -1 && close < stop && bad.length < 5) bad.push(`early: ${s}`);
    }
    expect(bad).toEqual([]);
    expect(closed).toBeGreaterThan(sweep.closed);
    expect(hidden).toBeGreaterThan(sweep.hidden);
    expect(ideal / total).toBeGreaterThan(sweep.ideal);
  });

  // Before and after one opener and closer: whatever stock marked reads as code never becomes a callout.
  it.each(SWEEPS)('%s: no callout opens where stock marked reads code', (_name, sweep) => {
    const bad: string[] = [];
    let code = 0;
    let opens = 0;
    const next = lcg(5);
    const pieces = sweep.pieces.filter((p) => !p.includes(':::'));
    for (const pre of randomTexts(7, 20_000, pieces, 10)) {
      let post = '';
      for (let k = Math.floor(next() * 4); k > 0; k--) post += pieces[Math.floor(next() * pieces.length)];
      const input = asRead(`${pre}${next() < 0.5 ? '\n' : ''}:::info x :::${post}`);
      const html = md(input);
      const inCode = inCodeBlock(stock.lexer(input.replace(':::info x :::', 'ZZQinfo x ZZQ')), 'ZZQ');
      if (inCode) code++;
      if (callouts(html) > 0) opens++;
      if (inCode && callouts(html) > 0 && bad.length < 5) bad.push(input);
    }
    expect(bad).toEqual([]);
    expect(code).toBeGreaterThan(sweep.code);
    expect(opens).toBeGreaterThan(sweep.opens);
  });

  // Earlier content that ends in a resolved state (stock marked reads a paragraph after it at the top level) leaves a
  // later callout as it reads alone. Tabs and tables are left out: a tab after a quote marker, or a list marker or lazy
  // line after a table, leaves the walk undetermined.
  it('earlier content does not change a later callout', () => {
    const CALLOUTS = [':::info\n```\n:::\n```\n:::', ':::info\n10. a\n\n    > ```\n    > :::\n    > ```\n:::', ':::info\n- a\nb\n:::'];
    const bad: string[] = [];
    let checked = 0;
    const pieces = PIECES.filter((p) => p !== '\t' && !p.includes(':::'));
    for (const raw of randomTexts(9, 6_000, pieces, 10)) {
      const pre = asRead(raw);
      const last = stock.lexer(`${pre}\n\nZZQ`).filter((t: { type: string }) => t.type !== 'space').pop();
      if (last?.type !== 'paragraph' || last.raw.trim() !== 'ZZQ') continue;
      for (const c of CALLOUTS) {
        checked++;
        if (!md(`${pre}\n\n${c}`).endsWith(md(c)) && bad.length < 5) bad.push(pre);
      }
    }
    expect(bad).toEqual([]);
    expect(checked).toBeGreaterThan(PREFIX_MIN);
  });
});

describe('the memo answers as a fresh walk (#1781)', () => {
  const find = (key: object | undefined) => (text: string, from: number): number => {
    for (let c = text.indexOf(':::', from); c !== -1; c = text.indexOf(':::', c + 1)) if (outsideCode(key, text, c) === c) return c;
    return -1;
  };
  /** Every opener candidate of `s` outside a code span, in order, as the scans and the tokenizer ask about them. */
  const candidates = (s: string): [number, number][] => {
    const out: [number, number][] = [];
    for (const m of s.matchAll(/:::([a-zA-Z0-9]+)(?=\s)/g)) if (outsideCode(undefined, s, m.index!) === m.index) out.push([m.index!, m.index! + m[0].length]);
    return out;
  };

  // A fresh walk per question, replaying the questions before it, against one walk asked them all in order and then
  // again, in reverse, on suffixes of the string.
  it('one walk answers as a fresh walk per question, asked in order and again in reverse', () => {
    const diffs: unknown[] = [];
    let closed = 0;
    for (const s of randomTexts(13, 1_500, [...PIECES, ':::info ', ':::info\n', ':::info x :::', ':::'], 14)) {
      const key = {};
      const asked = candidates(s);
      const answers = asked.map(([at, end]) => calloutCloseAt(key, s, at, end, find(key), shaped));
      asked.forEach(([at], k) => {
        const replay = {};
        let fresh = -1;
        for (let j = 0; j <= k; j++) fresh = calloutCloseAt(replay, s, asked[j][0], asked[j][1], find(replay), shaped);
        if (fresh !== answers[k] && diffs.length < 5) diffs.push([s, at, answers[k], fresh]);
        if (answers[k] !== -1) closed++;
      });
      for (let k = asked.length - 1; k >= 0; k--) {
        const [at, end] = asked[k];
        const from = Math.max(0, at - 1);
        const again = calloutCloseAt(key, s.slice(from), at - from, end - from, find(key), shaped);
        if (again !== (answers[k] === -1 ? -1 : answers[k] - from) && diffs.length < 5) diffs.push(['again', s, at]);
      }
    }
    expect(diffs).toEqual([]);
    expect(closed).toBeGreaterThan(MEMO_CLOSED_MIN);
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
    const diffs: unknown[] = [];
    let withCallout = 0;
    for (const raw of randomTexts(17, 2_000, [...PIECES, ':::info ', ':::info\n', ':::info x :::', ':::'], 14)) {
      const input = asRead(raw);
      const html = md(input);
      for (const order of ['first', 'last'] as const) {
        const fresh = parser(order)(input);
        if (fresh !== html && diffs.length < 5) diffs.push([order, input, fresh, html]);
      }
      if (callouts(html) > 0) withCallout++;
    }
    expect(diffs).toEqual([]);
    expect(withCallout).toBeGreaterThan(WARM_CALLOUT_MIN);
  });
});

describe('the walk stays linear, counted (#1781)', () => {
  const N = 2_000;
  /** What the walk read and stepped per input character converting `input`. */
  const perChar = (convert: (s: string) => unknown, input: string): number => {
    const { read, steps } = counting(() => convert(input));
    return (read + steps) / input.length;
  };
  const nested = (depth: number): { open: string; cont: string } => {
    let open = '';
    let cont = '';
    for (let d = 0; d < depth; d++) {
      open += d % 2 ? '> ' : '- ';
      cont += d % 2 ? '> ' : '  ';
    }
    return { open, cont };
  };
  const deep = nested(8);
  /** Forty list items on one line, `n` blank lines, then a fence in the innermost holding `n / 10` lines of `:::`. */
  const deep40 = (n: number): string => {
    const at = ' '.repeat(120);
    return `:::info\n${'1. '.repeat(40)}a\n${'\n'.repeat(n)}${at}\`\`\`\n${`${at}:::\n`.repeat(n / 10)}${at}\`\`\`\n:::`;
  };

  /**
   * A paragraph of `n` indented openers, each with an indented fence line after it, then a fence closed at column 0 and
   * an opener-shaped `:::warning`: each opener's body is that fence, closed there, then the `:::warning`.
   */
  const indentedOpeners = (n: number): string => `p\n${'    :::info\n    ~~~\n'.repeat(n)}~~~\n:::warning y\n`;
  /** Every opener of `s` asked of a fresh walk of the text from it. */
  const openerSuffixes = (s: string): void => {
    for (const m of s.matchAll(/:::info(?=\s)/g)) {
      calloutCloseAt(undefined, s.slice(m.index!), 0, 7, (t, from) => t.indexOf(':::', from), shaped);
    }
  };

  /** The closer found a fresh walk at a time: one per `:::` of the body, each read from the opener. */
  const closerPerCandidate = (s: string): void => {
    const typeEnd = 7;
    for (let c = s.indexOf(':::', typeEnd); c !== -1; c = s.indexOf(':::', c + 1)) {
      const src = s.slice(0, c + 3);
      if (calloutCloseAt(undefined, src, 0, typeEnd, (t, from) => t.indexOf(':::', from), shaped) === c) return;
    }
  };
  /** Every callout of `s` asked of a fresh walk that replays the ones before it. */
  const replayed = (s: string): void => {
    const asked = [...s.matchAll(/:::info(?=\s)/g)].map((m) => m.index!);
    asked.forEach((_, k) => {
      for (let j = 0; j <= k; j++) calloutCloseAt(undefined, s, asked[j], asked[j] + 7, (t, from) => t.indexOf(':::', from), shaped);
    });
  };

  it.each<[string, (n: number) => string, (s: string) => void]>([
    ['many fences holding `:::` in one callout', (n) => `:::info\n${'```\n:::\n```\n'.repeat(n)}:::`, closerPerCandidate],
    ['many callouts holding a fence', (n) => ':::info\n```\n:::\n```\n:::\n\n'.repeat(n), replayed],
    [
      'eight containers deep, many fences in one callout',
      (n) => `:::info\n${`${deep.open}\`\`\`\n${deep.cont}:::\n${deep.cont}\`\`\`\n\n`.repeat(n)}:::`,
      closerPerCandidate,
    ],
    ['forty containers deep, many blank lines, then a fence', deep40, closerPerCandidate],
    // Each indented opener's body reads the lines after it as a fence up to the opener-shaped `:::warning`; the
    // openers in that body are text without a body of their own (`textUntil`).
    ['many openers in a paragraph, each body reading to one opener-shaped `:::`', indentedOpeners, openerSuffixes],
  ])('%s: a constant per character at n and 4n, and a control that grows', (_name, shape, control) => {
    const small = perChar(md, shape(N));
    const large = perChar(md, shape(4 * N));
    expect(small).toBeGreaterThan(0); // the walk ran (anti-vacuity)
    expect(small).toBeLessThanOrEqual(6);
    expect(large).toBeLessThanOrEqual(6);
    expect(large).toBeLessThanOrEqual(small * 1.25 + 0.05);
    const a = perChar(control, shape(N / 10));
    const b = perChar(control, shape((4 * N) / 10));
    expect(b).toBeGreaterThan(3 * a);
  }, 60_000);

  /** What the thematic-break tests may read per input character, one walk finding the closer of the opener at 0. */
  const breaksPerChar = (input: string, guard = true): number => {
    const before = blockStartCounts().fenceRuleRead;
    setThematicBreakGuard(guard);
    try {
      expect(calloutCloseAt(undefined, input, 0, 7, (t, from) => t.indexOf(':::', from), shaped)).toBe(input.length - 3);
    } finally {
      setThematicBreakGuard(true);
    }
    return (blockStartCounts().fenceRuleRead - before) / input.length;
  };
  const markerLines: [string, (n: number) => string][] = [
    ['`* ` markers', (n) => `:::info x\n${'* '.repeat(n)}x\n:::`],
    ['`- ` markers', (n) => `:::info x\n${'- '.repeat(n)}x\n:::`],
    ['`- ` then `* ` markers', (n) => `:::info x\n${'- '.repeat(n / 2)}${'* '.repeat(n / 2)}x\n:::`],
    ['`- ` markers, then a `* * *` break', (n) => `:::info x\n${'- '.repeat(n)}* * *\n:::`],
  ];

  // One line of list markers is as many containers, each where a thematic break could start.
  it.each(markerLines)('one line of %s: thematic-break tests a constant per character at n and 4n, and a control that grows', (_name, line) => {
    const small = breaksPerChar(line(N));
    const large = breaksPerChar(line(4 * N));
    expect(small).toBeGreaterThan(0); // the walk ran (anti-vacuity)
    expect(small).toBeLessThanOrEqual(4);
    expect(large).toBeLessThanOrEqual(4);
    expect(large).toBeLessThanOrEqual(small * 1.25 + 0.05);
    // control: a break tested at every container of the line
    const a = breaksPerChar(line(N / 10), false);
    const b = breaksPerChar(line((4 * N) / 10), false);
    expect(b).toBeGreaterThan(3 * a);
  }, 60_000);

  it('every row above reads back with its closers found (anti-vacuity)', () => {
    for (const [, line] of markerLines) expect(callouts(md(line(40)))).toBe(1);
    // the openers' bodies end at the `:::warning` (no closer, the walk not dead): a later callout still opens
    const chain = `${indentedOpeners(3)}~~~\n\n:::danger z\n:::`;
    expect(md(chain)).toContain('<div data-type="callout" data-callout-type="danger"><p>z</p>');
    expect(callouts(md(chain))).toBe(1);
    expect(callouts(md(`:::info\n${'```\n:::\n```\n'.repeat(3)}:::`))).toBe(1);
    expect(callouts(md(':::info\n```\n:::\n```\n:::\n\n'.repeat(3)))).toBe(3);
    const d = `:::info\n${`${deep.open}\`\`\`\n${deep.cont}:::\n${deep.cont}\`\`\`\n\n`.repeat(3)}:::`;
    for (const input of [d, deep40(20)]) {
      const { out, undetermined } = counting(() => md(input));
      expect([callouts(out), undetermined]).toEqual([1, 0]);
      expect(out).not.toContain('<p>:::</p>');
    }
  });
});

describe("the rule copies are marked's (block-rules.ts)", () => {
  const block = Lexer.rules.block.gfm;
  const other = new Lexer().tokenizer.rules.other;
  const src = (r: RegExp) => r.source.replace(/\(\?=\\n\|\$\)/g, '$');

  it.each<[string, () => void]>([
    ['the fence opener', () => expect(block.fences.source.startsWith(`^ {0,3}${rules.FENCE_OPEN.source}`)).toBe(true)],
    ['the heading opener', () => expect(block.heading.source).toContain(rules.HEADING.source.replace('#{1,6}', '(#{1,6})'))],
    ['the thematic break', () => expect(block.hr.source).toBe(`^ {0,3}(${rules.HR.source.slice(3, -'(?=\\n|$)'.length - 1)})(?:\\n+|$)`)],
    ['the setext underline', () => expect(block.lheading.source).toContain(`\\n {0,3}(=+|-+)[ \\t]*(?:\\n+|$)`)],
    ['the list marker', () => expect(block.list.source).toContain('(?:[*+-]|\\d{1,9}[.)])')],
    ['the marker that ends a paragraph', () => expect(other.listInterruptsParagraph.source).toBe(`^ {0,3}${rules.LIST_INTERRUPT_MARKER.source}`)],
    ['the table delimiter row', () => expect(other.tableDelimiterRow.source).toBe(`^${src(rules.TABLE_DELIMITER_ROW)}`)],
    ['the paragraph-text test', () => expect(other.listTextInterrupt.source).toBe(`^${src(rules.LIST_TEXT_INTERRUPT).replace(/\\x60/g, '`')}|\\|`)],
    ['the HTML block openers', () => {
      const html = block.html.source;
      for (const open of ['<(script|pre|style|textarea)(?:[\\s>]|$)', '|<(?=\\?)', '|<![A-Z]', '|<!\\[CDATA\\[', `|<\\/?(${rules.HTML_TAGS})(?:[ \\t]+|\\n|\\/?>|$)`]) {
        expect(html).toContain(open);
      }
      expect(html).toContain('<!--(?:-?>|[\\s\\S]*?(?:-->|$))');
    }],
  ])('%s', (_name, check) => {
    check();
  });
});

// known limitation: where the walk and marked may read a line differently it reads no opener or closer there (fail
// safe). Pinned as they read today, so a change to either is seen.
describe('known remainder: the walk is undetermined (a known limitation)', () => {
  it.each<[string, string]>([
    // A tab after a quote marker: the quote's indentation is not read.
    ['a tab after a quote marker', ':::info\n> \tx\n:::'],
    // A lazy line in a list item, then a line that may start a block there.
    ['a lazy line, then a block start', ':::info\n- a\nb\n  - c\n:::'],
    // A fence-like line seen while undetermined: no line after it is read, blank lines or not.
    ['a fence seen while undetermined', ':::info\n> \t```\n\nx\n:::'],
    // A list marker, or a blank line holding a tab, right after a table, and no blank line before the closer.
    ['a list marker after a table', ':::info\na|b\n-|-\n- c\n:::'],
    ['a blank line holding a tab after a table', ':::info\na|b\n-|-\n \t\n    c :::\n:::'],
  ])('%s: the callout stays open, so it stays text', (_name, markdown) => {
    const { out, undetermined } = counting(() => md(markdown));
    expect(undetermined).toBeGreaterThan(0);
    expect(callouts(out)).toBe(0);
  });

  it('the rest of the opener\'s line is paragraph text, so a fence there does not hide a `:::`', () => {
    expect(md(':::info ```\n:::\n```')).toBe(`${CALLOUT(CODE(''))}${CODE('')}`);
  });

  it('after a callout with no closer, no later opener in the string opens', () => {
    expect(callouts(md(':::info\n\n    ```\n:::info x\n:::'))).toBe(0);
  });
});
