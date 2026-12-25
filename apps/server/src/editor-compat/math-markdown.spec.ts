/**
 * Inline and block math keep their source over a Markdown round trip. Fork-owned; the reader is `mathSourceHtml`
 * (editor-ext `ccc/markdown/math-source.ts`), the inverse of the export's escaping, and the math nodes' `text` attribute
 * reads the element text.
 *
 * Its own file, not markdown-fidelity.spec.ts: that file's heap-measuring #699 row needs the worker's headroom.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToHtml, jsonToMarkdown } from '../collaboration/collaboration.util';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string };

const text = (t: string): Json => ({ type: 'text', text: t });
const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const inline = (src: string): Json => ({ type: 'mathInline', attrs: { text: src } });
const block = (src: string): Json => ({ type: 'mathBlock', attrs: { text: src } });
const cell = (type: string, ...content: Json[]): Json => ({ type, content: [para(...content)] });
const table = (src: string): Json => ({
  type: 'table',
  content: [
    { type: 'tableRow', content: [cell('tableHeader', text('h'))] },
    { type: 'tableRow', content: [cell('tableCell', text('n '), inline(src))] },
  ],
});

function findAll(node: Json, type: string, out: Json[] = []): Json[] {
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out);
  return out;
}
/** The `text` attribute of the one math node of a type in a page. */
function source(page: Json, type: 'mathInline' | 'mathBlock'): string {
  const nodes = findAll(page, type);
  expect(nodes).toHaveLength(1);
  return nodes[0].attrs!.text as string;
}
const roundTrip = (page: Json): Json => htmlToJson(markdownToHtml(jsonToMarkdown(page)) as string) as Json;
const readInline = (markdown: string): string => source(htmlToJson(markdownToHtml(markdown) as string) as Json, 'mathInline');

const SOURCES = [
  'a&b', 'a<b', 'a>b', 'a\u00A0b', 'x^2', 'a_1 b_2', 'a*b*c', String.raw`\alpha + \beta`, String.raw`\frac{a}{b}`,
  String.raw`\{x\}`, String.raw`a \\ b`, 'a &= b', String.raw`1 & x<0 \\ 0 & x>0`, 'a<b, c>d', 'a~b', 'a==b', 'a`b',
  '[x](y)', '# h', '1. x',
];

describe('math keeps its source over a Markdown round trip (#1445)', () => {
  const pages: [string, (src: string) => Json, 'mathInline' | 'mathBlock'][] = [
    ['inline', (src) => doc(para(text('x '), inline(src), text(' y'))), 'mathInline'],
    ['block', (src) => doc(block(src)), 'mathBlock'],
  ];
  it.each(pages.flatMap(([kind, page, type]) => SOURCES.map((src) => [kind, src, page, type] as const)))(
    '%s math %j is byte-identical over three round trips',
    (_kind, src, page, type) => {
      let current = page(src);
      for (let pass = 0; pass < 3; pass++) {
        current = roundTrip(current);
        expect(source(current, type)).toBe(src);
      }
    },
  );

  it('inline math in a table cell keeps \\|x\\| over three round trips', () => {
    let current = doc(table(String.raw`\|x\|`));
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(source(current, 'mathInline')).toBe(String.raw`\|x\|`);
    }
  });

  it.each(pages.flatMap(([kind, page, type]) => SOURCES.map((src) => [kind, src, page, type] as const)))(
    '%s math %j is byte-identical over three HTML round trips',
    (_kind, src, page, type) => {
      let current = page(src);
      for (let pass = 0; pass < 3; pass++) {
        current = htmlToJson(jsonToHtml(current)) as Json;
        expect(source(current, type)).toBe(src);
      }
    },
  );

  // A formula whose source holds the 4 characters `&lt;` is read as `<`: the export writes `<` the same way.
  it('a literal &lt; in a formula reads back as < and is stable from the second pass', () => {
    let current = doc(para(text('x '), inline('a&lt;b'), text(' y')));
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(source(current, 'mathInline')).toBe('a<b');
    }
  });
});

describe('Markdown math reads as its source (#1445)', () => {
  it.each([
    // Hand-written: nothing in a formula is read as Markdown or HTML.
    ['$a *b* c$', 'a *b* c'],
    ['$`x`$', '`x`'],
    ['$<b>x</b>$', '<b>x</b>'],
    ['$http://x$', 'http://x'],
    // Escaped as the export writes it.
    [String.raw`$\\frac{a}{b}$`, String.raw`\frac{a}{b}`],
    [String.raw`$a\_1$`, 'a_1'],
    [String.raw`$a\*b\*c$`, 'a*b*c'],
    [String.raw`$a\~b$`, 'a~b'],
    ['$a&lt;b$', 'a<b'],
    ['$a&lt;b&gt;c$', 'a<b>c'],
    ['$a&amp;b$', 'a&amp;b'],
    // A backslash before anything but ASCII punctuation is LaTeX and stays.
    [String.raw`$a\qb$`, String.raw`a\qb`],
    [String.raw`$a\ b$`, String.raw`a\ b`],
    [String.raw`$a\1b$`, String.raw`a\1b`],
  ])('%j reads as %j', (markdown, src) => {
    expect(readInline(markdown)).toBe(src);
  });

  // `$` is left out: an inline formula ends at the first `$` after its opener, escaped or not.
  const PUNCTUATION = [...'!"#%&\'()*+,-./:;<=>?@[\\]^_`{|}~'];
  it.each(PUNCTUATION)('an escaped %j reads as itself', (p) => {
    expect(readInline(`$a\\${p}b$`)).toBe(`a${p}b`);
  });

  it('a formula is written as escaped element text', () => {
    expect(markdownToHtml('$a&b<c>d$')).toContain('<span data-type="mathInline" data-katex="true">a&amp;b&lt;c&gt;d</span>');
  });

  it('a block formula reads with no trailing line break', () => {
    expect(source(htmlToJson(markdownToHtml('$$\nx^2\n$$') as string) as Json, 'mathBlock')).toBe('x^2');
  });
});

describe('a math element reads its text, not its HTML (#1445)', () => {
  it.each([
    ['mathInline', '<p><span data-type="mathInline" data-katex="true">a&amp;b&nbsp;&lt;c</span></p>'],
    ['mathBlock', '<div data-type="mathBlock" data-katex="true">a&amp;b&nbsp;&lt;c</div>'],
  ] as const)('%s', (type, html) => {
    expect(source(htmlToJson(html) as Json, type)).toBe('a&b\u00A0<c');
  });

  it('a math element with child markup reads as its text', () => {
    const html = '<p><span data-type="mathInline" data-katex="true"><b>a</b>&lt;b</span></p>';
    expect(source(htmlToJson(html) as Json, 'mathInline')).toBe('a<b');
  });
});
