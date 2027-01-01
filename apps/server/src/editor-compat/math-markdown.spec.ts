/**
 * Inline and block math keep their source over a Markdown round trip. Fork-owned; the reader is `mathSourceHtml`
 * (editor-ext `ccc/markdown/math-source.ts`), the inverse of the export's escaping, and the math nodes' `text` attribute
 * reads the element text. A block formula keeps its line breaks (`keepMathBlockSource`, `ccc/markdown/math-block-source.ts`).
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import { BLOCK_ELEMENTS } from '@docmost/editor-ext/dist/lib/ccc/markdown/turndown-node';
import { htmlToJson, jsonToHtml, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { turndownJsdom } from './markdown-fixtures.testkit';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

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
  '[x](y)', '# h', '1. x', String.raw`\$x`, String.raw`a \$ b`, String.raw`x = \$`, String.raw`\$5 + x`, String.raw`\$`,
];

/** Block formulas over several lines: an aligned environment, a `%` comment line, a blank line, a run of spaces. */
const BLOCK_SOURCES = [
  String.raw`\begin{aligned}
a &= b \\
c &= d
\end{aligned}`,
  'a + b % comment\n+ c',
  'a\n\nb',
  'a  b',
  'a<b\nc>d',
  String.raw`f(x) = \begin{cases}
1 & x<0 \\ % negative
0 & x>0
\end{cases}`,
];
const li = (...content: Json[]): Json => ({ type: 'listItem', content });
const BLOCK_PAGES: [string, (b: Json) => Json][] = [
  ['top level', (b) => doc(para(text('p')), b, para(text('q')))],
  ['a bullet list item', (b) => doc({ type: 'bulletList', content: [li(para(text('i')), b), li(para(text('j')))] })],
  ['a blockquote', (b) => doc({ type: 'blockquote', content: [para(text('i')), b] })],
  ['a callout', (b) => doc({ type: 'callout', attrs: { type: 'info' }, content: [para(text('i')), b] })],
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

  it.each(BLOCK_PAGES.flatMap(([where, page]) => BLOCK_SOURCES.map((src) => [src, where, page] as const)))(
    'block math %j in %s is byte-identical over three round trips',
    (src, _where, page) => {
      let current = page(block(src));
      for (let pass = 0; pass < 3; pass++) {
        current = roundTrip(current);
        expect(source(current, 'mathBlock')).toBe(src);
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

  // CCC #1589: a character reference's `&` is written `\&`, so a formula holding the 4 characters `&lt;` keeps them.
  it.each(pages)('%s math holding a literal &lt; and &amp; is byte-identical over three round trips', (_kind, page, type) => {
    let current = page('a&lt;b &amp; c&#60;d');
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(source(current, type)).toBe('a&lt;b &amp; c&#60;d');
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
    ['$a&quot;b$', 'a&quot;b'],
    ['$a&#36;b$', 'a&#36;b'],
    // An escaped `$` is part of the formula, also as its last character.
    [String.raw`$a\$b$`, 'a$b'],
    [String.raw`x $x = \\\$$ y`, String.raw`x = \$`],
    // A backslash before anything but ASCII punctuation is LaTeX and stays.
    [String.raw`$a\qb$`, String.raw`a\qb`],
    [String.raw`$a\ b$`, String.raw`a\ b`],
    [String.raw`$a\1b$`, String.raw`a\1b`],
  ])('%j reads as %j', (markdown, src) => {
    expect(readInline(markdown)).toBe(src);
  });

  const PUNCTUATION = [...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'];
  it.each(PUNCTUATION)('an escaped %j reads as itself', (p) => {
    expect(readInline(`$a\\${p}b$`)).toBe(`a${p}b`);
  });

  it('a formula is written as escaped element text', () => {
    expect(markdownToHtml('$a&b<c>d$')).toContain('<span data-type="mathInline" data-katex="true">a&amp;b&lt;c&gt;d</span>');
  });

  it('a `$$` whose first `$` is escaped does not end the paragraph', () => {
    expect(markdownToHtml(String.raw`p \$$ q`)).toBe('<p>p $$ q</p>\n');
  });

  // marked hands the block `start()` the paragraph minus its first character, so a backslash there must still count.
  it.each([
    [String.raw`\$$x$ y`, '<p>$<span data-type="mathInline" data-katex="true">x</span> y</p>\n'],
    [String.raw`\$$x$ y` + '\n$$\nz\n$$', '<p>$<span data-type="mathInline" data-katex="true">x</span> y</p>\n<div data-type="mathBlock" data-katex="true">z</div>'],
    [String.raw`\\$$x$$`, '<p>\\</p>\n<div data-type="mathBlock" data-katex="true">x</div>'],
    [String.raw`a \\$$x$$`, '<p>a \\</p>\n<div data-type="mathBlock" data-katex="true">x</div>'],
    ['a $$x$$ b', '<p>a </p>\n<div data-type="mathBlock" data-katex="true">x</div><p>b</p>\n'],
    ['a$$x$$ and $$y$$', '<p>a</p>\n<div data-type="mathBlock" data-katex="true">x</div><p>and </p>\n<div data-type="mathBlock" data-katex="true">y</div>'],
  ])('block math starts only at an unescaped `$$`: %j', (markdown, html) => {
    expect(markdownToHtml(markdown)).toBe(html);
  });

  it('a `$` followed by an inline formula at the start of a paragraph is byte-identical over three round trips', () => {
    let current = doc(para(text('$'), inline('x'), text(' y')), block('z'));
    for (let pass = 0; pass < 3; pass++) current = roundTrip(current);
    expect(current).toMatchObject(doc(para(text('$'), inline('x'), text(' y')), block('z')));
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

describe('the SPA serializer keeps a block formula\'s line breaks too (#1445)', () => {
  // The SPA passes `htmlToMarkdown` a string and has a `DOMParser`; the engine passes a node (`htmlToMarkdownReleasingDom`).
  const g = globalThis as { DOMParser?: unknown };
  beforeAll(() => {
    g.DOMParser = new (turndownJsdom())('').window.DOMParser;
  });
  afterAll(() => {
    delete g.DOMParser;
  });

  it.each(BLOCK_SOURCES)('%j: the string form writes what the engine writes', (src) => {
    const page = doc(para(text('p')), block(src), para(text('q')));
    const markdown = htmlToMarkdown(jsonToHtml(page));
    expect(markdown).toBe(jsonToMarkdown(page));
    expect(source(htmlToJson(markdownToHtml(markdown) as string) as Json, 'mathBlock')).toBe(src);
  });
});

describe('a block formula is written trimmed, with no raw tag (#1445)', () => {
  // Every `<…>` is written as `&lt;…&gt;`, across a line break too.
  it.each([
    ['  \n a<b\nc>d \n  ', '$$\na&lt;b\nc&gt;d\n$$'],
    ['<img src=x\nonerror=y>', '$$\n&lt;img src=x\nonerror=y&gt;\n$$'],
  ])('%j is written as %j', (src, markdown) => {
    expect(jsonToMarkdown(doc(block(src)))).toBe(markdown);
  });
});

describe('inline math against a non-space character keeps its node over a Markdown round trip (#1554)', () => {
  // The reader opens a formula only at a token boundary or after an ASCII space and never closes one before a digit,
  // so the export writes an empty HTML comment there, which the import drops.
  const bold = [{ type: 'bold' }];
  const boldInline = (src: string): Json => ({ ...inline(src), marks: bold });
  const hardBreak: Json = { type: 'hardBreak' };
  const heading = (...content: Json[]): Json => ({ type: 'heading', attrs: { level: 2 }, content });
  const ROWS: [string, Json, string][] = [
    ['a letter before', doc(para(text('q'), inline('x'))), 'q<!---->$x$'],
    ['a letter before, mid-paragraph', doc(para(text('see q'), inline('x'), text(' here'))), 'see q<!---->$x$ here'],
    ['a digit before', doc(para(text('a 1'), inline('x'))), 'a 1<!---->$x$'],
    ['a non-ASCII letter before', doc(para(text('a é'), inline('x'))), 'a é<!---->$x$'],
    ['a no-break space before', doc(para(text('a\u00A0'), inline('x'))), 'a\u00A0<!---->$x$'],
    ['an opening parenthesis before', doc(para(text('a ('), inline('x'), text(', '), inline('y'), text(')'))), 'a (<!---->$x$, $y$)'],
    ['a slash before', doc(para(text('a/'), inline('b'))), 'a/<!---->$b$'],
    ['inline code before', doc(para(text('a '), { ...text('q'), marks: [{ type: 'code' }] }, inline('x'))), 'a `q`<!---->$x$'],
    ['a formula inside bold after a space', doc(para(text('q '), boldInline('x'), text(' z'))), 'q **$x$** z'],
    ['two adjacent formulas', doc(para(inline('a'), inline('b'))), '$a$<!---->$b$'],
    ['three adjacent formulas', doc(para(text('x '), inline('a'), inline('b'), inline('c'))), 'x $a$<!---->$b$<!---->$c$'],
    ['a formula then a digit', doc(para(text('a '), inline('x'), text('5 b'))), 'a $x$<!---->5 b'],
    ['a formula between a letter and a digit', doc(para(text('a q'), inline('x'), text('5'))), 'a q<!---->$x$<!---->5'],
    ['a formula then $ (text $ is written \\$)', doc(para(text('a '), inline('x'), text('$'))), 'a $x$\\$'],
    ['the start of a paragraph', doc(para(inline('x'), text(' y'))), '$x$ y'],
    ['after a hard break', doc(para(text('a'), hardBreak, inline('x'))), 'a  \n$x$'],
    ['after a space', doc(para(text('x '), inline('x'), text(' y'))), 'x $x$ y'],
    ['a heading', doc(heading(text('q'), inline('x'), text('5'))), '## q<!---->$x$<!---->5'],
    ['a list item', doc({ type: 'bulletList', content: [li(para(text('i'), inline('x')))] }), '- i<!---->$x$'],
    [
      'a table cell',
      doc({
        type: 'table',
        content: [
          { type: 'tableRow', content: [cell('tableHeader', text('h'))] },
          { type: 'tableRow', content: [cell('tableCell', text('n'), inline('x'), text('5'))] },
        ],
      }),
      '| h   |\n| --- |\n| n<!---->$x$<!---->5 |',
    ],
  ];
  it.each(ROWS)('%s: written as expected, byte-identical over three round trips', (_name, page, markdown) => {
    expect(jsonToMarkdown(page)).toBe(markdown);
    let current = page;
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(current).toMatchObject(page);
      expect(jsonToMarkdown(current)).toBe(markdown);
    }
  });

  // HTML the editor does not write itself (pasted or imported markup): an element that holds nothing is passed over,
  // so the separator never lands at a line start, where `<!--` would open an HTML block and the formula read as text.
  const m = (src: string): string => `<span data-type="mathInline" data-katex="true">${src}</span>`;
  const HTML_ROWS: [string, string, string, number][] = [
    ['an empty element starting a paragraph', `<p><span></span>${m('x')}</p>`, '$x$', 1],
    ['an image with no src starting a paragraph', `<p><img>${m('x')}</p>`, '$x$', 1],
    ['an empty element after a hard break', `<p>a<br><em></em>${m('x')}</p>`, 'a  \n$x$', 1],
    ['an image starting a paragraph', `<p><img src="s.png">${m('x')}</p>`, '![](s.png)$x$', 1],
    ['an image after a hard break', `<p>a<br><img src="s.png">${m('x')}</p>`, 'a  \n![](s.png)$x$', 1],
    ['an empty link starting a paragraph', `<p><a href="u"></a>${m('x')}</p>`, '[](u)$x$', 1],
    ['an empty element after a letter', `<p>q<span></span>${m('x')}</p>`, 'q<!---->$x$', 1],
    ['an empty element then a digit', `<p>${m('x')}<span><em></em></span>5</p>`, '$x$<!---->5', 1],
    ['an image with no src between formulas', `<p>${m('x')}<img>${m('y')}</p>`, '$x$<!---->$y$', 2],
    // A formula with no text writes nothing, so it is passed over like an empty element.
    ['an empty formula after a letter', `<p>ab${m('')}${m('x')}</p>`, 'ab<!---->$x$', 1],
    ['an empty formula before a digit', `<p>a ${m('x')}${m('')}5</p>`, 'a $x$<!---->5', 1],
    // A following block is not yet marked by Turndown: the walk stops at it by name.
    ['a formula before a nested list item that starts with a digit', `<ul><li>a ${m('x')}<ul><li>5 b</li></ul></li></ul>`, '- a $x$\n  - 5 b', 1],
    // Code is written as it is: no separator inside it.
    ['a formula inside inline code', `<p><code>a${m('x')}5</code></p>`, '`a$x$5`', 0],
  ];
  it.each(HTML_ROWS)('%s: written as expected, every formula reads back', (_name, html, markdown, formulas) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(findAll(htmlToJson(markdownToHtml(markdown) as string) as Json, 'mathInline')).toHaveLength(formulas);
  });

  it('an empty formula the editor inserted is passed over (CCC #1554)', () => {
    expect(jsonToMarkdown(doc(para(text('ab'), inline(''), inline('x'))))).toBe('ab<!---->$x$');
  });

  // The walk names a following block by Turndown's own list: a Turndown bump that changes it fails here.
  it("the block elements the walk names are the installed Turndown's own", () => {
    const source = readFileSync(createRequire(require.resolve('@docmost/editor-ext')).resolve('@joplin/turndown'), 'utf8');
    const list = /var blockElements = \[([^\]]+)\]/.exec(source)?.[1].match(/'[A-Z0-9]+'/g)?.map((name) => name.slice(1, -1));
    expect([...BLOCK_ELEMENTS]).toEqual(list);
  });

  // Turndown drops an empty text node before any rule runs; the walk passes over one too.
  it('an empty text node starting a paragraph writes no separator', () => {
    const dom = new (turndownJsdom())(`<x-turndown id="turndown-root"><p>${m('x')}</p></x-turndown>`);
    try {
      const root = dom.window.document.getElementById('turndown-root')!;
      const p = root.firstChild!;
      p.insertBefore(dom.window.document.createTextNode(''), p.firstChild);
      root.cloneNode = () => root;
      expect(htmlToMarkdown(root as unknown as string)).toBe('$x$');
    } finally {
      dom.window.close();
    }
  });

  // The paragraph rule writes a line-start `<!--` as `&lt;!--`, so either form there is a separator lost to text.
  it('no exported line starts with the separator (it would open an HTML block)', () => {
    const exports = [...ROWS.map(([, page]) => jsonToMarkdown(page)), ...HTML_ROWS.map(([, html]) => htmlToMarkdownReleasingDom(html))];
    const lineStarts = exports.flatMap((markdown) => markdown.split('\n')).filter((line) => /^ {0,3}(?:<|&lt;)!--/.test(line));
    expect(lineStarts).toEqual([]);
    expect(exports.filter((markdown) => markdown.includes('<!---->')).length).toBeGreaterThan(10);
  });

  it.each([
    ['costs $5 and $10', 'costs $5 and $10'],
    ['see q$x$ here', 'see q$x$ here'],
  ])('hand-written %j still reads as text', (markdown, read) => {
    const page = htmlToJson(markdownToHtml(markdown) as string) as Json;
    for (const current of [page, roundTrip(page)]) {
      expect(findAll(current, 'mathInline')).toHaveLength(0);
      expect(findAll(current, 'text').map((t) => t.text)).toEqual([read]);
    }
  });

  // CommonMark opens `**` before punctuation only after a space or punctuation: a boundary before it opens (CCC #1603).
  it('a formula inside bold right after a letter keeps its node and its bold, stable after', () => {
    const page = doc(para(text('q'), boldInline('x')));
    let current = page;
    expect(jsonToMarkdown(current)).toBe('q<!---->**<!---->$x$**');
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(current).toMatchObject(page);
      expect(jsonToMarkdown(current)).toBe('q<!---->**<!---->$x$**');
    }
  });
});

describe('known limitations of Markdown math (#1445)', () => {
  it('known limitation: block math in a table cell loses its line breaks and reads back inline, stable after', () => {
    let current = doc({
      type: 'table',
      content: [
        { type: 'tableRow', content: [cell('tableHeader', text('h'))] },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [block('a + b % comment\n+ c')] }] },
      ],
    });
    expect(jsonToMarkdown(current)).toBe('| h   |\n| --- |\n| $$ a + b % comment + c $$ |');
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(findAll(current, 'mathBlock')).toHaveLength(0);
      expect(source(current, 'mathInline')).toBe('a + b % comment + c');
      expect(jsonToMarkdown(current)).toBe('| h   |\n| --- |\n| $a + b % comment + c$ |');
    }
  });

  // marked's list tokenizer expands a tab in an item's continuation lines to the next 4-column tab stop, and the
  // item's 2-column indent is then removed: `  \tb` reads as `  b`.
  it('known limitation: a tab in a block formula in a list item reads back as spaces to its tab stop', () => {
    let current = doc({ type: 'bulletList', content: [li(para(text('i')), block('a\n\tb'))] });
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(source(current, 'mathBlock')).toBe('a\n  b');
    }
  });
});
