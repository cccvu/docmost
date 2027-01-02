/**
 * CCC #1550: a block inside an ordered-list item or a task item survives a Markdown round trip. Fork-owned.
 *
 * A continuation line of a list item must be indented to the marker's content column (`1. ` is 3, `10. ` is 4), and
 * TaskItem reads its content from the first `<div>`, so the reader wraps a task item's content in one of its own.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import {
  htmlToJson,
  jsonToMarkdown,
} from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, doc, findAll, md, para, text } from './markdown-fixtures.testkit';
import { noStrayComment } from './markdown-round-trip.testkit';

const math = (src: string): Json => ({
  type: 'mathBlock',
  attrs: { text: src },
});
const callout = (...content: Json[]): Json => ({
  type: 'callout',
  attrs: { type: 'info' },
  content,
});
const code = (src: string): Json => ({
  type: 'codeBlock',
  attrs: { language: 'js' },
  content: [text(src)],
});
const quote = (...content: Json[]): Json => ({ type: 'blockquote', content });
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
const toggle = (title: string, ...content: Json[]): Json => ({
  type: 'details',
  content: [
    { type: 'detailsSummary', content: [text(title)] },
    { type: 'detailsContent', content },
  ],
});

/** The page without what the reader adds on its own: block ids, the zero indent, a toggle's closed state. */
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

/** The page exports as exactly `markdown`, which reads back as `back` (the page itself unless given) and exports the same. */
function roundTrips(page: Json, markdown: string, back: Json = page): void {
  expect(jsonToMarkdown(page)).toBe(markdown);
  const again = read(markdown);
  expect(again).toEqual(shape(back));
  expect(jsonToMarkdown(again)).toBe(markdown);
}

/** A fenced block reads back with the newline that ends its last line. */
const readCode = code('a\n  b\n');

/** [name, the block, its Markdown lines at column 0, the block as read back] */
const BLOCKS: [string, Json, string[], Json?][] = [
  ['block math', math('x^2'), ['$$', 'x^2', '$$']],
  [
    'block math over several lines',
    math('a % c\n  b\n\nd'),
    ['$$', 'a % c', '  b', '', 'd', '$$'],
  ],
  ['a callout', callout(para(text('c'))), ['', ':::info', 'c', ':::']],
  ['a code block', code('a\n  b'), ['', '```js', 'a', '  b', '```'], readCode],
  ['a code block with an empty line', code('a\n\nb'), ['', '```js', 'a', '', 'b', '```'], code('a\n\nb\n')],
  ['a blockquote', quote(para(text('c'))), ['', '> c']],
  ['a nested bullet list', bullet(li(para(text('c')))), ['- c']],
  ['a nested ordered list', ordered(1, li(para(text('c')))), ['1. c']],
  ['a nested task list', tasks(task(true, para(text('c')))), ['- [x] c']],
];

describe('a block inside an ordered-list item (#1550)', () => {
  const indented = (lines: string[], width: number): string =>
    lines.map((l) => (l === '' ? l : ' '.repeat(width) + l)).join('\n'); // an empty line stays empty (#1714)

  it.each(BLOCKS)(
    'under marker `1. `, %s stays in the item',
    (_name, block, lines, back = block) => {
      roundTrips(
        doc(ordered(1, li(para(text('t')), block))),
        `1. t\n${indented(lines, 3)}`,
        doc(ordered(1, li(para(text('t')), back))),
      );
    },
  );

  it.each(BLOCKS)(
    'under marker `10. `, %s stays in the item',
    (_name, block, lines, back = block) => {
      roundTrips(
        doc(ordered(9, li(para(text('a'))), li(para(text('t')), block))),
        `9. a\n10. t\n${indented(lines, 4)}`,
        doc(ordered(9, li(para(text('a'))), li(para(text('t')), back))),
      );
    },
  );

  it('the item after one that ends in a block stays in the list', () => {
    const page = doc(
      ordered(1, li(para(text('t')), math('x')), li(para(text('u')))),
    );
    roundTrips(page, '1. t\n   $$\n   x\n   $$\n\n2. u');
  });

  it('a bullet item keeps the 2-space indent', () => {
    roundTrips(
      doc(bullet(li(para(text('t')), math('x')))),
      '- t\n  $$\n  x\n  $$',
    );
  });
});

