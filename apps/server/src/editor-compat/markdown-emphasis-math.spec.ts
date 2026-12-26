/**
 * Italics and math keep their shape over a Markdown round trip: the export writes emphasis with `*` (CCC #1502), which
 * CommonMark also reads inside a word, and legacy `_x_` Markdown still reads as italic; math keeps the escaped export
 * format with the reader as its exact inverse (CCC #1533, #1534), including `$` and `$$` in prose mid-paragraph.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single spec file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

const text = (t: string, marks?: Json[]): Json => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const italic: Json = { type: 'italic' };
const bold: Json = { type: 'bold' };
const link = (href: string): Json => ({ type: 'link', attrs: { href } });
const inline = (src: string): Json => ({ type: 'mathInline', attrs: { text: src } });
const block = (src: string): Json => ({ type: 'mathBlock', attrs: { text: src } });
const cell = (type: string, ...content: Json[]): Json => ({ type, content: [para(...content)] });

function findAll(node: Json, type: string, out: Json[] = []): Json[] {
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out);
  return out;
}
const read = (markdown: string): Json => htmlToJson(markdownToHtml(markdown) as string) as Json;
const roundTrip = (page: Json): Json => read(jsonToMarkdown(page));

/** Each text run with its sorted mark types and any link href: what a reader sees of the inline formatting. */
const runs = (page: Json): string[] =>
  findAll(page, 'text').map((t) => {
    const marks = (t.marks ?? []).map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type)).sort();
    return `${JSON.stringify(t.text)}[${marks.join(',')}]`;
  });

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

  it.each<[string, string[]]>([
    ['a _x_ b', ['"a "[]', '"x"[italic]', '" b"[]']],
    ['***x***', ['"x"[bold,italic]']],
    ['___x___', ['"x"[bold,italic]']],
  ])('legacy Markdown %j still reads as italic', (markdown, expected) => {
    expect(runs(read(markdown))).toEqual(expected);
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
