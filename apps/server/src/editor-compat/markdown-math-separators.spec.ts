/**
 * CCC #1606 — an inline formula gets an empty `<!---->` after its closing `$` only where the next character would
 * stop the reader closing it: not when the formula ends a mark or a link (their closing delimiter comes first), and not
 * before a formula holding only whitespace (it writes that whitespace). Fork-owned; the writer is editor-ext
 * `ccc/markdown/math-inline-source.ts`.
 *
 * CCC #1654 — whitespace at the edge of a formula's own text, which Turndown writes outside its `$`, decides instead of
 * the text beside it: an ASCII space needs no separator; a no-break space before the `$` needs one, at the start of a
 * paragraph or heading too, where it is written `&#xA0;` (#1713; other blocks: markdown-leading-space.spec.ts).

 *
 * CCC #1714 — a formula whose own text starts with whitespace gets no separator after the formula before it: that
 * whitespace is written between them, and only a no-break space still needs the separator before the second `$`.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, doc, findAll, md, para, text } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;
const marksKey = (t: Json): string =>
  (t.marks ?? [])
    .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
    .sort()
    .join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);
/** Every node type but text in document order, each with its marks, and each math node's source. */
const shape = (node: Json): string[] =>
  node.type === 'text'
    ? []
    : [
        [node.type, node.attrs?.text, marksKey(node)].filter((x) => x !== undefined && x !== '').join(' '),
        ...(node.content ?? []).flatMap((child) => shape(child)),
      ];

/**
 * `page` is written as `markdown`, and three round trips (export, `markdownToHtml`, `htmlToJson`) give `want`:
 * every node, run, mark and math source, no comment but the writer's own, the same Markdown each pass.
 */
const expectRoundTrip = (page: Json, markdown: string, want: Json): void => {
  let current = page;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const out = jsonToMarkdown(current);
    written.push(out);
    expect(md(out).replace(/<!---->/g, '')).not.toMatch(/<!--|&lt;!--/);
    current = read(out);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(written[0]).toBe(markdown);
  expect(new Set(written.slice(1)).size).toBe(1);
};
const fromHtml = (html: string): Json => htmlToJson(html) as Json;

const m = (src: string): string => `<span data-type="mathInline" data-katex="true">${src}</span>`;
const inline = (src: string, marks?: Json[]): Json => ({ type: 'mathInline', attrs: { text: src }, ...(marks && { marks }) });

describe('a formula that ends a mark or a link gets no separator before the closing delimiter (#1606)', () => {
  it.each<[string, string, string]>([
    // The `<!---->` after `**` is the mark's own: `**` after `$` closes only before punctuation or a space.
    ['bold before a digit', `<p>a <strong>${m('x')}</strong>5</p>`, 'a **$x$**<!---->5'],
    ['italic before a digit', `<p>a <em>${m('x')}</em>5</p>`, 'a *$x$*<!---->5'],
    ['strike before a digit', `<p>a <s>${m('x')}</s>5</p>`, 'a ~~$x$~~<!---->5'],
    ['highlight before a digit', `<p>a <mark>${m('x')}</mark>5</p>`, 'a ==$x$==<!---->5'],
    ['bold italic before a digit', `<p>a <strong><em>${m('x')}</em></strong>5</p>`, 'a ***$x$***<!---->5'],
    ['superscript before a digit', `<p>a <sup>${m('x')}</sup>5</p>`, 'a <sup>$x$</sup>5'],
    ['subscript before a digit', `<p>a <sub>${m('x')}</sub>5</p>`, 'a <sub>$x$</sub>5'],
    ['bold before a formula', `<p>a <strong>${m('x')}</strong>${m('y')}</p>`, 'a **$x$**$y$'],
    ['a link label before a digit', `<p>a <a href="https://e.x">t${m('x')}</a>5</p>`, 'a [t<!---->$x$](https://e.x)5'],
    ['a formula link before a digit', `<p>a <a href="https://e.x">${m('x')}</a>5</p>`, 'a [$x$](https://e.x)5'],
    // The `<!---->` here is the bold rule's: it looks past the link to the digit.
    ['bold in a link before a digit', `<p>a <a href="https://e.x"><strong>${m('x')}</strong></a>5</p>`, 'a [**$x$**<!---->](https://e.x)5'],
    ['a link before a formula', `<p>a <a href="https://e.x">${m('x')}</a>${m('y')}</p>`, 'a [$x$](https://e.x)$y$'],
  ])('%s', (_name, html, markdown) => {
    expectRoundTrip(fromHtml(html), markdown, fromHtml(html));
  });

  // Controls: the separator stays where the digit or formula follows the closing `$` directly.
  it.each<[string, string, string, number]>([
    ['a digit inside the mark', `<p>a <strong>${m('x')}5</strong></p>`, 'a **$x$<!---->5**', 1],
    ['a formula inside the mark', `<p>a <em>${m('x')}${m('y')}</em></p>`, 'a *$x$<!---->$y$*', 2],
    // Turndown drops a `javascript:` href and writes the label as plain text: no `](…)` follows.
    ['a link whose href is dropped', `<p>a <a href="javascript:x">${m('x')}</a>5</p>`, 'a $x$<!---->5', 1],
    ['a link with no href', `<p>a <a name="n">${m('x')}</a>5</p>`, 'a $x$<!---->5', 1],
    ['inline code holds no separator', `<p>a <code>${m('x')}</code>5</p>`, 'a `$x$`5', 0],
  ])('control: %s', (_name, html, markdown, formulas) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(findAll(read(markdown), 'mathInline')).toHaveLength(formulas);
  });

  // Without its separator, `$x$5` reads as text: the rows above hold only because a delimiter sits between them.
  it('the reader still needs the separator before a bare digit', () => {
    expect(findAll(read('a $x$5'), 'mathInline')).toHaveLength(0);
    expect(findAll(read('a $x$<!---->5'), 'mathInline')).toHaveLength(1);
  });
});

