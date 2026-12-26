/**
 * Italics and math keep their shape over a Markdown round trip: the export writes emphasis with `*` (CCC #1502), which
 * CommonMark also reads inside a word, and legacy `_x_` Markdown still reads as italic; math keeps the escaped export
 * format with the reader as its exact inverse (CCC #1533, #1534), including `$` and `$$` in prose mid-paragraph; a hard
 * break at the edge of a mark or a block, or in a heading, keeps the block structure and the break (CCC #1502, #1573).
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single spec file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, doc, findAll, para, text } from './markdown-fixtures.testkit';

const italic: Json = { type: 'italic' };
const bold: Json = { type: 'bold' };
const link = (href: string): Json => ({ type: 'link', attrs: { href } });
const inline = (src: string): Json => ({ type: 'mathInline', attrs: { text: src } });
const block = (src: string): Json => ({ type: 'mathBlock', attrs: { text: src } });
const cell = (type: string, ...content: Json[]): Json => ({ type, content: [para(...content)] });

const read = (markdown: string): Json => htmlToJson(markdownToHtml(markdown) as string) as Json;
const roundTrip = (page: Json): Json => read(jsonToMarkdown(page));

/** Each text run with its sorted mark types and any link href: what a reader sees of the inline formatting. */
const marksKey = (t: Json): string =>
  (t.marks ?? [])
    .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
    .sort()
    .join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);

