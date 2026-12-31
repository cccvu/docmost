/**
 * CCC #1713: whitespace that starts a paragraph or a heading (a no-break space, an ideographic space) reads back as
 * written, and the known limits of a trailing one. Fork-owned; the writer, and why, is editor-ext
 * `ccc/markdown/paragraph-markdown.ts` (`leadingSpaceReference`), with `ccc/markdown/math-inline-source.ts` for a
 * formula after it.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, doc, findAll, md, para, text } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;
const marksKey = (t: Json): string => (t.marks ?? []).map((m) => m.type).sort().join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);
/** Every node type but text in document order, with a formula's source and a to-do's state. */
const shape = (node: Json): string[] =>
  node.type === 'text'
    ? []
    : [
        [node.type, node.attrs?.text, node.attrs?.checked].filter((x) => x !== undefined).join(' '),
        ...(node.content ?? []).flatMap((child) => shape(child)),
      ];

/** `page` is written as `markdown`, and three round trips give `want` (the page unless given) and the same Markdown. */
const roundTrips = (page: Json, markdown: string, want: Json = page): void => {
  let current = page;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const out = jsonToMarkdown(current);
    written.push(out);
    current = read(out);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(written[0]).toBe(markdown);
  expect(new Set(written.slice(1)).size).toBe(1);
};

const NBSP = '\u00A0';
const bold = [{ type: 'bold' }];
const br: Json = { type: 'hardBreak' };
const inline = (src: string): Json => ({ type: 'mathInline', attrs: { text: src } });
const heading = (...content: Json[]): Json => ({ type: 'heading', attrs: { level: 2 }, content });
const callout = (...content: Json[]): Json => ({ type: 'callout', attrs: { type: 'info' }, content });
const bullet = (...content: Json[]): Json => ({ type: 'bulletList', content: [{ type: 'listItem', content }] });
const todo = (...content: Json[]): Json => ({
  type: 'taskList',
  content: [{ type: 'taskItem', attrs: { checked: false }, content }],
});
const cell = (type: string, ...content: Json[]): Json => ({ type, content });
const table = (head: Json, body: Json): Json => ({
  type: 'table',
  content: [
    { type: 'tableRow', content: [cell('tableHeader', head)] },
    { type: 'tableRow', content: [cell('tableCell', body)] },
  ],
});

describe('a leading no-break space is written as a character reference (#1713)', () => {
  it.each<[string, Json, string]>([
    ['at the page start', doc(para(text(`${NBSP}a`))), '&#xA0;a'],
    ['in a later paragraph', doc(para(text('x')), para(text(`${NBSP}a`))), 'x\n\n&#xA0;a'],
    ['in a heading', doc(heading(text(`${NBSP}a`))), '## &#xA0;a'],
    ['in a list item', doc(bullet(para(text(`${NBSP}a`)))), '- &#xA0;a'],
    ['in a to-do, which stays a to-do', doc(todo(para(text(`${NBSP}a`)))), '- [ ] &#xA0;a'],
    ['at a callout start', doc(callout(para(text(`${NBSP}a`)))), ':::info\n&#xA0;a\n:::'],
    ['in a table cell', doc(table(para(text('h')), para(text(`${NBSP}a`)))), '| h   |\n| --- |\n| &#xA0;a |'],
    ['only the first of two', doc(para(text(`${NBSP}${NBSP}a`))), `&#xA0;${NBSP}a`],
    ['an ideographic space', doc(para(text('\u3000a'))), '&#x3000;a'],
    ['an em space in a heading', doc(heading(text('\u2003a'))), '## &#x2003;a'],
  ])('%s', (_name, page, markdown) => {
    roundTrips(page, markdown);
  });

  // The reader keeps it after a hard break: no reference is written there.
  it('after a hard break it is written as it is', () => {
    roundTrips(doc(para(text('a'), br, text(`${NBSP}b`))), `a  \n${NBSP}b`);
  });

  // Turndown writes a mark's edge whitespace outside its delimiter, here as anywhere in a paragraph.
  it('at the start of bold text it goes before the delimiter and reads back unmarked', () => {
    roundTrips(doc(para(text(`${NBSP}a`, bold))), '&#xA0;**a**', doc(para(text(NBSP), text('a', bold))));
  });
});

