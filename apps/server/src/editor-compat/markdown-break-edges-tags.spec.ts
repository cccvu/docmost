/**
 * CCC #1581, #1582 — hard breaks next to link labels and tag-like text over a Markdown round trip. Fork-owned.
 *
 * A hard break at the start or end of a link label survives the export; tag-like text split by a hard break reads back as
 * text, never as raw HTML. Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom, turndownJsdom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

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

const expectRoundTrip = (html: string): void => {
  const page = htmlToJson(html) as Json;
  let current = page;
  for (let pass = 0; pass < 2; pass++) {
    current = roundTrip(current);
    expect(shape(current)).toEqual(shape(page));
    expect(runs(current)).toEqual(runs(page));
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
  ])('%s is written with the break outside the link', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it('a break in the middle of a label is written as before', () => {
    expect(htmlToMarkdownReleasingDom(`<p>${a('a<br>b')}</p>`)).toBe('[a  <br>b](https://e.x)');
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
  ])('%s: the text and every break come back', (_name, html) => {
    expectRoundTrip(html);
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

  it.each<[string, string, string]>([
    ['a heading', '<h2>&lt;span<br>title="x"&gt;</h2>', '## <span<br>title="x">'],
    ['a < that opens nothing', '<p>a&lt;b<br>c</p>', 'a<b  \nc'],
    ['a pair Turndown already escapes', '<p>&lt;b&gt;</p>', '&lt;b&gt;'],
    ['an unclosed non-block tag on a later line', '<p>a<br>&lt;span x</p>', 'a  \n<span x'],
    ['a code span holding <span, then text', '<p><code>&lt;span</code><br>title="x"&gt;</p>', '`<span`  \ntitle="x">'],
    ['a code span holding <!--, then a closer', '<p><code>&lt;!--</code> a<br>b --&gt;</p>', '`<!--` a  \nb -->'],
    ['a < right after a bare URL', '<p>https://e.x&lt;b</p>', 'https://e.x<b'],
    ['sup content starting with a break', '<p><sup><br>a</sup></p>', '<sup>  \na</sup>'],
    ['sup content with a break inside', '<p><sup>a<br>b</sup></p>', '<sup>a  \nb</sup>'],
  ])('%s is written as before', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });
});

interface ParagraphMarkdownModule {
  escapeTagsAcrossBreaks(content: string, hasInlineCode: boolean): string;
  paragraphMarkdown(content: string, node: HTMLElement, br: string): string;
  BLOCK_TAG_NAMES: readonly string[];
}

describe('the paragraph tag escape (CCC #1582)', () => {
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
    Lexer: { rules: { inline: Record<'gfm' | 'breaks', { tag: RegExp }>; block: { gfm: { html: RegExp } } } };
  };

  // The escape follows marked's grammar by hand: a marked bump that changes either rule reds these pins.
  it("pins marked's inline tag rule", () => {
    const source =
      '^<!--(?:-?>|[\\s\\S]*?-->)|^<\\/[a-zA-Z][\\w:-]*\\s*>|^<[a-zA-Z][\\w-]*(?:\\s+[a-zA-Z:_][\\w.:-]*' +
      '(?:\\s*=\\s*"[^"]*"|\\s*=\\s*\'[^\']*\'|\\s*=\\s*[^\\s"\'=<>`]+)?)*?\\s*\\/?>|^<\\?[\\s\\S]*?\\?>' +
      '|^<![a-zA-Z]+\\s[\\s\\S]*?>|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>';
    expect(Lexer.rules.inline.gfm.tag.source).toBe(source);
    expect(Lexer.rules.inline.breaks.tag.source).toBe(source);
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
    ['a < right after a bare URL', 'https://e.x<b  \nc>'],
    ['a < right after a www. URL', 'www.e.x<b  \nc>'],
  ])('leaves %s unchanged', (_name, content) => {
    expect(mod().escapeTagsAcrossBreaks(content, false)).toBe(content);
  });

  it('skips a candidate with a backtick later on its line, only in a paragraph with inline code', () => {
    const content = '`<!--` a  \nb -->';
    expect(mod().escapeTagsAcrossBreaks(content, true)).toBe(content);
    expect(mod().escapeTagsAcrossBreaks(content, false)).toBe('`&lt;!--` a  \nb -->');
  });

  it('paragraphMarkdown writes edge breaks as <br>, escapes split tags, and reads inline code from the node', () => {
    const Dom = turndownJsdom();
    const dom = new Dom('<p id="plain">x</p><p id="code"><code>x</code></p>');
    try {
      const node = (id: string): HTMLElement => dom.window.document.getElementById(id)!;
      const { paragraphMarkdown } = mod();
      expect(paragraphMarkdown('  \nb', node('plain'), '  ')).toBe('<br>b');
      expect(paragraphMarkdown('  \n', node('plain'), '  ')).toBe('');
      expect(paragraphMarkdown('<span  \ntitle="x">  \n', node('plain'), '  ')).toBe('&lt;span  \ntitle="x"><br>');
      expect(paragraphMarkdown('`<!--` a  \nb -->', node('code'), '  ')).toBe('`<!--` a  \nb -->');
      expect(paragraphMarkdown('`<!--` a  \nb -->', node('plain'), '  ')).toBe('`&lt;!--` a  \nb -->');
    } finally {
      dom.window.close();
    }
  });

  // Inputs shaped as Turndown writes a paragraph: each text piece escaped on its own (a same-line `<…>` pair included),
  // then joined by breaks. The read-back must hold no element or comment that it lacks with every text `<` escaped.
  // A piece that reads as raw HTML mid-line on its own is left out: no break splits it.
  it('a randomized sweep reads no raw HTML back', () => {
    const Turndown = fromEditorExt('@joplin/turndown') as new () => { escape(text: string): string };
    const turndown = new Turndown();
    const textNode = (s: string): string => turndown.escape(s).replace(/<(.+?)>/g, '&lt;$1&gt;');

    const alphabet = ['<', '<', '<', '>', '>', 'a', 'a', '/', '!', '-', '?', '"', "'", '=', ' ', '\n', '<br>', '`'];
    const fragments = ['<!--', '-->', '<a ', '</a', '<?', '?>', '<!a', '<div'];
    const tokens = [...alphabet, ...fragments];
    let seed = 1582;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >>> 16) % n;
    };

    const Dom = turndownJsdom();
    const dom = new Dom('');
    try {
      const template = dom.window.document.createElement('template');
      const nodes = (markdown: string): Set<string> => {
        template.innerHTML = md(markdown);
        const found = new Set<string>();
        const walk = (at: Node): void => {
          if (at.nodeType === 1) found.add(at.nodeName.toLowerCase());
          if (at.nodeType === 8) found.add('#comment');
          at.childNodes.forEach(walk);
        };
        walk(template.content);
        return found;
      };
      const extra = (markdown: string, allowed: Set<string>): string[] =>
        [...nodes(markdown)].filter((n) => !allowed.has(n));

      const escapedNode = (piece: string): string => textNode(piece).replace(/</g, '&lt;');
      const rawOnItsOwn = (piece: string): boolean =>
        extra(`x ${textNode(piece)}`, nodes(`x ${escapedNode(piece)}`)).length > 0;

      const failures: string[] = [];
      let rawUnescaped = 0;
      for (let i = 0; i < 600; i++) {
        let source = '';
        for (let j = 2 + random(14); j > 0; j--) source += tokens[random(tokens.length)];
        const parts = source.split(/(\n|<br>)/);
        const pieces: string[] = [];
        const breaks: string[] = [];
        for (let p = 0; p < parts.length; p += 2) {
          const piece = parts[p].trim().replace(/ +/g, ' ');
          if (!piece || rawOnItsOwn(piece)) continue;
          if (pieces.length) breaks.push(parts[p - 1] === '\n' ? '  \n' : '<br>');
          pieces.push(piece);
        }
        const join = (write: (piece: string) => string): string =>
          pieces.map((piece, p) => (p ? breaks[p - 1] : '') + write(piece)).join('');
        const content = join(textNode);
        const allowed = nodes(join(escapedNode));
        if (extra(content, allowed).length) rawUnescaped++;
        const out = mod().escapeTagsAcrossBreaks(content, false);
        if (extra(out, allowed).length) failures.push(`${JSON.stringify(content)} -> ${JSON.stringify(out)}`);
      }
      expect(rawUnescaped).toBeGreaterThan(20); // the sweep does reach the shapes it is for
      expect(failures.slice(0, 5)).toEqual([]);
    } finally {
      dom.window.close();
    }
  });

  const N = 200_000;
  it.each<[string, string]>([
    ['repeated <a', '<a'.repeat(N * 2)],
    ['repeated <a and a space', '<a '.repeat(N)],
    ['repeated <a and a break', '<a<br>'.repeat(N)],
    ['repeated <a, a newline, then one closer', `${'<a \n'.repeat(N)}>`],
    ['repeated double quotes', `<a ${'"'.repeat(N * 3)}`],
    ['repeated quoted openers', '<a "'.repeat(N)],
    ['alternating quoted openers', `<a '<a "`.repeat(N)],
    ['repeated <br>', '<br>'.repeat(N)],
    ['a long attribute run', `<a ${'x="1" '.repeat(N)}`],
    ['a long quoted run of breaks', `<a x="${'<br>'.repeat(N)}"`],
    ['repeated unclosed <!--', 'a<!--\n'.repeat(N)],
    ['repeated <!-- with one closer', `${'<!-- '.repeat(N)}\n-->`],
    ['repeated <?', 'a<?\n'.repeat(N)],
    ['repeated <![CDATA[', 'a<![CDATA[\n'.repeat(N / 2)],
    ['repeated <!a', 'a<!a \n'.repeat(N)],
    ['repeated < and a backtick', `${'<a '.repeat(N)}\``],
    ['repeated <!-- and backticks', '<!--`\n-->'.repeat(N / 2)],
    ['repeated bare URLs before <', 'https://e.x<b '.repeat(N / 2)],
    ['one long bare URL run', `${'https://a.'.repeat(N / 2)}<b\n>`],
    ['repeated backslashes before <', `${'\\'.repeat(N)}<a\n`.repeat(3)],
  ])('%s runs in under 1 s', (_name, content) => {
    const { escapeTagsAcrossBreaks } = mod();
    for (const hasInlineCode of [false, true]) {
      const start = performance.now();
      escapeTagsAcrossBreaks(content, hasInlineCode);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
