/**
 * Inline and block math keep their source over a Markdown round trip. Fork-owned; the reader is `mathSourceHtml`
 * (editor-ext `ccc/markdown/math-source.ts`), the inverse of the export's escaping, and the math nodes' `text` attribute
 * reads the element text. A block formula keeps its line breaks (`keepMathBlockSource`, `ccc/markdown/math-block-source.ts`).
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { createRequire } from 'node:module';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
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
    ['a $$x$$ b', '<p>a </p>\n<div data-type="mathBlock" data-katex="true">x</div><p> b</p>\n'],
    ['a$$x$$ and $$y$$', '<p>a</p>\n<div data-type="mathBlock" data-katex="true">x</div><p> and </p>\n<div data-type="mathBlock" data-katex="true">y</div>'],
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
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
    g.DOMParser = new (fromTurndown('jsdom').JSDOM)('').window.DOMParser;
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
      expect(source(current, 'mathInline')).toBe('$ a + b % comment + c $');
      expect(jsonToMarkdown(current)).toBe('| h   |\n| --- |\n| $\\$ a + b % comment + c \\$$ |');
    }
  });

  // A closing `$` directly before a digit does not close a formula (the pandoc rule).
  it('known limitation: an inline formula directly followed by a digit reads back as plain text', () => {
    let current = doc(para(text('a '), inline('x'), text('5 b')));
    expect(jsonToMarkdown(current)).toBe('a $x$5 b');
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(findAll(current, 'mathInline')).toHaveLength(0);
      expect(findAll(current, 'text').map((t) => t.text)).toEqual(['a $x$5 b']);
    }
  });

  // marked's list tokenizer expands every tab in an item's continuation lines to 4 spaces.
  it('known limitation: a tab in a block formula in a list item reads back as 4 spaces', () => {
    let current = doc({ type: 'bulletList', content: [li(para(text('i')), block('a\n\tb'))] });
    for (let pass = 0; pass < 3; pass++) {
      current = roundTrip(current);
      expect(source(current, 'mathBlock')).toBe('a\n    b');
    }
  });
});