describe('a block inside a task item (#1550)', () => {
  // [name, the block, the Markdown after the item's text, the block as read back]
  const CASES: [string, Json, string, Json?][] = [
    ['block math', math('x^2'), '\n\n  $$\n  x^2\n  $$'],
    ['a callout', callout(para(text('c'))), '\n\n  :::info\n  c\n  :::'],
    // Blocks holding a <div> deeper down.
    [
      'block math in a nested bullet list',
      bullet(li(para(text('c')), math('x'))),
      '\n  - c\n    $$\n    x\n    $$',
    ],
    [
      'block math in a nested ordered list',
      ordered(1, li(para(text('c')), math('x'))),
      '\n  1. c\n     $$\n     x\n     $$',
    ],
    [
      'a callout in a blockquote',
      quote(callout(para(text('c')))),
      '\n\n  > :::info\n  > c\n  > :::',
    ],
    [
      'block math in a toggle',
      toggle('s', math('x')),
      '\n\n  <details>\n  <summary>s</summary>\n\n  $$\n  x\n  $$\n\n  </details>',
    ],
    // Blocks with no <div> of their own.
    [
      'a code block',
      code('a\n  b'),
      '\n\n  ```js\n  a\n    b\n  ```',
      readCode,
    ],
    ['a blockquote', quote(para(text('c'))), '\n\n  > c'],
  ];
  const STATES = [
    ['unchecked', false, '[ ]'],
    ['checked', true, '[x]'],
  ] as const;

  it.each(CASES.flatMap((c) => STATES.map((s) => [c[0], s[0], c, s] as const)))(
    'keeps the item text beside %s (%s)',
    (_name, _state, [, block, rest, back = block], [, checked, box]) => {
      roundTrips(
        doc(tasks(task(checked, para(text('t')), block))),
        `- ${box} t${rest}`,
        doc(tasks(task(checked, para(text('t')), back))),
      );
    },
  );

  it.each([
    ['block math', '$$\n  x\n  $$', math('x')],
    ['a callout', ':::info\n  c\n  :::', callout(para(text('c')))],
  ])(
    'hand-written `- [ ] t` keeps its text beside %s',
    (_name, source, block) => {
      expect(read(`- [ ] t\n\n  ${source}`)).toEqual(
        shape(doc(tasks(task(false, para(text('t')), block)))),
      );
    },
  );

  it('a raw <div> in a task item does not replace the item text', () => {
    expect(read('- [ ] t\n\n  <div>d</div>')).toEqual(
      shape(doc(tasks(task(false, para(text('t')), para(text('d')))))),
    );
  });

  it('a nested task list keeps each item text and checked state', () => {
    const page = doc(
      tasks(
        task(
          false,
          para(text('p')),
          tasks(
            task(true, para(text('c'))),
            task(false, para(text('d')), math('x')),
          ),
        ),
        task(true, para(text('q'))),
      ),
    );
    roundTrips(
      page,
      '- [ ] p\n  - [x] c\n  - [ ] d\n\n    $$\n    x\n    $$\n- [x] q',
    );
  });
});

const br: Json = { type: 'hardBreak' };
/** An empty paragraph as the reader builds it (`para()` carries `content: []`). */
const empty: Json = { type: 'paragraph' };

describe('a list item with several paragraphs (#1600)', () => {
  it.each<[string, Json, string]>([
    ['a bullet item, two paragraphs', bullet(li(para(text('a')), para(text('b')))), '- a\n\n  b'],
    [
      'an ordered item, two paragraphs, then the next item',
      ordered(1, li(para(text('a')), para(text('b'))), li(para(text('c')))),
      '1. a\n\n   b\n\n2. c',
    ],
    [
      'under marker `10. `',
      ordered(9, li(para(text('x'))), li(para(text('a')), para(text('b')))),
      '9. x\n10. a\n\n    b',
    ],
    [
      'three paragraphs',
      bullet(li(para(text('a')), para(text('b')), para(text('c')))),
      '- a\n\n  b\n\n  c',
    ],
    [
      'a paragraph after block math',
      bullet(li(para(text('a')), math('x'), para(text('b')))),
      '- a\n  $$\n  x\n  $$\n\n  b',
    ],
    [
      'a paragraph before a nested list',
      bullet(li(para(text('a')), para(text('b')), bullet(li(para(text('c')))))),
      '- a\n\n  b\n\n  - c',
    ],
    [
      'an empty line two levels deep',
      ordered(1, li(para(text('a')), bullet(li(para(text('b')), para(text('c')))))),
      '1. a\n   - b\n\n     c',
    ],
  ])('%s', (_name, list, markdown) => {
    roundTrips(doc(list), markdown);
  });

  it.each<[string, Json, string]>([
    ['a leading break', para(br, text('b')), '- a\n\n  <br>b'],
    ['a middle break', para(text('b'), br, text('c')), '- a\n\n  b  \n  c'],
    ['a trailing break', para(text('b'), br), '- a\n\n  b<br>'],
  ])('a later paragraph keeps %s', (_name, later, markdown) => {
    roundTrips(doc(bullet(li(para(text('a')), later))), markdown);
  });
});

