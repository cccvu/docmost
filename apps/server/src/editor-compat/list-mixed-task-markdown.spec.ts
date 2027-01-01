/**
 * CCC #1710 — a Markdown list that mixes task items and plain items reads each item by its own kind. Fork-owned.
 *
 * The schema holds only one kind per list (a task list holds task items, a bullet or ordered list plain items), so the
 * reader writes each run of same-kind items as its own list (editor-ext `ccc/markdown/list-runs.ts`): no plain item
 * becomes an empty to-do, and an ordered run keeps its numbering. A list of one kind is one list; a numbered to-do list
 * is a task list without numbers.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import {
  htmlToJson,
  jsonToMarkdown,
} from '../collaboration/collaboration.util';
import { type Json, doc, md, para, text } from './markdown-fixtures.testkit';

const li = (...content: Json[]): Json => ({ type: 'listItem', content });
const bullet = (...items: Json[]): Json => ({
  type: 'bulletList',
  content: items,
});
const ordered = (start: number, ...items: Json[]): Json => ({
  type: 'orderedList',
  attrs: { start },
  content: items,
});
const task = (checked: boolean, ...content: Json[]): Json => ({
  type: 'taskItem',
  attrs: { checked },
  content,
});
const tasks = (...items: Json[]): Json => ({
  type: 'taskList',
  content: items,
});

/** The page without what the reader adds on its own: block ids, the zero indent. */
function shape(node: Json): Json {
  const attrs = Object.entries(node.attrs ?? {}).filter(
    ([k, v]) => k !== 'id' && k !== 'indent' && k !== 'open' && v !== null,
  );
  return {
    type: node.type,
    ...(attrs.length ? { attrs: Object.fromEntries(attrs) } : {}),
    ...(node.content ? { content: node.content.map(shape) } : {}),
    ...(node.marks ? { marks: node.marks } : {}),
    ...(node.text !== undefined ? { text: node.text } : {}),
  };
}
const read = (markdown: string): Json =>
  shape(htmlToJson(md(markdown)) as Json);

/** The page exports as exactly `markdown`, which reads back as the page and exports the same. */
function roundTrips(page: Json, markdown: string): void {
  expect(jsonToMarkdown(page)).toBe(markdown);
  const again = read(markdown);
  expect(again).toEqual(shape(page));
  expect(jsonToMarkdown(again)).toBe(markdown);
}

const p = (s: string) => para(text(s));
const UL = (body: string) => `<ul>\n${body}</ul>\n`;
const OL = (body: string, start?: number) =>
  `<ol${start === undefined ? '' : ` start="${start}"`}>\n${body}</ol>\n`;
const TASKS = (body: string) => `<ul data-type="taskList">\n${body}</ul>\n`;
const LI = (s: string) => `<li>${s}</li>\n`;
const TODO = (s: string, checked = false) =>
  `<li data-type="taskItem" data-checked="${checked}"><div><input ${checked ? 'checked="" ' : ''}disabled="" type="checkbox"> ${s}</div></li>\n`;

