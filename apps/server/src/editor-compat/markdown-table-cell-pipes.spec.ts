/**
 * CCC #1621 — every pipe in a table cell survives a Markdown round trip. Fork-owned; the rule wrapper is editor-ext
 * `ccc/markdown/table-cells.ts`.
 */
import { htmlToMarkdown } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

/** Each cell's type and its inline content: every text run with its marks and any link href, or a formula. */
const cells = (page: Json): string[] =>
  [...findAll(page, 'tableHeader'), ...findAll(page, 'tableCell')].map((cell) => {
    const runs = findAll(cell, 'paragraph').flatMap((p) => p.content ?? []);
    return `${cell.type} ${JSON.stringify(
      runs.map((run) => [
        run.type,
        run.text ?? run.attrs?.text,
        (run.marks ?? []).map((m) => `${m.type}:${(m.attrs?.href as string) ?? ''}`).sort(),
      ]),
    )}`;
  });

const table = (inner: string, head = 'h'): string =>
  `<table><tbody><tr><th><p>${head}</p></th><th><p>i</p></th></tr>` +
  `<tr><td><p>${inner}</p></td><td><p>z</p></td></tr></tbody></table>`;

const expectRoundTrip = (html: string): void => {
  const want = cells(htmlToJson(html) as Json);
  let current = htmlToJson(html) as Json;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const markdown = jsonToMarkdown(current);
    written.push(markdown);
    current = htmlToJson(md(markdown)) as Json;
    expect(cells(current)).toEqual(want);
  }
  expect(new Set(written).size).toBe(1);
};

const math = (formula: string): string => `<span data-type="mathInline" data-katex="true">${formula}</span>`;

describe('pipes in a table cell (CCC #1621)', () => {
  it.each<[string, string]>([
    ['one pipe', 'a|b'],
    ['two pipes', 'a||b'],
    ['three pipes', 'a|||b'],
    ['pipes between spaces', 'a || b'],
    ['a leading pipe', '|a'],
    ['a trailing pipe', 'a|'],
    ['two leading and two trailing', '||a||'],
    ['only a pipe', '|'],
    ['only two pipes', '||'],
    ['a literal backslash-pipe', 'a\\|b'],
    ['backslashes before two pipes', 'a\\\\||b'],
    ['bold', '<strong>a||b</strong>'],
    ['pipes between marks', '<strong>a|</strong>|<em>|b</em>'],
    ['inline code', '<code>a||b</code>'],
    ['inline code beside pipes', '||<code>x|y</code>||'],
    ['link text', '<a href="https://e.x">c||d</a>'],
    ['a formula', math('||x||')],
    ['a LaTeX norm formula', math('\\|x\\|')],
  ])('%s', (_name, inner) => {
    expectRoundTrip(table(inner));
  });

  it('a header cell', () => {
    expectRoundTrip(table('x', 'a||b'));
  });

  // The reader percent-encodes a destination's pipes, in a table or out of it.
  it('keeps both pipes of a link destination', () => {
    const markdown = jsonToMarkdown(htmlToJson(table('<a href="https://e.x/?q=a||b">c</a>')));
    expect(cells(htmlToJson(md(markdown)) as Json)).toContain(
      'tableCell [["text","c",["link:https://e.x/?q=a%7C%7Cb"]]]',
    );
  });

  it('escapes each pipe once', () => {
    expect(jsonToMarkdown(htmlToJson(table('a||b')))).toContain('| a\\|\\|b |');
  });

  it('keeps the stock cell padding', () => {
    expect(htmlToMarkdown(table('|'))).toContain('| \\|  | z   |');
  });

  it('a column span adds its own delimiters, unescaped', () => {
    const html =
      '<table><tbody><tr><th><p>h</p></th><th><p>i</p></th></tr>' +
      '<tr><td colspan="2"><p>a||b</p></td></tr></tbody></table>';
    expect(htmlToMarkdown(html)).toContain('| a\\|\\|b |     |');
  });

  // A code span has no escape of its own, and an even number of backslashes before a pipe cannot be written in a GFM
  // cell: the row splits. Pinned as it is.
  it('does not hold a backslash-pipe inside inline code', () => {
    const markdown = jsonToMarkdown(htmlToJson(table('<code>a\\|b</code>')));
    expect(markdown).toContain('| `a\\\\|b` | z   |');
    expect(cells(htmlToJson(md(markdown)) as Json)).toContain('tableCell [["text","`a\\\\",[]]]');
  });
});

describe('a table that is not written as GFM keeps its pipes as they are', () => {
  it('a one-cell table is written as its text', () => {
    expect(htmlToMarkdown('<table><tbody><tr><td><p>a||b</p></td></tr></tbody></table>')).toBe('a||b');
  });

  it('a table around a table is written as its cells', () => {
    const inner = '<table><tbody><tr><td>c</td><td>d</td></tr></tbody></table>';
    const markdown = htmlToMarkdown(`<table><tbody><tr><td><p>a||b</p>${inner}</td><td>e</td></tr></tbody></table>`);
    expect(markdown).toContain('a||b');
    expect(markdown).not.toContain('\\|');
  });

  it('a table kept as HTML', () => {
    const markdown = htmlToMarkdown(table('a||b</p><ul><li>x</li></ul><p>c'));
    expect(markdown).toContain('<p>a||b</p>');
  });
});
