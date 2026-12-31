/**
 * CCC #1660 — a run of `_` keeps its text over a Markdown round trip: where Turndown escaped any `_` of a run, every
 * `_` of it is escaped. Fork-owned; the rule is editor-ext `ccc/markdown/literal-escape.ts`.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import {
  escapeSkippedUnderscores,
  escapeUnderscoreRuns,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;

/** Each text run with its sorted mark types and any link href. */
const marksKey = (t: Json): string =>
  (t.marks ?? [])
    .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
    .sort()
    .join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);
/** Every node type but text in document order, each with its math source or image alt. */
const shape = (node: Json): string[] =>
  node.type === 'text'
    ? []
    : [
        [node.type, node.attrs?.text, node.attrs?.alt].filter(Boolean).join(' '),
        ...(node.content ?? []).flatMap((child) => shape(child)),
      ];

/**
 * `html` is written as `markdown`, and three round trips read back as `expected` (by default `html` itself): every
 * block, run, mark, href, math source and alt, and the same Markdown each pass.
 */
const expectRoundTrip = (html: string, markdown: string, expected = html): void => {
  const want = htmlToJson(expected) as Json;
  let current = htmlToJson(html) as Json;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const out = jsonToMarkdown(current);
    written.push(out);
    current = read(out);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(written).toEqual([markdown, markdown, markdown]);
};

const cell = (inner: string): string => `<table><tbody><tr><th><p>h</p></th></tr><tr><td><p>${inner}</p></td></tr></tbody></table>`;
const tableMarkdown = (inner: string): string => `| h   |\n| --- |\n| ${inner} |`;

/** The text the shapes share, and how it is written. */
const BOTH = '__init__ ______';
const WRITTEN = String.raw`\_\_init__ \_\_\_\_\_\_`;

describe('a run of _ with one escaped is escaped in full (CCC #1660)', () => {
  it.each<[string, string, string]>([
    ['a doubled pair around a word', '<p>a __init__ b</p>', String.raw`a \_\_init__ b`],
    ['a run alone', '<p>______</p>', String.raw`\_\_\_\_\_\_`],
    ['a file name', '<p>__init__.py</p>', String.raw`\_\_init\_\_.py`],
    ['three between spaces', '<p>a ___ b</p>', String.raw`a \_\_\_ b`],
    ['a pair inside a word', '<p>snake__case</p>', String.raw`snake\_\_case`],
    ['a literal backslash, then a pair', '<p>a \\__ b</p>', String.raw`a \\\_\_ b`],
    ['a literal backslash inside a run', '<p>a _\\_ b</p>', String.raw`a \_\\_ b`],
    // Turndown's escape skips a `_` one punctuation character after one it escaped.
    ['one after punctuation after an escaped one', '<p>a _(_x y_) b</p>', String.raw`a \_(\_x y_) b`],
    // A backslash after `==` would let the highlight reader close there, so the `==` is escaped too.
    ['one after == in a highlight', '<p>x <mark>a==_</mark> y</p>', String.raw`x ==a\==\_== y`],
    ['one after == in tags', '<p><strong>a <em>b==_</em>~<em>=c _=_ d</em></strong></p>', String.raw`**a <em>b\==\_</em>\~<em>\=c \_=_ d</em>**`],
    ['one after an astral symbol', '<p>a _😀_x_😀 b</p>', String.raw`a \_😀\_x_😀 b`],
    ['in italic beside a highlight in bold', '<p>c <strong><em>a _(_.</em><mark>,_</mark></strong>,</p>', String.raw`c **<em>a \_(\_.</em>==,\_==**,`],
  ])('%s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  it.each<[string, string, string]>([
    ['single ones inside words', '<p>snake_case a_b_c</p>', 'snake_case a_b_c'],
    ['a pair Turndown leaves', '<p>a__ b</p>', 'a__ b'],
    ['a literal backslash before one', '<p>a \\_ b</p>', String.raw`a \\_ b`],
  ])('unchanged: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  it.each<[string, string, string]>([
    ['a heading', `<h2>${BOTH}</h2>`, `## ${WRITTEN}`],
    ['a table cell', cell(BOTH), tableMarkdown(WRITTEN)],
    ['a link label', `<p><a href="https://e.x">${BOTH}</a></p>`, `[${WRITTEN}](https://e.x)`],
    ['italic', `<p><em>${BOTH}</em></p>`, `*${WRITTEN}*`],
    ['bold', `<p><strong>${BOTH}</strong></p>`, `**${WRITTEN}**`],
    ['inline math', `<p><span data-type="mathInline" data-katex="true">${BOTH}</span></p>`, `$${WRITTEN}$`],
    ['an image alt', `<p><img src="/a.png" alt="${BOTH}"></p>`, `![${WRITTEN}](/a.png)`],
    // A list item's later paragraph and a to-do's text after an empty first paragraph start a line of their own (#1600).
    ['a later list-item paragraph', `<ul><li><p>a</p><p>${BOTH}</p></li></ul>`, `- a\n  \n  ${WRITTEN}`],
    [
      'a to-do after an empty first paragraph',
      `<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p></p><p>${BOTH}</p></div></li></ul>`,
      `- [ ] <!---->\n\n  ${WRITTEN}`,
    ],
  ])('in %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // The url-ends.ts pre-pass links the URL where marked ends it, before the trailing `_`, which are then plain text.
  const url = '<a href="https://e.x/a">https://e.x/a</a>';
  const writtenUrl = String.raw`<https://e.x/a>\_\_\_\_\_\_`;
  it.each<[string, string, string, string]>([
    ['at the end', '<p>https://e.x/a______</p>', writtenUrl, `<p>${url}______</p>`],
    ['with text after', '<p>https://e.x/a______ b</p>', `${writtenUrl} b`, `<p>${url}______ b</p>`],
    ['in a heading', '<h2>https://e.x/a______</h2>', `## ${writtenUrl}`, `<h2>${url}______</h2>`],
    ['in a table cell', cell('https://e.x/a______'), tableMarkdown(writtenUrl), cell(`${url}______`)],
  ])('after a bare URL, %s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });

  it('after a URL in a link label, which is not autolinked', () => {
    expectRoundTrip(
      '<p><a href="https://f.y">https://e.x/a______</a></p>',
      String.raw`[https://e.x/a\_\_\_\_\_\_](https://f.y)`,
    );
  });
});