describe('a leading no-break space before a formula keeps the formula (#1713)', () => {
  // The reader opens a formula only at a token start or after an ASCII space, so the `<!---->` after the no-break
  // space is needed; the character reference keeps that `<!---->` off the line start, where it would open an HTML block.
  it.each<[string, Json, string]>([
    ['as text at the page start', doc(para(text(NBSP), inline('x'), text(' b'))), '&#xA0;<!---->$x$ b'],
    ['as text in a to-do', doc(todo(para(text(NBSP), inline('x'), text(' tail')))), '- [ ] &#xA0;<!---->$x$ tail'],
    ['as text at a callout start', doc(callout(para(text(NBSP), inline('x'), text(' b')))), ':::info\n&#xA0;<!---->$x$ b\n:::'],
    ['as text in a heading', doc(heading(text(NBSP), inline('x'))), '## &#xA0;<!---->$x$'],
  ])('%s', (_name, page, markdown) => {
    roundTrips(page, markdown);
  });

  // Turndown writes the formula's own leading whitespace outside its `$`: it reads back as text before the formula.
  it.each<[string, Json, string, Json]>([
    ['in a to-do', doc(todo(para(inline(`${NBSP}x`), text(' tail')))), '- [ ] &#xA0;<!---->$x$ tail', doc(todo(para(text(NBSP), inline('x'), text(' tail'))))],
    ['at the page start', doc(para(inline(`${NBSP}x`), text(' b'))), '&#xA0;<!---->$x$ b', doc(para(text(NBSP), inline('x'), text(' b')))],
    ['in a heading', doc(heading(inline(`${NBSP}x`), text(' b'))), '## &#xA0;<!---->$x$ b', doc(heading(text(NBSP), inline('x'), text(' b')))],
  ])('inside the formula, %s', (_name, page, markdown, want) => {
    roundTrips(page, markdown, want);
  });
});

describe('known limitation: a trailing no-break space (#1713)', () => {
  // Only a leading one is written as a reference. A trailing one is dropped where the block ends its page, a callout
  // or a table cell, and the reader trims it at a heading's end and moves it out of a list item.
  it.each<[string, Json, string, Json]>([
    ['the last paragraph of the page', doc(para(text(`a${NBSP}`))), 'a', doc(para(text('a')))],
    ['a paragraph before another, kept', doc(para(text(`a${NBSP}`)), para(text('b'))), `a${NBSP}\n\nb`, doc(para(text(`a${NBSP}`)), para(text('b')))],
    ['a heading', doc(heading(text(`a${NBSP}`)), para(text('b'))), `## a${NBSP}\n\nb`, doc(heading(text('a')), para(text('b')))],
    ['the last paragraph of a callout', doc(callout(para(text(`a${NBSP}`))), para(text('b'))), ':::info\na\n:::\n\nb', doc(callout(para(text('a'))), para(text('b')))],
    ['a table cell', doc(table(para(text('h')), para(text(`a${NBSP}`)))), '| h   |\n| --- |\n| a   |', doc(table(para(text('h')), para(text('a'))))],
    [
      'a list item before a paragraph: it reads back as a paragraph of its own after the list',
      doc(bullet(para(text(`a${NBSP}`))), para(text('b'))),
      `- a${NBSP}\n\nb`,
      doc(bullet(para(text('a'))), para(text(NBSP)), para(text('b'))),
    ],
  ])('%s', (_name, page, markdown, want) => {
    const out = jsonToMarkdown(page);
    expect(out).toBe(markdown);
    expect(shape(read(out))).toEqual(shape(want));
    expect(runs(read(out))).toEqual(runs(want));
  });
});