describe('italics survive a Markdown round trip (#1502)', () => {
  const task = (...content: Json[]): Json => ({ type: 'taskItem', attrs: { checked: false }, content });
  it.each<[string, Json]>([
    ['italic inside a word', doc(para(text('foo'), text('bar', [italic]), text('baz')))],
    ['an italic link then text', doc(para(text('https://x.org/a', [link('https://x.org/a'), italic]), text('x')))],
    ['an italic labelled link inside a word', doc(para(text('a'), text('see', [link('https://x.org/a_b'), italic]), text('b')))],
    ['bold italic', doc(para(text('x', [bold, italic])))],
    ['bold inside italic', doc(para(text('a', [italic]), text('b', [italic, bold]), text('c', [italic])))],
    ['italic inside bold', doc(para(text('a ', [bold]), text('b', [bold, italic]), text(' c', [bold])))],
    ['italic inside bold, inside a word', doc(para(text('a', [bold]), text('b', [bold, italic]), text('c', [bold])))],
    ['italic right before bold', doc(para(text('a', [italic]), text('b', [bold])))],
    ['italic holding a literal * and _', doc(para(text('x '), text('a*b_c', [italic]), text(' y')))],
    [
      'italic in a table cell',
      doc({
        type: 'table',
        content: [
          { type: 'tableRow', content: [cell('tableHeader', text('h'))] },
          { type: 'tableRow', content: [cell('tableCell', text('n'), text('i', [italic]), text('m'))] },
        ],
      }),
    ],
    ['italic in a task item', doc({ type: 'taskList', content: [task(para(text('t'), text('i', [italic]), text('u')))] })],
  ])('%s keeps every run and mark over two round trips', (_name, page) => {
    let current = page;
    for (let pass = 0; pass < 2; pass++) {
      current = roundTrip(current);
      expect(runs(current)).toEqual(runs(page));
    }
  });

  // HTML with the italic outside the link (pasted or imported markup, not the editor's own) writes a bare link.
  it('an italic bare link glued to text keeps its exact href and italic', () => {
    const markdown = htmlToMarkdownReleasingDom('<p><em><a href="https://x.org/a">https://x.org/a</a></em>x</p>');
    expect(runs(read(markdown))).toEqual(['"https://x.org/a"[italic,link=https://x.org/a]', '"x"[]']);
    expect(markdown).toBe('*https://x.org/a*x');
  });

  it.each<[string, Json, string]>([
    ['italic between words', doc(para(text('a '), text('b', [italic]), text(' c'))), 'a *b* c'],
    ['italic inside a word', doc(para(text('foo'), text('bar', [italic]), text('baz'))), 'foo*bar*baz'],
  ])('%s is written with *', (_name, page, markdown) => {
    expect(jsonToMarkdown(page)).toBe(markdown);
  });

  // Bold sorts outside italic, so italic around bold is written as separate spans and the edge spaces fall outside them.
  it('known limitation: a space between italic text and a bold italic run reads back without italic, stable after', () => {
    let current = doc(para(text('a ', [italic]), text('b', [italic, bold]), text(' c', [italic])));
    expect(jsonToMarkdown(current)).toBe('*a* ***b*** *c*');
    for (let pass = 0; pass < 2; pass++) {
      current = roundTrip(current);
      expect(runs(current)).toEqual(['"a"[italic]', '" "[]', '"b"[bold,italic]', '" "[]', '"c"[italic]']);
    }
  });

  // CommonMark closes `*` before a letter only after a non-punctuation character; `_` reads the same way.
  it('known limitation: an italic run ending in punctuation inside a word reads back as literal text, stable after', () => {
    let current = doc(para(text('x'), text('b.', [italic]), text('c')));
    expect(jsonToMarkdown(current)).toBe('x*b.*c');
    for (let pass = 0; pass < 2; pass++) {
      current = roundTrip(current);
      expect(runs(current)).toEqual(['"x*b.*c"[]']);
    }
  });

  // A `*` inside a bare URL would close the italic or bold around the link and cut the URL there, so a bare URL holding
  // a `*` is written as a `<…>` autolink (the editor's own shape, the link outside the italic, is written as a link
  // label: 'an italic link then text' above).
  it.each<[string, string, string, string]>([
    ['italic', '<p><em><a href="https://x.org/a*b">https://x.org/a*b</a></em></p>', '*<https://x.org/a*b>*', 'italic'],
    ['italic between words', '<p>x <em><a href="https://x.org/a*b">https://x.org/a*b</a></em> y</p>', 'x *<https://x.org/a*b>* y', 'italic'],
    ['bold', '<p><strong><a href="https://x.org/a*b">https://x.org/a*b</a></strong></p>', '**<https://x.org/a*b>**', 'bold'],
  ])('%s: a bare link whose URL holds a * keeps its exact href and mark', (_name, html, markdown, mark) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(runs(read(markdown)).filter((run) => run.startsWith('"https'))).toEqual([`"https://x.org/a*b"[${mark},link=https://x.org/a*b]`]);
  });

  it.each<[string, string, string, string[]]>([
    ['a bare link holding a * is an autolink', '<p><a href="https://x.org/a*b">https://x.org/a*b</a></p>', '<https://x.org/a*b>', ['"https://x.org/a*b"[link=https://x.org/a*b]']],
    ['a link whose label alone holds a * stays a label', '<p><a href="https://x.org/ab">https://x.org/a*b</a></p>', '[https://x.org/a\\*b](https://x.org/ab)', ['"https://x.org/a*b"[link=https://x.org/ab]']],
  ])('outside a mark, %s and keeps its exact href', (_name, html, markdown, expected) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(runs(read(markdown))).toEqual(expected);
  });

  // Glued to a word, the closing `*` after the `>` cannot close (as 'an italic run ending in punctuation inside a word'
  // above), so the italic reads back as literal `*`; the href stays exact.
  it('known limitation: such an italic link glued to a word keeps its href but not its italic', () => {
    const markdown = htmlToMarkdownReleasingDom('<p><em><a href="https://x.org/a*b">https://x.org/a*b</a></em>x</p>');
    expect(markdown).toBe('*<https://x.org/a*b>*x');
    expect(runs(read(markdown))).toEqual(['"*"[]', '"https://x.org/a*b"[link=https://x.org/a*b]', '"*x"[]']);
  });

  it.each<[string, string[]]>([
    ['a _x_ b', ['"a "[]', '"x"[italic]', '" b"[]']],
    ['***x***', ['"x"[bold,italic]']],
    ['___x___', ['"x"[bold,italic]']],
  ])('legacy Markdown %j still reads as italic', (markdown, expected) => {
    expect(runs(read(markdown))).toEqual(expected);
  });
});