describe('a list mixing task and plain items reads each item by its own kind (#1710)', () => {
  // [name, Markdown, the reader's HTML, the page it reads as, that page's Markdown]
  const CASES: [string, string, string, Json, string][] = [
    [
      'a plain item, then a to-do',
      '- b\n- [ ] a',
      UL(LI('b')) + TASKS(TODO('a')),
      doc(bullet(li(p('b'))), tasks(task(false, p('a')))),
      '- b\n\n- [ ] a',
    ],
    [
      'a to-do, then a plain item',
      '- [ ] a\n- b',
      TASKS(TODO('a')) + UL(LI('b')),
      doc(tasks(task(false, p('a'))), bullet(li(p('b')))),
      '- [ ] a\n\n- b',
    ],
    [
      'alternating kinds',
      '- [ ] a\n- b\n- [x] c\n- d',
      TASKS(TODO('a')) + UL(LI('b')) + TASKS(TODO('c', true)) + UL(LI('d')),
      doc(tasks(task(false, p('a'))), bullet(li(p('b'))), tasks(task(true, p('c'))), bullet(li(p('d')))),
      '- [ ] a\n\n- b\n\n- [x] c\n\n- d',
    ],
    [
      'runs of each kind stay together',
      '- a\n- b\n- [ ] c\n- [x] d\n- e',
      UL(LI('a') + LI('b')) + TASKS(TODO('c') + TODO('d', true)) + UL(LI('e')),
      doc(bullet(li(p('a')), li(p('b'))), tasks(task(false, p('c')), task(true, p('d'))), bullet(li(p('e')))),
      '- a\n- b\n\n- [ ] c\n- [x] d\n\n- e',
    ],
    // GFM: `[ ]` with nothing after it is no task marker, so the item is plain text.
    [
      'a bare `[ ]` between two to-dos',
      '- [ ] p\n- [ ]\n- [x] q',
      TASKS(TODO('p')) + UL(LI('[ ]')) + TASKS(TODO('q', true)),
      doc(tasks(task(false, p('p'))), bullet(li(p('[ ]'))), tasks(task(true, p('q')))),
      '- [ ] p\n\n- \\[ \\]\n\n- [x] q',
    ],
    // An ordered run starts at its first item's number.
    [
      'a numbered to-do, then a numbered item',
      '1. [ ] a\n2. b',
      TASKS(TODO('a')) + OL(LI('b'), 2),
      doc(tasks(task(false, p('a'))), ordered(2, li(p('b')))),
      '- [ ] a\n\n2. b',
    ],
    [
      'a numbered to-do from 3, then a numbered item',
      '3. [ ] a\n4. b',
      TASKS(TODO('a')) + OL(LI('b'), 4),
      doc(tasks(task(false, p('a'))), ordered(4, li(p('b')))),
      '- [ ] a\n\n4. b',
    ],
    [
      'numbered items around a to-do',
      '1. a\n2. [x] b\n3. c\n4. d',
      OL(LI('a')) + TASKS(TODO('b', true)) + OL(LI('c') + LI('d'), 3),
      doc(ordered(1, li(p('a'))), tasks(task(true, p('b'))), ordered(3, li(p('c')), li(p('d')))),
      '1. a\n\n- [x] b\n\n3. c\n4. d',
    ],
    [
      'numbered from 0',
      '0. a\n1. [ ] b',
      OL(LI('a'), 0) + TASKS(TODO('b')),
      doc(ordered(0, li(p('a'))), tasks(task(false, p('b')))),
      '0. a\n\n- [ ] b',
    ],
    // A list of numbered to-dos has no ordered form: it is a task list, with no empty numbered item before it.
    [
      'numbered to-dos only',
      '1. [ ] a\n2. [x] b',
      TASKS(TODO('a') + TODO('b', true)),
      doc(tasks(task(false, p('a')), task(true, p('b')))),
      '- [ ] a\n- [x] b',
    ],
    [
      'a nested mixed list',
      '- a\n  - [ ] b\n  - c\n- [x] d',
      UL(`<li>a${TASKS(TODO('b')) + UL(LI('c'))}</li>\n`) + TASKS(TODO('d', true)),
      doc(bullet(li(p('a'), tasks(task(false, p('b'))), bullet(li(p('c'))))), tasks(task(true, p('d')))),
      '- a\n\n  - [ ] b\n\n  - c\n\n- [x] d',
    ],
    [
      'a loose mixed list',
      '- a\n\n- [ ] b\n\n- c',
      UL('<li><p>a</p>\n</li>\n') +
        TASKS('<li data-type="taskItem" data-checked="false"><div><p><input disabled="" type="checkbox"> b</p>\n</div></li>\n') +
        UL('<li><p>c</p>\n</li>\n'),
      doc(bullet(li(p('a'))), tasks(task(false, p('b'))), bullet(li(p('c')))),
      '- a\n\n- [ ] b\n\n- c',
    ],
  ];

  it.each(CASES)('%s: reads as runs', (_name, markdown, html) => {
    expect(md(markdown)).toBe(html);
  });

  it.each(CASES)('%s: no empty to-do, and a round trip keeps every item', (_name, markdown, _html, page, exported) => {
    expect(read(markdown)).toEqual(shape(page));
    roundTrips(page, exported);
  });

  it('a bare `[ ]` item is plain text (GFM)', () => {
    expect(md('- [ ]')).toBe(UL(LI('[ ]')));
    expect(md('- [ ]\n- [x]')).toBe(UL(LI('[ ]') + LI('[x]')));
  });
});