describe('escapeSkippedUnderscores', () => {
  it.each<[string, string]>([
    [String.raw`\_(_x`, String.raw`\_(\_x`],
    [String.raw`a \_._._ b`, String.raw`a \_.\_._ b`],
    [String.raw`a_(_ b`, String.raw`a_(_ b`],
    [String.raw`x__y`, String.raw`x_\_y`],
    [String.raw`\\_x \_x`, String.raw`\\\_x \_x`],
    ['_x', '\\_x'],
    ['x._', 'x.\\_'],
    ['x_', 'x_'],
    ['_', '\\_'],
    ['a==_', String.raw`a\==\_`],
    [String.raw`a\==_`, String.raw`a\==\_`],
    ['a=_', String.raw`a=\_`],
    [String.raw`a \_😀_x`, String.raw`a \_😀\_x`],
    ['a _ ', String.raw`a \_ `],
    ['a _ b', 'a _ b'],
  ])('%s', (turndown, written) => {
    expect(escapeSkippedUnderscores(turndown)).toBe(written);
  });
});

describe('escapeUnderscoreRuns', () => {
  it.each<[string, string]>([
    [String.raw`\___\___`, String.raw`\_\_\_\_\_\_`],
    [String.raw`a_\_b \*_\_\*`, String.raw`a\_\_b \*\_\_\*`],
    // `\\` is a literal backslash: it ends a run, and the `_` after it is not escaped.
    [String.raw`\\__`, String.raw`\\__`],
    [String.raw`\_\\__`, String.raw`\_\\__`],
    [String.raw`\\\__`, String.raw`\\\_\_`],
    [String.raw`__\\\_`, String.raw`__\\\_`],
    [String.raw`_\*`, String.raw`_\*`],
  ])('%s', (turndown, written) => {
    expect(escapeUnderscoreRuns(turndown)).toBe(written);
  });
});