describe('a hard break at the edge of a mark run keeps the block structure (#1502, #1573)', () => {
  /** Every node type but text, in document order: the block structure and each hard break. */
  const shape = (node: Json): string[] =>
    node.type === 'text' ? [] : [node.type, ...(node.content ?? []).flatMap((child) => shape(child))];

  // Typing never puts a mark on a break, but pasted or imported HTML and HTML writes do.
  it.each<[string, string]>([
    ['italic starting a paragraph', '<p><em><br>b</em></p>'],
    ['bold italic starting a paragraph', '<p><strong><em><br>b</em></strong></p>'],
    ['bold starting a paragraph', '<p><strong><br>b</strong></p>'],
    ['italic starting with a break, after a break', '<p>a<br><em><br>b</em></p>'],
    ['italic starting with two breaks', '<p>a<em><br><br>b</em></p>'],
    ['italic starting with a break, inside a word', '<p>x<em><br>b</em>y</p>'],
    ['italic ending with a break, before a break', '<p><em>a<br></em><br>c</p>'],
    ['bold italic ending a paragraph with a break', '<p><strong><em>a<br></em></strong></p>'],
    ['italic starting with a break in a list item', '<ul><li><p><em><br>b</em></p></li></ul>'],
    ['italic starting with a break in a blockquote', '<blockquote><p><em><br>b</em></p></blockquote>'],
    ['highlight ending with a break', '<p>x <mark>a<br></mark></p><p>y</p>'],
    ['highlight starting with a break', '<p><mark><br>a</mark> b</p>'],
    ['strike ending with a break', '<p><s>a<br></s></p>'],
    ['strike starting with a break, after text', '<p>x<s><br>a</s></p>'],
    // A run holding only breaks is written as those breaks, so the words around it stay apart.
    ['an italic holding only a break, mid-paragraph', '<p>a<em><br></em>b</p>'],
    ['an italic holding only a break, between breaks', '<p>x<br><em><br></em><br>y*z</p>'],
    ['an italic holding only a break, then a break', '<p><em><br></em><br>y*z and <strong>b</strong></p>'],
    ['a bold holding only a break, then a break, in a list item', '<ul><li><p><strong><br></strong><br>a*b <em>c</em></p></li></ul>'],
  ])('%s: no bullet item or rule appears, and every run and mark survives', (_name, html) => {
    const page = htmlToJson(html) as Json;
    let current = page;
    for (let pass = 0; pass < 2; pass++) {
      current = roundTrip(current);
      expect(shape(current)).toEqual(shape(page)); // every break too
      expect(runs(current)).toEqual(runs(page));
    }
  });

  it.each<[string, string, string]>([
    ['a leading break', '<p><em><br>b</em></p>', '<br>*b*'],
    ['a trailing break', '<p><em>a<br></em>c</p>', '*a*<br>c'],
    ['bold italic with a leading break', '<p><strong><em><br>b</em></strong></p>', '<br>***b***'],
    ['a trailing break, in a highlight', '<p>x <mark>a<br></mark></p>', 'x ==a==<br>'],
    ['a leading break, in a strike', '<p><s><br>a</s></p>', '<br>~~a~~'],
    ['only a break', '<p>a<em><br></em>b</p>', 'a<br>b'],
  ])('a mark run with %s is written with the break outside its delimiters', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it('an italic inside inline code is written as the code text, with no delimiters', () => {
    expect(htmlToMarkdownReleasingDom('<p><code>a<em>b</em></code></p>')).toBe('`ab`');
  });

  it('in a table cell the moved break becomes a space, as every cell break does', () => {
    const markdown = htmlToMarkdownReleasingDom(
      '<table><tbody><tr><th><p>h</p></th></tr><tr><td><p>n<em><br>i</em></p></td></tr></tbody></table>',
    );
    expect(markdown.split('\n')[2]).toBe('| n *i* |');
    expect(runs(read(markdown))).toEqual(['"h"[]', '"n "[]', '"i"[italic]']);
  });

  it('in a table cell a run holding only a break becomes a space, so the words stay apart', () => {
    const markdown = htmlToMarkdownReleasingDom(
      '<table><tbody><tr><th><p>h</p></th></tr><tr><td><p>n<em><br></em>i</p></td></tr></tbody></table>',
    );
    expect(markdown.split('\n')[2]).toBe('| n i |');
    expect(runs(read(markdown))).toEqual(['"h"[]', '"n i"[]']);
  });
});

describe('a hard break at the start or end of a block survives a Markdown round trip (#1573)', () => {
  const shape = (node: Json): string[] =>
    node.type === 'text' ? [] : [node.type, ...(node.content ?? []).flatMap((child) => shape(child))];
  const taskItem = (p: string): string =>
    `<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div>${p}</div></li></ul>`;

  it.each<[string, string]>([
    ['the start of a paragraph', '<p>x</p><p><br>b</p><p>y</p>'],
    ['the end of a paragraph', '<p>x</p><p>a<br></p><p>y</p>'],
    ['both ends of a paragraph', '<p><br>a<br></p>'],
    ['two at the start and the end of a paragraph', '<p><br><br>a<br><br></p>'],
    ['the start of a heading', '<h2><br>b</h2><p>z</p>'],
    ['the end of a heading', '<h2>a<br></h2><p>z</p>'],
    ['the middle of a heading', '<h2>a<br>b</h2>'],
    ['the middle of an italic run in a heading', '<h2><em>a<br>b</em></h2><p>z</p>'],
    ['two in the middle of a paragraph', '<p>a<br><br>b</p>'],
    ['a heading holding only a break', '<p>x</p><h2><br></h2><p>z</p>'],
    ['the start and end of list items', '<ul><li><p><br>b</p></li><li><p>a<br></p></li></ul>'],
    ['the start of a task item', taskItem('<p><br>b</p>')],
    ['the end of a blockquote paragraph', '<blockquote><p>a<br></p></blockquote>'],
    ['the start of toggle content', '<details><summary>t</summary><div data-type="detailsContent"><p><br>b</p></div></details>'],
    ['the edge of a paragraph and of an italic run', '<p><em><br>a<br></em></p>'],
  ])('at %s: every block, break, run and mark survives two round trips', (_name, html) => {
    const page = htmlToJson(html) as Json;
    let current = page;
    for (let pass = 0; pass < 2; pass++) {
      current = roundTrip(current);
      expect(shape(current)).toEqual(shape(page));
      expect(runs(current)).toEqual(runs(page));
    }
  });

  it.each<[string, string, string]>([
    ['a paragraph starting with a break', '<p><br>b</p>', '<br>b'],
    ['a paragraph ending with a break', '<p>a<br></p>', 'a<br>'],
    ['a heading with a break in the middle', '<h2>a<br>b</h2>', '## a<br>b'],
    ['a list item starting with a break', '<ul><li><p><br>b</p></li></ul>', '- <br>b'],
    ['an italic run in a heading with a break in the middle', '<h2><em>a<br>b</em></h2>', '## *a<br>b*'],
  ])('%s writes the break as inline <br>', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  // A `<br>` alone on a line would open a raw HTML block; an empty paragraph has no Markdown form either.
  it('a paragraph holding only breaks is dropped, as an empty one is', () => {
    expect(htmlToMarkdownReleasingDom('<p>x</p><p><br><br></p><p>y</p>')).toBe('x\n\ny');
  });

  it.each<[string, string, string]>([
    ['one break', '<p>a<br>b</p>', 'a  \nb'],
    ['two breaks', '<p>a<br><br>b</p>', 'a  \n<br/>b'],
  ])('in the middle of a paragraph, %s is still written as Turndown writes it', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  // Inline code holds no break: its text is joined, in a heading too (the code check runs before the heading one).
  it.each<[string, string, string]>([
    ['a paragraph', '<p><code>a<br>b</code></p>', '`ab`'],
    ['a heading', '<h2><code>a<br>b</code></h2>', '## `ab`'],
  ])('a break inside inline code in %s is dropped from the code text', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it('in a table cell an edge break becomes a space the cell trims, as every cell break does', () => {
    const markdown = htmlToMarkdownReleasingDom(
      '<table><tbody><tr><th><p>h</p></th></tr><tr><td><p><br>b</p></td></tr></tbody></table>',
    );
    expect(markdown.split('\n')[2]).toBe('|  b |');
    expect(runs(read(markdown))).toEqual(['"h"[]', '"b"[]']);
  });
});

describe('math in the escaped dialect reads back as written (#1533, #1534)', () => {
  const sources = (page: Json, type: 'mathInline' | 'mathBlock'): string[] => findAll(page, type).map((n) => n.attrs!.text as string);

  it.each<[string, string]>([
    ['multi-line', 'a &= b \\\\\nc &= d'],
    ['with a blank line', 'a\n\nb'],
  ])('%s block math is byte-identical over three round trips', (_name, src) => {
    let current = doc(para(text('p')), block(src), para(text('q')));
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(sources(current, 'mathBlock')).toEqual([src]);
    }
  });

  it('a lone $ inside inline math is written escaped and reads back', () => {
    const page = doc(para(text('x '), inline('a$b'), text(' y')));
    expect(jsonToMarkdown(page)).toBe(String.raw`x $a\$b$ y`);
    let current = page;
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(sources(current, 'mathInline')).toEqual(['a$b']);
    }
  });

  // A block formula after the paragraph gives a `$$` the paragraph wrongly opened something to close.
  it.each<[string, Json]>([
    ['prose $$ mid-paragraph', doc(para(text('a $$ b')), block('z'))],
    ['prose $ right before an inline formula mid-paragraph', doc(para(text('a $'), inline('x'), text(' y')), block('z'))],
  ])('%s stays prose over three round trips', (_name, page) => {
    let current = page;
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(current).toMatchObject(page);
      expect(runs(current)).toEqual(runs(page)); // and no text run gained a mark
    }
  });

  it.each<[string, string]>([
    [String.raw`p \$ q` + '\n\n$$\nz\n$$', '<p>p $ q</p>\n<div data-type="mathBlock" data-katex="true">z</div>'],
    [String.raw`p \$$ q` + '\n\n$$\nz\n$$', '<p>p $$ q</p>\n<div data-type="mathBlock" data-katex="true">z</div>'],
    [String.raw`p \$$x$ q` + '\n\n$$\nz\n$$', '<p>p $<span data-type="mathInline" data-katex="true">x</span> q</p>\n<div data-type="mathBlock" data-katex="true">z</div>'],
  ])('an escaped $ or $$ past the start of a paragraph opens no block: %j', (markdown, html) => {
    expect(markdownToHtml(markdown)).toBe(html);
  });
});