describe('a nested list starting at a number other than 1 (#1798)', () => {
  const item = (t: string, ...rest: Json[]): Json => li(para(text(t)), ...rest);
  const todo = (t: string, ...rest: Json[]): Json => task(false, para(text(t)), ...rest);
  const seven = ordered(7, item('b'), item('c'));
  const only = ordered(7, item('b'));
  const image: Json = { type: 'image', attrs: { src: '/api/files/a/x.png' } };
  const video: Json = { type: 'video', attrs: { src: '/api/files/a/x.mp4' } };
  const heading: Json = { type: 'heading', attrs: { level: 2 }, content: [text('h')] };
  const rule: Json = { type: 'horizontalRule' };
  /** The page round-trips, and no comment is left on it. */
  const keeps = (list: Json, markdown: string): void => {
    roundTrips(doc(list), markdown);
    noStrayComment(markdown);
  };

  it.each<[string, Json, string]>([
    [
      'between items of its parent, keeping both numberings (#1747)',
      ordered(3, item('a', seven), item('d')),
      '3. a\n   <!---->\n   7. b\n   8. c\n4. d',
    ],
    [
      'in a bullet item',
      bullet(item('a', seven), item('d')),
      '- a\n  <!---->\n  7. b\n  8. c\n- d',
    ],
    ['from 0', bullet(item('a', ordered(0, item('b')))), '- a\n  <!---->\n  0. b'],
    [
      'after a first paragraph ending in a hard break',
      bullet(li(para(text('a'), br), ordered(7, item('b')))),
      '- a<br>\n  <!---->\n  7. b',
    ],
    [
      'three levels deep, each from a number other than 1',
      ordered(3, item('a', ordered(5, item('b', ordered(7, item('c'))), item('d'))), item('e')),
      '3. a\n   <!---->\n   5. b\n      <!---->\n      7. c\n   6. d\n4. e',
    ],
  ])('%s', (_name, list, markdown) => {
    keeps(list, markdown);
    // A tight list: the reader wraps no item in a paragraph.
    expect(md(markdown)).not.toContain('<p>');
  });

  it.each<[string, Json, string]>([
    [
      'in a to-do',
      tasks(todo('t', seven), todo('u')),
      '- [ ] t\n  <!---->\n  7. b\n  8. c\n- [ ] u',
    ],
    [
      'in a to-do inside a bullet item',
      bullet(item('a', tasks(todo('t', seven))), item('d')),
      '- a\n  - [ ] t\n    <!---->\n    7. b\n    8. c\n- d',
    ],
    [
      'in a to-do inside an ordered item',
      ordered(3, item('a', tasks(todo('t', seven))), item('d')),
      '3. a\n   - [ ] t\n     <!---->\n     7. b\n     8. c\n4. d',
    ],
    [
      'after a second paragraph of a to-do',
      tasks(todo('a', para(text('p')), ordered(7, item('b')))),
      '- [ ] a\n\n  p\n  <!---->\n  7. b',
    ],
    [
      'in a callout in a to-do',
      tasks(todo('t', callout(para(text('c')), only))),
      '- [ ] t\n\n  :::info\n  c\n  <!---->\n  7. b\n  :::',
    ],
    [
      'in a toggle in a to-do',
      tasks(todo('t', toggle('s', para(text('c')), only))),
      '- [ ] t\n\n  <details>\n  <summary>s</summary>\n\n  c\n  <!---->\n  7. b\n\n  </details>',
    ],
    [
      'in a callout in a toggle in a to-do',
      tasks(todo('t', toggle('s', callout(para(text('c')), only)))),
      '- [ ] t\n\n  <details>\n  <summary>s</summary>\n\n  :::info\n  c\n  <!---->\n  7. b\n  :::\n\n  </details>',
    ],
    [
      'after a list from 1 in a to-do, which stays a list of its own',
      tasks(todo('a', ordered(1, item('u')), ordered(7, item('b')))),
      '- [ ] a\n  1. u\n  <!---->\n  7. b',
    ],
    [
      'after an empty first paragraph and a second one in a to-do',
      tasks(task(false, empty, para(text('p')), ordered(7, item('b')))),
      '- [ ] <!---->\n\n  p\n  <!---->\n  7. b',
    ],
    [
      'with items of several paragraphs in a to-do',
      tasks(todo('a', ordered(7, item('b', para(text('p'))), item('c')))),
      '- [ ] a\n  <!---->\n  7. b\n\n     p\n  8. c',
    ],
  ])('%s', (_name, list, markdown) => {
    keeps(list, markdown);
  });

  // Media does not read back as written here (a video is a link, an image gains an empty paragraph before it), so the
  // list is held to reading as it does after the same item without it.
  it.each<[string, (...blocks: Json[]) => Json, string]>([
    ['an image', (...b) => bullet(item('a', ...b)), '- a![](/api/files/a/x.png)\n  <!---->\n  7. b'],
    ['a video', (...b) => bullet(item('a', ...b)), '- a[x.mp4](/api/files/a/x.mp4)\n  <!---->\n  7. b'],
    [
      'an image under an empty first paragraph',
      (...b) => bullet(li(empty, ...b)),
      '- <span></span>\n\n  ![](/api/files/a/x.png)\n  <!---->\n  7. b',
    ],
    ['an image in a to-do', (...b) => tasks(todo('a', ...b)), '- [ ] a\n\n  ![](/api/files/a/x.png)\n  <!---->\n  7. b'],
  ])('keeps the list after %s', (name, wrap, markdown) => {
    const media = name.includes('video') ? video : image;
    expect(jsonToMarkdown(doc(wrap(media, only)))).toBe(markdown);
    noStrayComment(markdown);
    const alone = read(jsonToMarkdown(doc(wrap(media))));
    alone.content![0].content![0].content!.push(shape(only));
    expect(read(markdown)).toEqual(alone);
  });

  // After a block that ends itself, a to-do's list needs no comment.
  it.each<[string, Json, string, Json?]>([
    ['block math', math('x'), '$$\n  x\n  $$'],
    ['a code block', code('a'), '```js\n  a\n  ```', code('a\n')],
    ['a blockquote', quote(para(text('q'))), '> q'],
    ['a callout', callout(para(text('c'))), ':::info\n  c\n  :::'],
    ['a heading', heading, '## h'],
    ['a rule', rule, '---'],
    ['a bullet list', bullet(item('u')), '- u'],
    ['a task list', tasks(todo('u')), '- [ ] u'],
  ])('adds no comment after %s in a to-do', (_name, block, lines, back = block) => {
    const markdown = jsonToMarkdown(doc(tasks(todo('a', block, only))));
    expect(markdown).toBe(`- [ ] a\n${/^[-]( |$)/.test(lines) ? '' : '\n'}  ${lines}\n  7. b`);
    expect(read(markdown)).toEqual(shape(doc(tasks(todo('a', back, only)))));
  });

  // A list that already reads back is written as before, with no comment line.
  it.each<[string, Json, string]>([
    ['from 1', ordered(3, item('a', ordered(1, item('b'))), item('d')), '3. a\n   1. b\n4. d'],
    ['from 1, in a to-do', tasks(todo('t', ordered(1, item('b')))), '- [ ] t\n  1. b'],
    [
      'after a second paragraph of a plain item',
      bullet(item('a', para(text('p')), ordered(7, item('b')))),
      '- a\n\n  p\n\n  7. b',
    ],
    [
      'after an empty first paragraph of a plain item',
      bullet(li(empty, ordered(7, item('b')))),
      '- <span></span>\n\n  7. b',
    ],
    [
      'after an empty first paragraph of a to-do',
      tasks(task(false, empty, ordered(7, item('b')))),
      '- [ ] <!---->\n\n  7. b',
    ],
    [
      'after a toggle in a to-do',
      tasks(todo('t', toggle('s', para(text('d'))), ordered(7, item('b')))),
      '- [ ] t\n\n  <details>\n  <summary>s</summary>\n\n  d\n\n  </details>\n\n  7. b',
    ],
    [
      'as the first block of a quote in an item',
      bullet(item('a', quote(ordered(7, item('b'))))),
      '- a\n\n  > 7. b',
    ],
    [
      'before a later paragraph of a plain item',
      bullet(item('a', ordered(7, item('b')), para(text('c')))),
      '- a\n\n  7. b\n\n  c',
    ],
    [
      'in a callout in a plain item',
      bullet(item('a', callout(para(text('c')), ordered(7, item('b'))))),
      '- a\n\n  :::info\n  c\n\n  7. b\n  :::',
    ],
  ])('adds no comment %s', (_name, list, markdown) => {
    keeps(list, markdown);
  });

  // The empty paragraph is not read back; the blank line that ends the toggle's HTML must stay.
  it('keeps a toggle closed off from the comment after an empty paragraph in a to-do', () => {
    const blocks = [toggle('s', para(text('d'))), ordered(7, item('b'))];
    const markdown = jsonToMarkdown(doc(tasks(todo('t', blocks[0], empty, blocks[1]))));
    expect(markdown).toContain('</details>\n\n  <!---->\n  7. b');
    expect(read(markdown)).toEqual(shape(doc(tasks(todo('t', ...blocks)))));
  });

  it.each<[string, Json]>([
    ['heading', { type: 'heading', attrs: { level: 2 } }],
    ['formula', math('')],
  ])('comments after an empty %s in a to-do, which writes nothing', (_name, block) => {
    const markdown = jsonToMarkdown(doc(tasks(todo('t', block, only))));
    expect(markdown).toBe('- [ ] t\n  <!---->\n  7. b');
    expect(read(markdown)).toEqual(shape(doc(tasks(todo('t', only)))));
  });

  it('adds no comment in a to-do in an ordered list, where the blank line stays', () => {
    const html =
      '<ol><li data-type="taskItem" data-checked="false"><div><p>t</p><ol start="7"><li><p>b</p></li></ol></div></li></ol>';
    const markdown = htmlToMarkdownReleasingDom(html);
    expect(markdown).toBe('1. t\n\n   7. b');
    expect(findAll(read(markdown), 'orderedList').map((l) => l.attrs?.start)).toContain(7);
  });
});