describe('a list of one kind is one list (#1710)', () => {
  it.each([
    ['- a\n- b', UL(LI('a') + LI('b'))],
    ['* a\n* b', UL(LI('a') + LI('b'))],
    ['1. a\n2. b', OL(LI('a') + LI('b'))],
    ['3. a\n4. b', OL(LI('a') + LI('b'), 3)],
    ['0. a', OL(LI('a'), 0)],
    ['- [ ] a\n- [x] b', TASKS(TODO('a') + TODO('b', true))],
    ['- a\n\n- b', UL('<li><p>a</p>\n</li>\n<li><p>b</p>\n</li>\n')],
    ['- a\n  1. b\n  2. c', UL(`<li>a${OL(LI('b') + LI('c'))}</li>\n`)],
    ['- [ ] a\n  - [x] b', TASKS(`<li data-type="taskItem" data-checked="false"><div><input disabled="" type="checkbox"> a${TASKS(TODO('b', true))}</div></li>\n`)],
  ])('%j', (markdown, html) => {
    expect(md(markdown)).toBe(html);
  });
});

// The schema has no numbered to-do and writes are checked against it, so only older stored content holds one. Each is
// written as a numbered item of its list, read back as one, and keeps its text (CCC #1799).
describe('a to-do inside an ordered list exports as a numbered item (#1799)', () => {
  // [name, the page, its Markdown, the page that reads back, that page's Markdown]
  const CASES: [string, Json, string, Json, string][] = [
    ['unchecked', doc(ordered(1, task(false, p('a')))), '1. a', doc(ordered(1, li(p('a')))), '1. a'],
    ['checked', doc(ordered(1, task(true, p('a')))), '1. a', doc(ordered(1, li(p('a')))), '1. a'],
    [
      'two paragraphs each',
      doc(ordered(1, task(false, p('a'), p('b')), task(true, p('c'), p('d')))),
      '1. a\n\n   b\n\n2. c\n\n   d',
      doc(ordered(1, li(p('a'), p('b')), li(p('c'), p('d')))),
      '1. a\n\n   b\n\n2. c\n\n   d',
    ],
    [
      'between plain items',
      doc(ordered(1, li(p('x')), task(true, p('y')), li(p('z')))),
      '1. x\n2. y\n\n3. z',
      doc(ordered(1, li(p('x')), li(p('y')), li(p('z')))),
      '1. x\n2. y\n3. z',
    ],
    [
      'an empty first paragraph',
      doc(ordered(1, task(false, { type: 'paragraph' }), task(true, p('b')))),
      '1. <span></span>\n2. b',
      doc(ordered(1, li({ type: 'paragraph' }), li(p('b')))),
      '1. <span></span>\n2. b',
    ],
    [
      'holding a nested list',
      doc(ordered(1, task(false, p('a'), bullet(li(p('b')))), li(p('c')))),
      '1. a\n\n   - b\n\n2. c',
      doc(ordered(1, li(p('a'), bullet(li(p('b')))), li(p('c')))),
      '1. a\n   - b\n2. c',
    ],
    // A four-digit number: the item's text starts right after the marker.
    ['from 1000', doc(ordered(1000, task(false, p('a')))), '1000. a', doc(ordered(1000, li(p('a')))), '1000. a'],
  ];

  it.each(CASES)('%s', (_name, page, markdown, readBack, again) => {
    expect(jsonToMarkdown(page)).toBe(markdown);
    expect(read(markdown)).toEqual(shape(readBack));
    expect(jsonToMarkdown(read(markdown))).toBe(again);
  });
});
