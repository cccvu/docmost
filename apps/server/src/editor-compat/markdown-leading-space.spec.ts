/**
 * CCC #1713: whitespace that starts a paragraph or a heading (a no-break space, an ideographic space) reads back as
 * written. Fork-owned; the writer is editor-ext `ccc/markdown/paragraph-markdown.ts`, with
 * `ccc/markdown/math-inline-source.ts` for a formula after it.
 *
 * The reader trims such a character at the page start, a callout's start, a heading's edges and a table cell's edges,
 * and a to-do marker followed by one (`- [ ] ` + U+00A0) is not a to-do. The writer gives it as a character reference
 * (`&#xA0;`), which no trim touches.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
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
  ])('inside the formula, %s', (_name, page, markdown, want) => {
    roundTrips(page, markdown, want);
  });
});