describe('a task item whose first paragraph is empty (#1600)', () => {
  // [name, the block after the empty paragraph, its Markdown lines at column 0, the block as read back]
  const AFTER: [string, Json, string[], Json?][] = [
    ['block math', math('x'), ['$$', 'x', '$$']],
    ['a callout', callout(para(text('c'))), [':::info', 'c', ':::']],
    ['a code block', code('a\n  b'), ['```js', 'a', '  b', '```'], readCode],
    ['a blockquote', quote(para(text('c'))), ['> c']],
    ['a nested task list', tasks(task(true, para(text('c')))), ['- [x] c']],
    ['a second paragraph', para(text('b')), ['b']],
  ];
  const STATES = [
    ['unchecked', false, '[ ]'],
    ['checked', true, '[x]'],
  ] as const;

  it.each(AFTER.flatMap((c) => STATES.map((s) => [c[0], s[0], c, s] as const)))(
    'keeps %s out of the item text (%s)',
    (_name, _state, [, block, lines, back = block], [, checked, box]) => {
      roundTrips(
        doc(tasks(task(checked, empty, block))),
        `- ${box} <!---->\n\n${lines.map((l) => (l ? `  ${l}` : l)).join('\n')}`,
        doc(tasks(task(checked, empty, back))),
      );
    },
  );

  it('an empty to-do between two items stays a to-do', () => {
    roundTrips(
      doc(tasks(task(false, para(text('p'))), task(false, empty), task(true, para(text('q'))))),
      '- [ ] p\n- [ ] <!---->\n- [x] q',
    );
  });

  it('a first paragraph holding only a hard break (dropped by the #1573 paragraph rule) before block math', () => {
    roundTrips(
      doc(tasks(task(false, para(br), math('x')))),
      '- [ ] <!---->\n\n  $$\n  x\n  $$',
      doc(tasks(task(false, empty, math('x')))),
    );
  });

  // The paragraph rule writes each of these as nothing, so the reader keeps an empty paragraph.
  it.each<[string, Json]>([
    ['a bold space', para(text(' ', [{ type: 'bold' }]))],
    ['a no-break space', para(text('\u00A0'))],
    ['inline code holding a space', para(text(' ', [{ type: 'code' }]))],
  ])('a first paragraph holding only %s before block math', (_name, first) => {
    roundTrips(
      doc(tasks(task(false, first, math('x')))),
      '- [ ] <!---->\n\n  $$\n  x\n  $$',
      doc(tasks(task(false, empty, math('x')))),
    );
  });

  it('a to-do holding only a bold space between two items stays a to-do', () => {
    roundTrips(
      doc(tasks(task(false, para(text('p'))), task(false, para(text(' ', [{ type: 'bold' }]))), task(true, para(text('q'))))),
      '- [ ] p\n- [ ] <!---->\n- [x] q',
      doc(tasks(task(false, para(text('p'))), task(false, empty), task(true, para(text('q'))))),
    );
  });
});