describe('a formula holding only whitespace counts as the space it writes (#1606)', () => {
  it('the editor case: a blank formula between a letter and a formula', () => {
    expectRoundTrip(doc(para(text('ab'), inline(' '), inline('x'))), 'ab $x$', doc(para(text('ab '), inline('x'))));
  });

  it.each<[string, string, string, string]>([
    ['between a letter and a formula', `<p>ab${m(' ')}${m('x')}</p>`, 'ab $x$', `<p>ab ${m('x')}</p>`],
    ['between a formula and a digit', `<p>a ${m('x')}${m(' ')}5</p>`, 'a $x$ 5', `<p>a ${m('x')} 5</p>`],
    ['inside bold, before a formula', `<p>ab<strong>${m(' ')}</strong>${m('x')}</p>`, 'ab $x$', `<p>ab ${m('x')}</p>`],
    ['after a space (it writes nothing)', `<p>ab ${m(' ')}${m('x')}</p>`, 'ab $x$', `<p>ab ${m('x')}</p>`],
    // The reader opens a formula only after an ASCII space, so a no-break space still needs the separator.
    ['a no-break space', `<p>ab${m('\u00A0')}${m('x')}</p>`, 'ab\u00A0<!---->$x$', `<p>ab\u00A0${m('x')}</p>`],
    ['a no-break space before a digit', `<p>a ${m('x')}${m('\u00A0')}5</p>`, 'a $x$\u00A05', `<p>a ${m('x')}\u00A05</p>`],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(fromHtml(html), markdown, fromHtml(expected));
  });

  it('an empty formula still writes nothing and is passed over', () => {
    expect(jsonToMarkdown(doc(para(text('ab'), inline(''), inline('x'))))).toBe('ab<!---->$x$');
  });
});

describe('whitespace at the edge of a formula is written outside its `$` and decides the separator (#1654)', () => {
  it.each<[string, string, string, string]>([
    ['a leading space after a letter', `<p>ab${m(' x')}</p>`, 'ab $x$', `<p>ab ${m('x')}</p>`],
    ['a trailing space before a digit', `<p>a ${m('x ')}5</p>`, 'a $x$ 5', `<p>a ${m('x')} 5</p>`],
    // The reader opens a formula only after an ASCII space: without the separator this reads back as text.
    ['a leading no-break space after a space', `<p>ab ${m('\u00A0x')}</p>`, 'ab \u00A0<!---->$x$', `<p>ab \u00A0${m('x')}</p>`],
    ['a leading no-break space after a hard break', `<p>a<br>${m('\u00A0x')}</p>`, 'a  \n\u00A0<!---->$x$', `<p>a<br>\u00A0${m('x')}</p>`],
    // At a block's start the paragraph rule writes it as `&#xA0;`, which the reader does not trim (#1713), so it is kept
    // and the separator never starts the line.
    ['a leading no-break space at the page start', `<p>${m('\u00A0x')} b</p>`, '&#xA0;<!---->$x$ b', `<p>\u00A0${m('x')} b</p>`],
    [
      'a leading no-break space at a callout start',
      `<p>a</p><div data-type="callout" data-callout-type="info"><p>${m('\u00A0x')} b</p></div>`,
      'a\n\n:::info\n&#xA0;<!---->$x$ b\n:::',
      `<p>a</p><div data-type="callout" data-callout-type="info"><p>\u00A0${m('x')} b</p></div>`,
    ],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(fromHtml(html), markdown, fromHtml(expected));
  });
});

describe('a formula followed by one whose text starts with whitespace gets no separator after its closer (#1714)', () => {
  it.each<[string, string, string, string]>([
    ['a space', `<p>a ${m('x')}${m(' y')}</p>`, 'a $x$ $y$', `<p>a ${m('x')} ${m('y')}</p>`],
    // The separator before the second formula stays: the reader opens a formula only after an ASCII space.
    ['a no-break space', `<p>a ${m('x')}${m('\u00A0y')}</p>`, 'a $x$\u00A0<!---->$y$', `<p>a ${m('x')}\u00A0${m('y')}</p>`],
    [
      'the next formula in italics',
      `<p>a ${m('x')}<em>${m(' y')}</em></p>`,
      'a $x$ *$y$*',
      `<p>a ${m('x')} <em>${m('y')}</em></p>`,
    ],
    [
      'the next formula in a link',
      `<p>a ${m('x')}<a href="https://e.x">${m(' y')}</a></p>`,
      'a $x$ [$y$](https://e.x)',
      `<p>a ${m('x')} <a href="https://e.x">${m('y')}</a></p>`,
    ],
    ['a trailing space, then a leading space', `<p>a ${m('x ')}${m(' y')}</p>`, 'a $x$ $y$', `<p>a ${m('x')} ${m('y')}</p>`],
    [
      'control: nothing between them keeps the separator',
      `<p>a ${m('x')}${m('y')}</p>`,
      'a $x$<!---->$y$',
      `<p>a ${m('x')}${m('y')}</p>`,
    ],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(fromHtml(html), markdown, fromHtml(expected));
  });

  // The schema makes an image a block of its own, so this is the writer on direct HTML: the walk passes over the image
  // to the formula, and the closer is followed by the image's `!`.
  it('an image between them', () => {
    const markdown = htmlToMarkdownReleasingDom(`<p>a ${m('x')}<img src="https://e.x/i.png">${m(' y')}</p>`);
    expect(markdown).toBe('a $x$![](https://e.x/i.png) $y$');
    expect(findAll(read(markdown), 'mathInline')).toHaveLength(2);
  });
});
