/**
 * CCC #1709: a bullet or ordered list item whose first paragraph is written as nothing keeps the blocks after it in the
 * item. Fork-owned; the writer is editor-ext `ccc/markdown/task-item.ts` (`withEmptyFirstParagraph`), called from the
 * `orderedListItem` rule.
 *
 * Without a first line the next block sits on the marker's line (`- $$`), and CommonMark ends the item there: the block
 * reads back outside the list. The item's first line is an empty `<span></span>`; a to-do keeps its `<!---->` (#1600),
 * which at a plain item's start would open an HTML block and give the item no paragraph.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area. Run in CI via the `docmost-authz` job's jest glob
 * (`src/editor-compat`).
 */
import {
  htmlToJson,
  jsonToMarkdown,
} from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, doc, md, para, text } from './markdown-fixtures.testkit';

const math = (src: string): Json => ({ type: 'mathBlock', attrs: { text: src } });
const callout = (...content: Json[]): Json => ({ type: 'callout', attrs: { type: 'info' }, content });
const code = (src: string): Json => ({ type: 'codeBlock', attrs: { language: 'js' }, content: [text(src)] });
const quote = (...content: Json[]): Json => ({ type: 'blockquote', content });
const li = (...content: Json[]): Json => ({ type: 'listItem', content });
const bullet = (...items: Json[]): Json => ({ type: 'bulletList', content: items });
const ordered = (start: number, ...items: Json[]): Json => ({ type: 'orderedList', attrs: { start }, content: items });
const task = (checked: boolean, ...content: Json[]): Json => ({ type: 'taskItem', attrs: { checked }, content });
const tasks = (...items: Json[]): Json => ({ type: 'taskList', content: items });
const br: Json = { type: 'hardBreak' };
const empty: Json = { type: 'paragraph' };

/** The page without what the reader adds on its own: block ids and the zero indent. */
function shape(node: Json): Json {
  const attrs = Object.entries(node.attrs ?? {}).filter(([k, v]) => k !== 'id' && k !== 'indent' && v !== null);
  return {
    type: node.type,
    ...(attrs.length ? { attrs: Object.fromEntries(attrs) } : {}),
    ...(node.content ? { content: node.content.map(shape) } : {}),
    ...(node.marks ? { marks: node.marks } : {}),
    ...(node.text !== undefined ? { text: node.text } : {}),
  };
}
const read = (markdown: string): Json => shape(htmlToJson(md(markdown)) as Json);

/** The page exports as exactly `markdown`, which reads back as `back` (the page itself unless given) and exports the same. */
function roundTrips(page: Json, markdown: string, back: Json = page): void {
  expect(jsonToMarkdown(page)).toBe(markdown);
  const again = read(markdown);
  expect(again).toEqual(shape(back));
  expect(jsonToMarkdown(again)).toBe(markdown);
}

/** A fenced block reads back with the newline that ends its last line. */
const readCode = code('a\n  b\n');

/** [name, the block after the empty paragraph, its Markdown lines at column 0, the block as read back] */
const AFTER: [string, Json, string[], Json?][] = [
  ['block math', math('x'), ['$$', 'x', '$$']],
  ['a callout', callout(para(text('c'))), [':::info', 'c', ':::']],
  ['a code block', code('a\n  b'), ['```js', 'a', '  b', '```'], readCode],
  ['a blockquote', quote(para(text('c'))), ['> c']],
  ['a nested bullet list', bullet(li(para(text('c')))), ['- c']],
  ['a nested ordered list', ordered(1, li(para(text('c')))), ['1. c']],
  ['a nested task list', tasks(task(true, para(text('c')))), ['- [x] c']],
  ['a second paragraph', para(text('b')), ['b']],
];

/** [name, the list around one item, its marker] */
const LISTS: [string, (item: Json) => Json, string][] = [
  ['bullet', (item) => bullet(item), '- '],
  ['ordered', (item) => ordered(1, item), '1. '],
  ['ordered from 10', (item) => ordered(10, item), '10. '],
];

