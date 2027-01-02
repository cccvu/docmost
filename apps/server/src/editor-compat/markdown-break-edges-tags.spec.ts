/**
 * CCC #1581, #1582 — hard breaks next to link labels and tag-like text over a Markdown round trip. Fork-owned.
 *
 * A hard break at the start or end of a link label survives the export. In a paragraph or a heading, tag-like text split
 * by a hard break, and a paragraph line that would open an HTML block, read back as text; a `<` inside a code span is
 * left as written. Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom, turndownJsdom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';
import { growth, MAX_GROWTH } from './string-work.testkit';

const read = (markdown: string): Json => htmlToJson(markdownToHtml(markdown) as string) as Json;
const roundTrip = (page: Json): Json => read(jsonToMarkdown(page));

/** Each text run with its sorted mark types and any link href. */
const marksKey = (t: Json): string =>
  (t.marks ?? [])
    .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
    .sort()
    .join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);
/** Every node type but text, in document order: the block structure and each hard break. */
const shape = (node: Json): string[] =>
  node.type === 'text' ? [] : [node.type, ...(node.content ?? []).flatMap((child) => shape(child))];

/** Two round trips of `html` give `expected` (by default `html` itself): every block, break, run, mark and href. */
const expectRoundTrip = (html: string, expected = html): void => {
  const want = htmlToJson(expected) as Json;
  let current = htmlToJson(html) as Json;
  for (let pass = 0; pass < 2; pass++) {
    current = roundTrip(current);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
};

const a = (label: string): string => `<a href="https://e.x">${label}</a>`;

describe('a hard break at the edge of a link label survives a Markdown round trip (CCC #1581)', () => {
  it.each<[string, string]>([
    ['at the start of a label, starting a paragraph', `<p>${a('<br>b')}</p>`],
    ['at the start of a label, mid-paragraph', `<p>a${a('<br>b')}</p>`],
    ['at the end of a label, mid-paragraph', `<p>${a('b<br>')}c</p>`],
    ['at the end of a label, ending a paragraph', `<p>${a('b<br>')}</p>`],
    ['at both ends of a label', `<p>x${a('<br>b<br>')}y</p>`],
    ['alone in a label', `<p>a${a('<br>')}b</p>`],
  ])('a break %s: every break, run and link survives', (_name, html) => {
    expectRoundTrip(html);
  });

  it.each<[string, string, string]>([
    ['a label starting with a break', `<p>${a('<br>b')}</p>`, '<br>[b](https://e.x)'],
    ['a label starting with a break, after text', `<p>a${a('<br>b')}</p>`, 'a<br>[b](https://e.x)'],
    ['a label ending with a break', `<p>${a('b<br>')}c</p>`, '[b](https://e.x)<br>c'],
    ['a label holding only a break', `<p>a${a('<br>')}b</p>`, 'a<br>b'],
    ['a label holding only two breaks', `<p>a${a('<br><br>')}b</p>`, 'a<br><br>b'],
    ['a bare-URL label ending with a break', `<p>${a('https://e.x<br>')}c</p>`, '<https://e.x><br>c'],
    ['a bold label ending with a break', `<p>a${a('<strong>b</strong><br>')}c</p>`, 'a[**b**](https://e.x)<br>c'],
    ['a label starting with a break, then bold', `<p>a${a('<br><strong>b</strong>')}c</p>`, 'a<br>[**b**](https://e.x)c'],
  ])('%s is written with the break outside the link', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it.each<[string, string, string]>([
    ['a break in the middle of a label', `<p>${a('a<br>b')}</p>`, '[a  <br>b](https://e.x)'],
    ['an empty label', `<p>a${a('')}b</p>`, 'a[](https://e.x)b'],
    ['a label holding only a space', `<p>a ${a(' ')}b</p>`, 'a [](https://e.x)b'],
  ])('%s is written as before', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });
});

describe('tag-like text split by a hard break reads back as text (CCC #1582)', () => {
  it.each<[string, string]>([
    ['an opening tag with an attribute', '<p>&lt;span<br>title="x"&gt;</p>'],
    ['a self-closing tag', '<p>&lt;x<br>/&gt;</p>'],
    ['a tag mid-paragraph', '<p>a &lt;span<br>title="x"&gt; b</p>'],
    ['a comment', '<p>&lt;!-- a<br>b --&gt;</p>'],
    ['a comment mid-paragraph', '<p>a &lt;!-- b<br>c --&gt;</p>'],
    ['a quoted value holding >', '<p>&lt;a<br>title="1&gt;2"&gt;</p>'],
    ['a quoted value split by the break', '<p>a &lt;a title="x<br>&gt;y"&gt;</p>'],
    ['a closing tag', '<p>&lt;/span<br>&gt;</p>'],
    ['a processing instruction', '<p>&lt;?x<br>?&gt;</p>'],
    ['a processing instruction mid-paragraph', '<p>a &lt;?x<br>?&gt;</p>'],
    ['a declaration', '<p>&lt;!DOCTYPE<br>x&gt;</p>'],
    ['a declaration mid-paragraph', '<p>a &lt;!DOCTYPE<br>x&gt;</p>'],
    ['a declaration that the break itself would close', '<p>a &lt;!x y<em><br></em>z</p>'],
    ['CDATA', '<p>&lt;![CDATA[a<br>b]]&gt;</p>'],
    ['CDATA mid-paragraph', '<p>a &lt;![CDATA[b<br>c]]&gt;</p>'],
    ['a tag in a list item', '<ul><li><p>&lt;span<br>title="x"&gt;</p></li></ul>'],
    ['a tag inside italic text', '<p><em>&lt;span<br>title="x"&gt;</em></p>'],
    ['a block tag name starting a paragraph, never closed', '<p>&lt;div<br>ordinary text</p>'],
    ['a block tag name starting a later line', '<p>a<br>&lt;div x</p>'],
    ['an unclosed comment, then a paragraph', '<p>&lt;!-- note</p><p>after</p>'],
    ['an unclosed <pre, then a paragraph', '<p>&lt;pre is cool</p><p>after</p>'],
    [
      'an autolink with a quote, then a break and a >',
      '<p>See <a href="https://en.wikipedia.org/wiki/Hawai\'i">https://en.wikipedia.org/wiki/Hawai\'i</a>, it\'s nice<br>a &gt; b</p>',
    ],
    ['a tag after inline code, its quoted value holding an escaped backtick', '<p><code>c</code> &lt;img src="`<br>" onerror=alert(1)&gt;</p>'],
    ['a tag whose quoted value holds inline code', '<p>&lt;img src="<code>c</code><br>" onerror=alert(1)&gt;</p>'],
    ['a processing instruction holding inline code', '<p>a &lt;?p <code>c</code><br>?&gt; y</p>'],
    ['a span whose quoted value holds inline code', '<p>&lt;span title="<code>c</code><br>"&gt; x</p>'],
    ['a tag split by a break in a heading', '<h2>&lt;img src="<br>" onerror=alert(1)&gt;</h2>'],
    ['a link tag split by a break in a heading', '<h2>&lt;a title="<br>" href="javascript:alert(1)"&gt;x</h2>'],
    ['a comment split by a break in a heading', '<h3>&lt;!-- a<br>b --&gt;</h3>'],
    ['a tag split by a break in a heading with inline code', '<h2><code>&lt;b</code> &lt;img src="<br>" onerror=alert(1)&gt;</h2>'],
  ])('%s: the text and every break come back', (_name, html) => {
    expectRoundTrip(html);
  });

  // A backtick the converter writes outside code would pair with a later code span, so the split tag between them would
  // count as code: a link writes none (its href as `%60`, which marked writes on read-back anyway).
  const split = '&lt;img src="<br>" onerror=alert(1)&gt; <code>c</code>';
  it.each<[string, string]>([
    ['a relative href', `<p><a href="/a\`b">x</a> ${split}</p>`],
    ['an https href', `<p><a href="https://e.x/a\`b">x</a> ${split}</p>`],
    ['a title', `<p><a href="/x" title="t\`u">x</a> ${split}</p>`],
    ['a title holding a backslash', `<p><a href="/x" title="t\\\`u">x</a> ${split}</p>`],
    ['a URL label equal to its href', `<p><a href="https://e.x/a\`b">https://e.x/a\`b</a> ${split}</p>`],
    ['a URL label with text right after it', `<p><a href="https://e.x/a\`b">https://e.x/a\`b</a>x ${split}</p>`],
    ['a heading', `<h2><a href="/a\`b">x</a> ${split}</h2>`],
    ['a link with no backtick, the tag right after it', '<p><a href="https://e.x">x</a>&lt;img src="<br>" onerror=alert(1)&gt;</p>'],
    ['a URL link with text right after it', '<p><a href="https://e.x">https://e.x</a>&lt;img src="<br>" onerror=alert(1)&gt;</p>'],
    ['a link with a URL label', '<p><a href="/y">https://e.x</a>&lt;img src="<br>" onerror=alert(1)&gt;</p>'],
  ])('a split tag after a link with a backtick in %s reads back as text', (_name, html) => {
    expectRoundTrip(html, html.replace(/(href="[^"]*)`/g, '$1%60'));
    expect(md(htmlToMarkdownReleasingDom(html))).not.toMatch(/<img\s/);
  });

  it('an image is a block, so its src never shares a paragraph with a split tag and inline code', () => {
    const page = htmlToJson(`<p>x <img src="/a\`b" title="t\`" alt="a\`"> ${split}</p>`) as Json;
    expect(md(jsonToMarkdown(page))).not.toMatch(/<img\s[^>]*onerror/);
  });

  it.each<[string, string, string]>([
    ['an href', '<p><a href="/a`b">x</a></p>', '[x](/a%60b)'],
    ['an href and a title', '<p><a href="https://e.x/a`b" title="t`u">x</a> y</p>', '[x](https://e.x/a%60b "t\\`u") y'],
    ['a title holding a backslash', '<p><a href="/x" title="t\\`u">x</a></p>', '[x](/x "t\\\\\\`u")'],
    ['a title equal to its href', '<p><a href="/a`b" title="/a`b">x</a></p>', '[x](/a%60b)'],
    ['a URL label equal to its href', '<p><a href="https://e.x/a`b">https://e.x/a`b</a></p>', '[https://e.x/a\\`b](https://e.x/a%60b)'],
    ['a URL label with text right after it', '<p><a href="https://e.x/a`b">https://e.x/a`b</a>x</p>', '[https://e.x/a\\`b](https://e.x/a%60b)x'],
    ['a dropped href, its label equal to it', '<p><a href="javascript:`x">javascript:`x</a> y</p>', 'javascript:\\`x y'],
  ])('a link with a backtick in %s is written with no raw backtick', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it.each<[string, string, string]>([
    ['a tag in a paragraph', '<p>&lt;img src="<br>" onerror=alert(1)&gt;</p>', 'img'],
    ['a tag holding inline code', '<p>&lt;img src="<code>c</code><br>" onerror=alert(1)&gt;</p>', 'img'],
    ['a tag in a heading', '<h2>&lt;img src="<br>" onerror=alert(1)&gt;</h2>', 'img'],
    ['a link tag in a heading', '<h2>&lt;a title="<br>" href="javascript:alert(1)"&gt;x</h2>', 'a'],
    // The URL is ended before the `&lt;` (CCC #1587), which would otherwise join it.
    ['a tag right after a bare URL', '<p>https://e.x&lt;img src="<br>" onerror=alert(1)&gt;</p>', 'img'],
  ])('%s reads back with no raw element', (_name, html, element) => {
    expect(md(htmlToMarkdownReleasingDom(html))).not.toMatch(new RegExp(`<${element}\\s`));
  });

  // A table cell's break is written as a space.
  it.each<[string, string]>([
    ['a break', '<br>'],
    ['a marked break', '<em><br></em>'],
  ])('a tag split by %s in a table cell reads back as text', (_name, br) => {
    const markdown = htmlToMarkdownReleasingDom(
      `<table><tbody><tr><th><p>h</p></th></tr><tr><td><p>&lt;span${br}title="x"&gt;</p></td></tr></tbody></table>`,
    );
    expect(runs(read(markdown))).toEqual(['"h"[]', `${JSON.stringify('<span title="x">')}[]`]);
  });

  // CCC #1588: every text `<` is written `&lt;`, split by a break or not; a `>` is written as before.
  it.each<[string, string, string]>([
    ['a heading with a name and a break', '<h2>&lt;span<br>title="x"&gt;</h2>', '## &lt;span<br>title="x">'],
    ['a heading with a break and no tag-like text', '<h2>a &lt; b<br>c &gt; d</h2>', '## a &lt; b<br>c > d'],
    ['a < that opens nothing', '<p>a&lt;b<br>c</p>', 'a&lt;b  \nc'],
    ['an unclosed non-block tag on a later line', '<p>a<br>&lt;span x</p>', 'a  \n&lt;span x'],
    ['a < right after a bare URL (CCC #1587: the URL ends before it)', '<p>https://e.x&lt;b</p>', '<https://e.x>&lt;b'],
  ])('%s is written with its text < as &lt;', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it.each<[string, string, string]>([
    ['a heading holding inline code', '<h2>a<code>&lt;b</code> c<br>d&gt;</h2>', '## a`<b` c<br>d>'],
    [
      'an autolink with a quote, then a break and a >',
      "<p><a href=\"https://e.x/a'b\">https://e.x/a'b</a>, it's<br>a &gt; b</p>",
      "<https://e.x/a'b>, it's  \na > b",
    ],
    ['a pair Turndown already escapes', '<p>&lt;b&gt;</p>', '&lt;b&gt;'],
    ['a code span holding <span, then text', '<p><code>&lt;span</code><br>title="x"&gt;</p>', '`<span`  \ntitle="x">'],
    ['a code span holding <!--, then a closer', '<p><code>&lt;!--</code> a<br>b --&gt;</p>', '`<!--` a  \nb -->'],
    ['sup content with a break inside', '<p><sup>a<br>b</sup></p>', '<sup>a  \nb</sup>'],
  ])('%s is written as before', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  // CCC #1592: a leading break goes outside the converter's own inline HTML, so no line holds only an open tag.
  it('sup content starting with a break is written with the break before <sup>', () => {
    expect(htmlToMarkdownReleasingDom('<p><sup><br>a</sup></p>')).toBe('<br><sup>a</sup>');
    expectRoundTrip('<p><sup><br>a</sup></p>');
  });
});

interface ParagraphMarkdownModule {
  escapeTagsAcrossBreaks(content: string, hasInlineCode: boolean, heading?: boolean): string;
  paragraphMarkdown(content: string, node: HTMLElement, br: string): string;
  headingMarkdown(content: string, node: HTMLElement): string;
  BLOCK_TAG_NAMES: readonly string[];
  tagEscapeScannedSteps(): number;
}

describe('the paragraph and heading tag escape (CCC #1582)', () => {
  let loaded: ParagraphMarkdownModule | undefined;
  let loadError: unknown;
  beforeAll(() => {
    try {
      loaded = require('@docmost/editor-ext/dist/lib/ccc/markdown/paragraph-markdown') as ParagraphMarkdownModule;
    } catch (error) {
      loadError = error;
    }
  });
  const mod = (): ParagraphMarkdownModule => {
    if (!loaded) throw loadError;
    return loaded;
  };

  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  // jest's require (not fromEditorExt's) so jest transforms marked's ESM build; the path is the one editor-ext loads.
  const { Lexer } = require(fromEditorExt.resolve('marked')) as {
    Lexer: {
      rules: {
        inline: Record<'gfm' | 'breaks', { tag: RegExp; code: RegExp; escape: RegExp }>;
        block: { gfm: { html: RegExp } };
      };
    };
  };

  // The escape follows marked's grammar by hand: a marked bump that changes one of these rules reds these pins.
  it("pins marked's inline tag rule", () => {
    const source =
      '^<!--(?:-?>|[\\s\\S]*?-->)|^<\\/[a-zA-Z][a-zA-Z0-9-]*\\s*>|^<[a-zA-Z][a-zA-Z0-9-]*(?:\\s+[a-zA-Z:_][\\w.:-]*' +
      '(?:\\s*=\\s*"[^"]*"|\\s*=\\s*\'[^\']*\'|\\s*=\\s*[^\\s"\'=<>`]+)?)*?\\s*\\/?>|^<\\?[\\s\\S]*?\\?>' +
      '|^<![a-zA-Z]+\\s[\\s\\S]*?>|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>';
    expect(Lexer.rules.inline.gfm.tag.source).toBe(source);
    expect(Lexer.rules.inline.breaks.tag.source).toBe(source);
  });

  it("pins marked's code span and backslash escape rules (codeSpans pairs runs as they do)", () => {
    for (const rules of [Lexer.rules.inline.gfm, Lexer.rules.inline.breaks]) {
      expect(rules.code.source).toBe('^(`+)([^`]|[^`][\\s\\S]*?[^`])\\1(?!`)');
      expect(rules.escape.source).toBe('^\\\\([!"#$%&\'()*+,\\-./:;<=>?@\\[\\]\\\\^_`{|}~])');
    }
  });

  it("BLOCK_TAG_NAMES is the tag list of marked's block html rule", () => {
    const list = /<\\\/\?\((address\|[^)]*)\)/.exec(Lexer.rules.block.gfm.html.source);
    expect(list).not.toBeNull();
    const expand = (names: readonly string[]): string[] =>
      names.flatMap((n) => (n === 'h[1-6]' ? [1, 2, 3, 4, 5, 6].map((level) => `h${level}`) : [n])).sort();
    expect(expand(mod().BLOCK_TAG_NAMES)).toEqual(expand(list![1].split('|')));
  });

  it.each<[string, string, string]>([
    ['a tag with a newline inside', '<span  \ntitle="x">', '&lt;span  \ntitle="x">'],
    ['a tag with a <br> inside', 'a<x<br>/>', 'a&lt;x<br>/>'],
    ['a tag with a <br/> inside', 'a<x<br/>/>', 'a&lt;x<br/>/>'],
    ['a closing tag', 'a</span  \n>', 'a&lt;/span  \n>'],
    ['a name holding digits and -', 'a<x1-y  \n>', 'a&lt;x1-y  \n>'],
    ['a quoted value holding > before the break', 'a<a t=">"  \n>', 'a&lt;a t=">"  \n>'],
    ['a single-quoted value split by the break', "a<a t='x  \n>y'>", "a&lt;a t='x  \n>y'>"],
    ['only the inner of two candidates', 'a<b <c  \n>', 'a<b &lt;c  \n>'],
    ['a comment', 'a<!-- b  \nc -->', 'a&lt;!-- b  \nc -->'],
    ['a processing instruction', 'a<?x  \n?>', 'a&lt;?x  \n?>'],
    ['a declaration', 'a<!X  \ny>', 'a&lt;!X  \ny>'],
    ["a declaration closed by the break's own >", 'a<!x y<br>z', 'a&lt;!x y<br>z'],
    ['CDATA', 'a<![CDATA[x  \n]]>', 'a&lt;![CDATA[x  \n]]>'],
    ['a < after an even run of backslashes', '\\\\<b  \n>', '\\\\&lt;b  \n>'],
    ['a < after a bare URL and a space', 'https://e.x <b  \nc>', 'https://e.x &lt;b  \nc>'],
    ['a < right after a bare URL', 'https://e.x<b  \nc>', 'https://e.x&lt;b  \nc>'],
    ['a < right after a www. URL', 'www.e.x<b  \nc>', 'www.e.x&lt;b  \nc>'],
    ['a < right after a link', '[x](https://e.x)<b  \nc>', '[x](https://e.x)&lt;b  \nc>'],
    ['a < right after an autolink', '<https://e.x><b  \nc>', '<https://e.x>&lt;b  \nc>'],
    ['a block tag at the content start', '<div\nordinary', '&lt;div\nordinary'],
    ['a block tag on a later line', 'a  \n<div x', 'a  \n&lt;div x'],
    ['a closing block tag', '</div>', '&lt;/div>'],
    ['a block tag after 3 spaces', '   <TABLE', '   &lt;TABLE'],
    ['a heading tag', '<h1/>', '&lt;h1/>'],
    ['<pre at the start', '<pre is cool', '&lt;pre is cool'],
    ['<script at the start', '<script', '&lt;script'],
    ['an unclosed comment at the start', '<!-- n', '&lt;!-- n'],
    ['an unclosed declaration at the start', '<!x', '&lt;!x'],
    ['an unclosed processing instruction at the start', '<?x', '&lt;?x'],
  ])('escapes %s', (_name, content, expected) => {
    expect(mod().escapeTagsAcrossBreaks(content, false)).toBe(expected);
  });

  it.each<[string, string]>([
    // marked's tag names hold only letters, digits and `-`.
    ['a closing tag whose name holds a colon', 'a</x:y  \n>'],
    ['a name holding _', 'a<x1_-y  \n>'],
    ['a < that never closes', 'a<b  \nc'],
    ['a tag with no break inside', '<b>x</b>  \ny'],
    ['a non-block tag never closed at a line start', 'a  \n<span x'],
    ['a type-7 block the converter writes', '<sup>  \na</sup>'],
    ['a longer name than a block tag', '<divx'],
    ['a block tag mid-line, never closed', 'a <div x'],
    ['an unclosed comment mid-line', 'a<!-- b  \nc'],
    ['a short comment, already closed', 'a<!-->  \nb-->'],
    ['a quote that never closes', 'a<a t="  \n>'],
    ['a < after an odd run of backslashes', '\\<b  \n>'],
    ['a < before a space or digit', 'a < b  \n> 1<2  \n>'],
    ['an already escaped &lt;', '&lt;span  \ntitle="x">'],
    ['an autolink holding a quote, then a break and a >', "<https://e.x/a'b>, it's  \n>"],
    ['a mailto autolink, then a break and a >', 'a <mailto:x@e.x> b  \n>'],
    ['a name then a character no tag takes', 'a<x.y  \n> a<x:y  \n> a<x"  \n>'],
    ['a closing tag name then /', 'a</x/  \n>'],
  ])('leaves %s unchanged', (_name, content) => {
    expect(mod().escapeTagsAcrossBreaks(content, false)).toBe(content);
  });

  it.each<[string, string, string]>([
    ['a < inside a code span', '`<!--` a  \nb -->', '`<!--` a  \nb -->'],
    ['a < inside a code span that a backslash ends', '`a\\` <b  \n>`', '`a\\` &lt;b  \n>`'],
    ['a < before a code span in a quoted value', '<img src="`c`  \n" x>', '&lt;img src="`c`  \n" x>'],
    ['a < after a code span', '`c` <img src="\\`  \n" x>', '`c` &lt;img src="\\`  \n" x>'],
    ['a processing instruction holding a code span', 'a <?p `c`  \n?> y', 'a &lt;?p `c`  \n?> y'],
    ['a < after an escaped backtick, which opens nothing', '\\` <b  \n> `x`', '\\` &lt;b  \n> `x`'],
    ['a < inside a span an escaped run opens one shorter', '\\``<b  \n>`', '\\``<b  \n>`'],
    ['a < after a run with no closer of its length', '``a` <b  \n>', '``a` &lt;b  \n>'],
    ['a < inside a span after a run with no closer', '``a` <b  \n>`', '``a` <b  \n>`'],
    ['a < between two code spans', '`a` <b  \n> `c`', '`a` &lt;b  \n> `c`'],
  ])('with inline code, %s', (_name, content, expected) => {
    expect(mod().escapeTagsAcrossBreaks(content, true)).toBe(expected);
  });

  it('without inline code, a < between backticks is scanned', () => {
    expect(mod().escapeTagsAcrossBreaks('`<!--` a  \nb -->', false)).toBe('`&lt;!--` a  \nb -->');
  });

  it.each<[string, string, string]>([
    ['a tag split by a <br> in a quoted value', '<img src="<br>" x>', '&lt;img src="<br>" x>'],
    ['a comment split by a <br>', 'a<!-- b<br>c -->', 'a&lt;!-- b<br>c -->'],
    ['a name followed by a <br>', '<span<br>title="x">', '<span<br>title="x">'],
    ['a <br> outside quotes', 'a<b x<br>y>', 'a<b x<br>y>'],
    ['a block tag at the start', '<div x<br>y', '<div x<br>y'],
    ['a < inside a code span', '`<img src="`<br>" x>', '`<img src="`<br>" x>'],
  ])('in a heading, %s', (_name, content, expected) => {
    expect(mod().escapeTagsAcrossBreaks(content, true, true)).toBe(expected);
  });

  it('paragraphMarkdown and headingMarkdown escape split tags and read inline code from the node', () => {
    const Dom = turndownJsdom();
    const dom = new Dom('<p id="plain">x</p><p id="code"><code>x</code></p>');
    try {
      const node = (id: string): HTMLElement => dom.window.document.getElementById(id)!;
      const { paragraphMarkdown, headingMarkdown } = mod();
      expect(paragraphMarkdown('  \nb', node('plain'), '  ')).toBe('<br>b');
      expect(paragraphMarkdown('  \n', node('plain'), '  ')).toBe('');
      expect(paragraphMarkdown('<span  \ntitle="x">  \n', node('plain'), '  ')).toBe('&lt;span  \ntitle="x"><br>');
      expect(paragraphMarkdown('`<!--` a  \nb -->', node('code'), '  ')).toBe('`<!--` a  \nb -->');
      expect(paragraphMarkdown('`<!--` a  \nb -->', node('plain'), '  ')).toBe('`&lt;!--` a  \nb -->');
      expect(headingMarkdown('<span<br>title="x">', node('plain'))).toBe('<span<br>title="x">');
      expect(headingMarkdown('<img src="<br>" x>', node('plain'))).toBe('&lt;img src="<br>" x>');
      expect(headingMarkdown('`<a title="`<br>"> `b`', node('code'))).toBe('`<a title="`<br>"> `b`');
      expect(headingMarkdown('`<a title="`<br>"> `b`', node('plain'))).toBe('`&lt;a title="`<br>"> `b`');
    } finally {
      dom.window.close();
    }
  });

  // Inputs shaped as Turndown writes a paragraph or a heading: each text piece escaped on its own (a same-line `<…>`
  // pair included), inline code as written, links with a backtick in their href or title as the converter writes them,
  // stray backtick runs raw (no writer emits one; they exercise the pairing), lines joined by breaks. The read-back must
  // hold no more of any element or comment than it does with every text `<` escaped, and with no stray run its code
  // spans must be the code written. A line that reads as raw HTML on its own is left out: no break splits it.
  it.each<[string, boolean, boolean, boolean]>([
    ['a paragraph', false, false, false],
    ['a paragraph with inline code', false, true, false],
    ['a paragraph with inline code after a link with backticks', false, true, true],
    ['a heading', true, false, false],
    ['a heading with inline code', true, true, false],
    ['a heading with inline code after a link with backticks', true, true, true],
  ])('a randomized sweep of %s reads no raw HTML back and keeps code as written', (_name, heading, withCode, withLinks) => {
    const Turndown = fromEditorExt('@joplin/turndown') as new () => { escape(text: string): string };
    const turndown = new Turndown();
    const textNode = (s: string): string => turndown.escape(s).replace(/<(.+?)>/g, '&lt;$1&gt;');

    type Segment = { kind: 'text' | 'stray' | 'link'; source: string } | { kind: 'code'; source: string; inner: string };
    const links = [
      '<a href="/a`b">x</a>',
      '<a href="https://e.x/a`b" title="t`u">x</a>',
      '<a href="https://e.x/a`b">https://e.x/a`b</a>',
      '<a href="/x" title="t\\`u">x</a>',
    ].map((html) => htmlToMarkdownReleasingDom(`<p>${html}</p>`));
    const alphabet = ['<', '<', '<', '>', '>', 'a', 'a', '/', '!', '-', '?', '"', "'", '=', ' ', '`', '\\'];
    const fragments = ['<!--', '-->', '<a ', '</a', '<?', '?>', '<!a', '<div'];
    const codes: [string, string][] = [
      ['`x<y`', 'x<y'],
      ['`a`', 'a'],
      ['`<a`', '<a'],
      ['`<!--`', '<!--'],
      ['`"`', '"'],
      ['`>`', '>'],
      ['``a`b``', 'a`b'],
    ];
    const breaks = ['\n', '<br>'];
    let seed = heading ? 15821 : 1582;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >>> 16) % n;
    };
    const prefix = heading ? '## ' : '';
    const breakAs = (b: string): string => (heading || b === '<br>' ? '<br>' : '  \n');

    const Dom = turndownJsdom();
    const dom = new Dom('');
    try {
      const template = dom.window.document.createElement('template');
      const parse = (markdown: string): DocumentFragment => {
        template.innerHTML = md(prefix + markdown);
        return template.content;
      };
      const nodes = (markdown: string): Map<string, number> => {
        const found = new Map<string, number>();
        const add = (name: string): void => {
          found.set(name, (found.get(name) ?? 0) + 1);
        };
        const walk = (at: Node): void => {
          if (at.nodeType === 1) add(at.nodeName.toLowerCase());
          if (at.nodeType === 8) add('#comment');
          at.childNodes.forEach(walk);
        };
        walk(parse(markdown));
        return found;
      };
      const codeTexts = (markdown: string): string[] =>
        Array.from(parse(markdown).querySelectorAll('code')).map((c) => c.textContent ?? '');
      const extra = (markdown: string, allowed: Map<string, number>): string[] =>
        [...nodes(markdown)].filter(([name, count]) => count > (allowed.get(name) ?? 0)).map(([name]) => name);

      const write = (line: Segment[], escapeText: boolean): string =>
        line
          .map((s) => (s.kind !== 'text' ? s.source : escapeText ? textNode(s.source).replace(/</g, '&lt;') : textNode(s.source)))
          .join('');
      const rawOnItsOwn = (line: Segment[]): boolean => extra(`x ${write(line, false)}`, nodes(`x ${write(line, true)}`)).length > 0;

      const failures: string[] = [];
      let rawUnescaped = 0;
      let codeChecked = 0;
      // A heading's break is `<br>`, which ends a tag outside quotes, so fewer inputs reach a split tag there; a link
      // takes a share of the inputs too.
      for (let i = 0; i < (heading ? 3000 : withLinks ? 1200 : 600); i++) {
        const lines: Segment[][] = [withLinks ? [{ kind: 'link', source: links[random(links.length)] }] : []];
        const joins: string[] = [];
        for (let j = 2 + random(14); j > 0; j--) {
          const line = lines[lines.length - 1];
          const pick = random(withCode ? 10 : 8);
          if (pick === 0) {
            joins.push(breakAs(breaks[random(2)]));
            lines.push([]);
          } else if (pick === 8) {
            const [source, inner] = codes[random(codes.length)];
            line.push({ kind: 'code', source, inner });
          } else if (pick === 9 && withLinks && random(2) === 0) {
            line.push({ kind: 'link', source: links[random(links.length)] });
          } else if (pick === 9 && random(4) === 0) {
            line.push({ kind: 'stray', source: '`'.repeat(1 + random(2)) });
          } else {
            const token = random(3) === 0 ? fragments[random(fragments.length)] : alphabet[random(alphabet.length)];
            const last = line[line.length - 1];
            if (last?.kind === 'text') last.source += token;
            else line.push({ kind: 'text', source: token });
          }
        }
        // Turndown collapses a text node's spaces and trims them at a break.
        const kept: Segment[][] = [];
        const keptJoins: string[] = [];
        lines.forEach((line, l) => {
          const segments = line
            .map((s) => (s.kind === 'text' ? { ...s, source: s.source.replace(/ +/g, ' ') } : s))
            .map((s, k, all) =>
              s.kind !== 'text' ? s : { ...s, source: k === 0 ? s.source.trimStart() : k === all.length - 1 ? s.source.trimEnd() : s.source },
            )
            .filter((s) => s.source !== '');
          if (!segments.length || rawOnItsOwn(segments)) return;
          if (kept.length) keptJoins.push(joins[l - 1] ?? '<br>');
          kept.push(segments);
        });
        const join = (escapeText: boolean): string =>
          kept.map((line, l) => (l ? keptJoins[l - 1] : '') + write(line, escapeText)).join('');
        const content = join(false);
        const reference = join(true);
        const allowed = nodes(reference);
        if (extra(content, allowed).length) rawUnescaped++;
        const out = mod().escapeTagsAcrossBreaks(content, withCode, heading);
        if (extra(out, allowed).length) failures.push(`raw: ${JSON.stringify(content)} -> ${JSON.stringify(out)}`);
        const written = kept.flat();
        if (withCode && !written.some((s) => s.kind === 'stray')) {
          const inners = written.flatMap((s) => (s.kind === 'code' ? [s.inner] : []));
          if (JSON.stringify(codeTexts(reference)) === JSON.stringify(inners)) {
            codeChecked++;
            if (JSON.stringify(codeTexts(out)) !== JSON.stringify(inners)) {
              failures.push(`code: ${JSON.stringify(content)} -> ${JSON.stringify(out)}`);
            }
          }
        }
      }
      expect(rawUnescaped).toBeGreaterThan(20); // the sweep does reach the shapes it is for
      if (withCode) expect(codeChecked).toBeGreaterThan(200);
      expect(failures.slice(0, 5)).toEqual([]);
    } finally {
      dom.window.close();
    }
  });

  // Linear by step count, never by time: the counter (`tagEscapeScannedSteps`) is exact, so load cannot move it. It
  // counts the main loop's positions and the characters `codeSpans`, `unescapedAt` and `opensHtmlBlock` read. Not
  // counted: built-ins whose work is constant per call (`startsWith` with a constant, a one-character regex test, the
  // sticky `BLOCK_START`, whose longest alternative is a fixed length) or linear once per call (`includes`, the final
  // slices, which are disjoint).
  // Steps per character: 2 for linear steps however the lengths grow (distinct backtick runs grow quadratically).
  const growthPerChar = (steps: number[], lengths: number[]): number => (2 * growth(steps)) / growth(lengths);
  // Per character: 1 main-loop step; at most 1 backslash or space walked back (each run of them precedes one `<` or
  // backtick); in `codeSpans`, 1 scanned, 1/2 for its runs (two runs have a character between them) and at most 1 filled
  // (spans are disjoint). So 4.5.
  const MAX_STEPS_PER_CHAR = 5;
  const FLAGS: [boolean, boolean][] = [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ];
  const stepsOf = (content: string, hasInlineCode: boolean, heading: boolean): number => {
    const { escapeTagsAcrossBreaks, tagEscapeScannedSteps } = mod();
    const before = tagEscapeScannedSteps();
    escapeTagsAcrossBreaks(content, hasInlineCode, heading);
    return tagEscapeScannedSteps() - before;
  };

  const N = 2_000;
  const distinctRuns = (count: number): string =>
    Array.from({ length: count }, (_v, k) => `${'`'.repeat(k + 1)}<a\n`).join('');
  it.each<[string, (n: number) => string]>([
    ['repeated <a', (n) => '<a'.repeat(n * 2)],
    ['repeated <a and a space', (n) => '<a '.repeat(n)],
    ['repeated <a and a break', (n) => '<a<br>'.repeat(n)],
    ['repeated <a, a newline, then one closer', (n) => `${'<a \n'.repeat(n)}>`],
    ['repeated double quotes', (n) => `<a ${'"'.repeat(n * 3)}`],
    ['repeated quoted openers', (n) => '<a "'.repeat(n)],
    ['alternating quoted openers', (n) => `<a '<a "`.repeat(n)],
    ['repeated <br>', (n) => '<br>'.repeat(n)],
    ['a long attribute run', (n) => `<a ${'x="1" '.repeat(n)}`],
    ['a long quoted run of breaks', (n) => `<a x="${'<br>'.repeat(n)}"`],
    ['repeated quoted <br> in tags', (n) => '<a x="<br>" '.repeat(n / 2)],
    ['repeated names before a <br>', (n) => '<abc<br>'.repeat(n / 2)],
    ['one long tag name', (n) => `<${'a'.repeat(n * 2)}\n>`],
    ['one long closing tag name', (n) => `</${'a:'.repeat(n)}\n>`],
    ['repeated unclosed <!--', (n) => 'a<!--\n'.repeat(n)],
    ['repeated <!-- with one closer', (n) => `${'<!-- '.repeat(n)}\n-->`],
    ['repeated <?', (n) => 'a<?\n'.repeat(n)],
    ['repeated <![CDATA[', (n) => 'a<![CDATA[\n'.repeat(n / 2)],
    ['repeated <!a', (n) => 'a<!a \n'.repeat(n)],
    ['repeated < and a backtick', (n) => `${'<a '.repeat(n)}\``],
    ['repeated <!-- and backticks', (n) => '<!--`\n-->'.repeat(n / 2)],
    ['repeated code spans holding <a', (n) => '`<a`<a\n'.repeat(n / 2)],
    ['alternating backtick runs of 1 and 2', (n) => '`<a``<a\n'.repeat(n / 2)],
    ['repeated escaped backticks', (n) => '\\`<a \n'.repeat(n / 2)],
    ['backtick runs of distinct lengths', (n) => distinctRuns(n / 20)],
    ['backtick runs of distinct lengths, then their closers', (n) => distinctRuns(n / 20) + distinctRuns(n / 20)],
    ['repeated bare URLs before <', (n) => 'https://e.x<b '.repeat(n / 2)],
    ['one long bare URL run', (n) => `${'https://a.'.repeat(n / 2)}<b\n>`],
    ['repeated backslashes before <', (n) => `${'\\'.repeat(n)}<a\n`.repeat(3)],
    ['repeated backslashes before a backtick', (n) => `${'\\'.repeat(n)}\`<a\n`.repeat(3)],
  ])('%s takes linear steps', (_name, build) => {
    const contents = [N, 2 * N, 4 * N].map(build);
    const lengths = contents.map((c) => c.length);
    const failures: string[] = [];
    for (const [hasInlineCode, heading] of FLAGS) {
      const steps = contents.map((c) => stepsOf(c, hasInlineCode, heading));
      const flags = `code=${hasInlineCode} heading=${heading}`;
      if (steps.some((s, k) => s > MAX_STEPS_PER_CHAR * lengths[k])) failures.push(`${flags}: ${steps} steps for ${lengths}`);
      const growth = growthPerChar(steps, lengths);
      if (!(growth <= MAX_GROWTH)) failures.push(`${flags}: growth ${growth}`);
    }
    expect(failures).toEqual([]);
  });

  it('the measurement itself: the escape over every prefix grows quadratically', () => {
    const over = (m: number): number => {
      const content = '<a '.repeat(m);
      let steps = 0;
      for (let end = 1; end <= content.length; end++) steps += stepsOf(content.slice(0, end), true, false);
      return steps;
    };
    expect(growthPerChar([over(100), over(200), over(400)], [300, 600, 1200])).toBeGreaterThan(3);
  });
});