describe('direct HTML: a formula after a no-break space at the start of a block that is not a paragraph or heading (#1713)', () => {
  // Only the paragraph and heading rules write the leading space as `&#xA0;`, so elsewhere the reader may trim the space
  // (at the page start, in a callout or a table cell) or keep it (it opens a formula after one but not after two). The
  // separator there is `<span></span>`: a `<!---->` at a line start opens an HTML block, the rest of the line read as
  // raw HTML. Where the reader trims the space, the formula still reads back but the space does not.
  const m = (src: string): string => `<span data-type="mathInline" data-katex="true">${src}</span>`;
  const CODE = '<img src=x onerror=alert(1)>';
  const line = `${m(`${NBSP}x`)} b <code>&lt;img src=x onerror=alert(1)&gt;</code>`;
  const tail = `$x$ b \`${CODE}\``;
  const span = `<span></span>${tail}`;
  it.each<[string, string, string]>([
    ['a bare callout div', `<div data-type="callout" data-callout-type="info">${line}</div>`, `:::info\n${span}\n:::`],
    ['a bare div', `<div>${line}</div>`, `${NBSP}${span}`],
    ['the bare root', line, `${NBSP}${span}`],
    ['a bare table cell', `<table><tbody><tr><th>h</th></tr><tr><td>${line}</td></tr></tbody></table>`, `| h   |\n| --- |\n| ${span} |`],
    ['a bare list item', `<ul><li>${line}</li></ul>`, `- ${NBSP}${span}`],
    ['a bare blockquote', `<blockquote>${line}</blockquote>`, `> ${NBSP}${span}`],
  ])('%s', (_name, html, markdown) => {
    const out = htmlToMarkdownReleasingDom(html);
    expect(out).toBe(markdown);
    expect(out).not.toMatch(/^\s*<!---->/m);
    expect(md(out)).not.toMatch(/<img/i);
    const page = read(out);
    expect(findAll(page, 'image')).toHaveLength(0);
    const code = findAll(page, 'text').filter((t) => (t.marks ?? []).some((mark) => mark.type === 'code'));
    expect(code.map((t) => t.text)).toEqual([CODE]);
    expect(findAll(page, 'mathInline').map((n) => n.attrs?.text)).toEqual(['x']);
  });

  // The same holds when the no-break space is a leaf of its own before the formula (text, or a formula of only it),
  // after a hard break that starts the block, in a block after another (where the reader keeps the spaces), and whether
  // or not the formula's own text starts with one too; a non-blank leaf anywhere before it in the block keeps `<!---->`.
  const rest = ` b <code>&lt;img src=x onerror=alert(1)&gt;</code>`;
  const div = (html: string): string => `<div data-type="callout" data-callout-type="info">${html}</div>`;
  it.each<[string, string, string]>([
    ['text, at a bare callout div start', div(`${NBSP}${m('x')}${rest}`), `:::info\n${span}\n:::`],
    ['text, at the bare root', `${NBSP}${m('x')}${rest}`, `${NBSP}${span}`],
    ['a blank formula, at a bare callout div start', div(`${m(NBSP)}${m('x')}${rest}`), `:::info\n${span}\n:::`],
    ['a blank formula, at the bare root', `${m(NBSP)}${m('x')}${rest}`, `${NBSP}${span}`],
    ['text, before a leading-space formula at a bare callout div start', div(`${NBSP}${m(`${NBSP}x`)}${rest}`), `:::info\n${span}\n:::`],
    ['text, before a leading-space formula at the bare root', `${NBSP}${m(`${NBSP}x`)}${rest}`, `${NBSP}${NBSP}${span}`],
    ['a blank formula, before a leading-space formula at a bare callout div start', div(`${m(NBSP)}${m(`${NBSP}x`)}${rest}`), `:::info\n${span}\n:::`],
    ['a blank formula, before a leading-space formula at the bare root', `${m(NBSP)}${m(`${NBSP}x`)}${rest}`, `${NBSP}${NBSP}${span}`],
    ['a hard break, then text, at a bare callout div start', div(`<br>${NBSP}${m('x')}${rest}`), `:::info\n${span}\n:::`],
    ['a hard break, then text, at the bare root', `<br>${NBSP}${m('x')}${rest}`, `  \n${NBSP}${span}`],
    ['a hard break, before a leading-space formula at a bare callout div start', div(`<br>${m(`${NBSP}x`)}${rest}`), `:::info\n${span}\n:::`],
    ['text, before a leading-space formula in a bare div after a paragraph', `<p>p</p><div>${NBSP}${m(`${NBSP}x`)}${rest}</div>`, `p\n\n${NBSP}${NBSP}${span}`],
    ['a blank formula, before a leading-space formula in a bare div after a paragraph', `<p>p</p><div>${m(NBSP)}${m(`${NBSP}x`)}${rest}</div>`, `p\n\n${NBSP}${NBSP}${span}`],
    ['text, before a leading-space formula in a bare list item after a paragraph', `<p>p</p><ul><li>${NBSP}${m(`${NBSP}x`)}${rest}</li></ul>`, `p\n\n- ${NBSP}${NBSP}${span}`],
    ['text, before a leading-space formula in a bare blockquote after a paragraph', `<p>p</p><blockquote>${NBSP}${m(`${NBSP}x`)}${rest}</blockquote>`, `p\n\n> ${NBSP}${NBSP}${span}`],
    ['a hard break and two spaces, in a bare div after a paragraph', `<p>p</p><div><br>${NBSP}${NBSP}${m('x')}${rest}</div>`, `p\n\n  \n${NBSP}${NBSP}${span}`],
    ['a formula with two leading spaces, in a bare div after a paragraph', `<p>p</p><div>${m(`${NBSP}${NBSP}x`)}${rest}</div>`, `p\n\n${NBSP}${NBSP}${span}`],
    ['control: text before a blank formula, in a bare callout div', div(`a${m(NBSP)}${m('x')}${rest}`), `:::info\na${NBSP}<!---->${tail}\n:::`],
    ['control: text before a blank formula, at the bare root', `a${m(NBSP)}${m('x')}${rest}`, `a${NBSP}<!---->${tail}`],
    ['control: text before a blank mark, at the bare root', `a<em>${NBSP}</em>${m('x')}${rest}`, `a${NBSP}<!---->${tail}`],
  ])('a separate leaf: %s', (_name, html, markdown) => {
    const out = htmlToMarkdownReleasingDom(html);
    expect(out).toBe(markdown);
    expect(out).not.toMatch(/^\s*<!---->/m);
    expect(md(out)).not.toMatch(/<img/i);
    const page = read(out);
    expect(findAll(page, 'image')).toHaveLength(0);
    const code = findAll(page, 'text').filter((t) => (t.marks ?? []).some((mark) => mark.type === 'code'));
    expect(code.map((t) => t.text)).toEqual([CODE]);
    expect(findAll(page, 'mathInline').map((n) => n.attrs?.text)).toEqual(['x']);
  });

  // A hard break after text continues the paragraph, where the reader keeps the no-break spaces: without the separator
  // the formula would read back as text.
  it('control: after text and a hard break the separator stays', () => {
    const out = htmlToMarkdownReleasingDom(`a<br>${NBSP}${NBSP}${m('x')}${rest}`);
    expect(out).toBe(`a  \n${NBSP}${NBSP}<!---->${tail}`);
    expect(findAll(read(out), 'mathInline').map((n) => n.attrs?.text)).toEqual(['x']);
  });

  it('an image, then a no-break space, before a leading-space formula in a bare div after a paragraph', () => {
    const out = htmlToMarkdownReleasingDom(`<p>p</p><div><img src="a.png">${NBSP}${m(`${NBSP}x`)}${rest}</div>`);
    expect(out).toBe(`p\n\n![](a.png)${NBSP}${NBSP}${span}`);
    expect(findAll(read(out), 'mathInline').map((n) => n.attrs?.text)).toEqual(['x']);
  });

  it('control: in a paragraph the separator stays, after the reference', () => {
    const out = htmlToMarkdownReleasingDom(`<p>${line}</p>`);
    expect(out).toBe(`&#xA0;<!---->${tail}`);
    expect(findAll(read(out), 'mathInline').map((n) => n.attrs?.text)).toEqual(['x']);
  });
});