/** `- <span></span>`, a blank line, then `lines`, each line (a blank one too) under the marker's content column. */
const written = (marker: string, lines: string[]): string =>
  `${marker}<span></span>\n${['', ...lines].map((l) => ' '.repeat(marker.length) + l).join('\n')}`;

describe('a list item whose first paragraph is empty keeps what follows (#1709)', () => {
  it.each(AFTER.flatMap((c) => LISTS.map((l) => [c[0], l[0], c, l] as const)))(
    'keeps %s in the item (%s)',
    (_name, _list, [, block, lines, back = block], [, list, marker]) => {
      roundTrips(doc(list(li(empty, block))), written(marker, lines), doc(list(li(empty, back))));
    },
  );

  it('keeps several blocks after the empty paragraph, in order', () => {
    roundTrips(
      doc(bullet(li(empty, math('x'), para(text('b'))))),
      written('- ', ['$$', 'x', '$$', '', 'b']),
    );
  });

  it('an item later in the list, between two written items', () => {
    roundTrips(
      doc(ordered(1, li(para(text('a'))), li(empty, math('x')), li(para(text('c'))))),
      // The blank line after the formula is upstream's: a block's trailing newline, indented like every other line.
      `1. a\n${written('2. ', ['$$', 'x', '$$', ''])}\n3. c`,
    );
  });

  // The paragraph rule writes each of these as nothing, so the reader keeps an empty paragraph.
  it.each<[string, Json]>([
    ['a hard break', para(br)],
    ['a bold space', para(text(' ', [{ type: 'bold' }]))],
    ['inline code holding a space', para(text(' ', [{ type: 'code' }]))],
  ])('a first paragraph holding only %s before block math', (_name, first) => {
    roundTrips(doc(bullet(li(first, math('x')))), written('- ', ['$$', 'x', '$$']), doc(bullet(li(empty, math('x')))));
  });

  // Written `- ` (a marker and a space), a list's first empty item read back as a paragraph.
  it.each<[string, Json, string]>([
    ['first', bullet(li(empty), li(para(text('c')))), '- <span></span>\n- c'],
    ['first, ordered', ordered(1, li(empty), li(para(text('c')))), '1. <span></span>\n2. c'],
    ['between two items', bullet(li(para(text('a'))), li(empty), li(para(text('c')))), '- a\n- <span></span>\n- c'],
    ['alone', ordered(10, li(empty)), '10. <span></span>'],
  ])('an item holding only an empty paragraph is written `<span></span>` (%s)', (_name, list, markdown) => {
    roundTrips(doc(list), markdown);
  });

  it('an item whose first paragraph has text is written as before', () => {
    roundTrips(doc(bullet(li(para(text('a')), math('x')))), '- a\n  $$\n  x\n  $$');
  });

  it('HTML input: text before the first paragraph writes no `<span></span>`; whitespace before it is passed over', () => {
    expect(htmlToMarkdownReleasingDom('<ul><li>a<p></p><p>b</p></li></ul>')).not.toContain('<span></span>');
    expect(htmlToMarkdownReleasingDom('<ul><li>\n  <p></p><p>b</p></li></ul>')).toBe('- <span></span>\n  \n  b');
  });

  it('a to-do is written as before (#1600)', () => {
    roundTrips(doc(tasks(task(false, empty, math('x')))), '- [ ] <!---->\n\n  $$\n  x\n  $$');
    roundTrips(doc(tasks(task(false, para(text('p'))), task(false, empty), task(true, para(text('q'))))), '- [ ] p\n- [ ] <!---->\n- [x] q');
  });

  it('a to-do list inside a bullet item whose first paragraph is empty', () => {
    roundTrips(
      doc(bullet(li(empty, tasks(task(false, empty, math('x')))))),
      written('- ', ['- [ ] <!---->', '', '  $$', '  x', '  $$']),
    );
  });
});
