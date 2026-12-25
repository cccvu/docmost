/**
 * CCC #145 — Markdown round-trip fidelity. Fork-owned.
 *
 * Every Markdown reader (REST/MCP `format=markdown`, the native/MCP export, Copy as Markdown, the clipboard) goes
 * through editor-ext `htmlToMarkdown`, and every Markdown writer (REST/MCP writes, import, paste) through
 * `markdownToHtml`. These pin, through the real server paths (`jsonToMarkdown`, `htmlToJson`), that:
 *  - a table's `<colgroup>` never invents an empty header row (string AND DOM-node input);
 *  - `==text==` reads back as a highlight, and ordinary `==` in text and code does not;
 *  - underline stays lossy on Markdown (ADR 0012 §4);
 *  - a task item keeps its links, code and nested tasks, tight;
 *  - `<details>` converts its children without a new jsdom per child, with the golden output;
 *  - a literal `<br>` in code survives, while a multi-paragraph table cell still exports on one line.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { createRequire } from 'node:module';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import { isAllowedUri } from '@tiptap/extension-link';
import { getSchema } from '@tiptap/core';
import { htmlToJson, jsonToHtml, jsonToMarkdown, tiptapExtensions } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { bareLinkBoundary, URL_AT, URL_START } from '../../../../packages/editor-ext/src/lib/ccc/markdown/literal-escape';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

const text = (t: string, marks?: Json[]): Json => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const md = (markdown: string): string => markdownToHtml(markdown) as string;

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/** Heap after a full GC, without yielding to the event loop (see html-to-markdown.spec.ts). */
function heapAfterGc(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

/** Every node of a type in a ProseMirror JSON tree. */
function findAll(node: Json, type: string, out: Json[] = []): Json[] {
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out);
  return out;
}
const marksOf = (node: Json): string[] => findAll(node, 'text').flatMap((t) => (t.marks ?? []).map((m) => m.type));

/** The jsdom that Turndown (through editor-ext) uses, as html-to-markdown.ts resolves it. */
function turndownJsdom(): new (html: string) => {
  window: { document: { getElementById(id: string): any; querySelectorAll(s: string): ArrayLike<unknown> }; close(): void };
} {
  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
  return fromTurndown('jsdom').JSDOM;
}

describe('colgroup — no phantom header row (#145)', () => {
  const cell = (type: 'tableHeader' | 'tableCell', t: string): Json => ({ type, content: [para(text(t))] });
  const headerTable = doc({
    type: 'table',
    content: [
      { type: 'tableRow', content: [cell('tableHeader', 'H1'), cell('tableHeader', 'H2')] },
      { type: 'tableRow', content: [cell('tableCell', 'a'), cell('tableCell', 'b')] },
    ],
  });
  const expected = '| H1  | H2  |\n| --- | --- |\n| a   | b   |';

  it('the HTML really carries a <colgroup> before the <tbody> (the trigger)', () => {
    expect(jsonToHtml(headerTable)).toMatch(/<colgroup>.*<\/colgroup><tbody>/);
  });

  it('jsonToMarkdown (REST/MCP format=markdown, a DOM-node input) keeps the real header', () => {
    expect(jsonToMarkdown(headerTable)).toBe(expected);
  });

  it('htmlToMarkdown on a string (Copy as Markdown, clipboard) keeps the real header, same as the DOM path', () => {
    const html = jsonToHtml(headerTable);
    expect(htmlToMarkdown(html)).toBe(expected);
    expect(htmlToMarkdownReleasingDom(html)).toBe(htmlToMarkdown(html));
  });

  it('round-trips: the header row comes back as tableHeader cells', () => {
    const back = htmlToJson(md(jsonToMarkdown(headerTable))) as Json;
    const rows = findAll(back, 'tableRow');
    expect(rows).toHaveLength(2);
    expect(rows[0].content?.map((c) => c.type)).toEqual(['tableHeader', 'tableHeader']);
    expect(rows[1].content?.map((c) => c.type)).toEqual(['tableCell', 'tableCell']);
  });

  it('a DOM node it does not own is not mutated (it strips a clone)', () => {
    const JSDOM = turndownJsdom();
    const dom = new JSDOM(`<div id="r">${jsonToHtml(headerTable)}</div>`);
    try {
      const root = dom.window.document.getElementById('r');
      expect(htmlToMarkdown(root)).toBe(expected);
      expect(dom.window.document.querySelectorAll('colgroup')).toHaveLength(1);
    } finally {
      dom.window.close();
    }
  });
});

describe('==highlight== re-import (#145)', () => {
  it.each([
    ['==hi==', '<mark>hi</mark>'],
    ['say ==hi== there', 'say <mark>hi</mark> there'],
    ['(==hi==)', '(<mark>hi</mark>)'],
    ['==two words==', '<mark>two words</mark>'],
    ['==**b** [l](https://e.org/x)==', '<mark><strong>b</strong> <a href="https://e.org/x">l</a></mark>'],
    ['**==b==**', '<strong><mark>b</mark></strong>'],
    ['==a `b==` c==', '<mark>a <code>b==</code> c</mark>'],
    ['==x== and ==y==', '<mark>x</mark> and <mark>y</mark>'],
    ['==a \\== b==', '<mark>a == b</mark>'], // an escaped `==` does not close
    ['==a`==`` b', '<mark>a`</mark>`` b'], // a longer backtick run does not close a shorter one
    ['==a ==b==', '==a <mark>b</mark>'], // the closer search stops at the next opener
  ])('%s highlights', (input, html) => {
    expect(md(input)).toBe(`<p>${html}</p>\n`);
  });

  it('inside a table cell', () => {
    expect(md('| h |\n| --- |\n| ==z== |')).toContain('<td><mark>z</mark></td>');
  });

  it.each([
    'a == b',
    'if a==b and c==d',
    'a==b==',
    'foo==bar==baz',
    '==x==y',
    '== x ==',
    '==x ==',
    '===',
    '====',
    'a === b === c',
    '===x===',
    '==x===',
    '\\==x==',
    '`a==b==c`',
    '`==x==`',
    '```\n==x==\n```',
    'para\n\n    ==x== indented code',
  ])('%j does not highlight', (input) => {
    expect(md(input)).not.toContain('<mark');
  });

  // A quadratic reader (every unclosed opener rescanning to the end of the paragraph) holds the one shared conversion
  // worker past its 7 s deadline on ~120 KB of Markdown (PR 754). A wall-clock budget flakes on a
  // loaded runner, so each input is measured against work done in the same moment: stock marked on the same input
  // (marked has its own cost on code-span-heavy text) plus our reader on a benign input of the same length and
  // shape (every highlight closes). Linear, the input stays within a small multiple of that; quadratic, it is 30–1000x.
  const stockMarked = new (createRequire(require.resolve('@docmost/editor-ext'))('marked').Marked)();
  const fastest = (convert: (s: string) => unknown, input: string): number =>
    Math.min(
      ...[0, 1].map(() => {
        const started = performance.now();
        convert(input);
        return performance.now() - started;
      }),
    );
  it.each([
    ['==a ', 30_000],
    ['(==a ', 24_000],
    ['a==b `c` ', 20_000],
    ['a == b `c` ', 12_000],
    ['==a `', 20_000],
    // Larger: reading the previous token's growing `raw` copied the whole run per `==`, quadratic past ~300 KB.
    ['==a ', 120_000],
    ['a==b ', 100_000],
  ])('%j × %i stays linear', (unit, times) => {
    const input = unit.repeat(times);
    const benign = '==x== '.repeat(Math.ceil(input.length / 6));
    const reference = fastest((s) => stockMarked.parse(s), input) + fastest(md, benign);
    expect(fastest(md, input)).toBeLessThan(4 * reference + 20);
  }, 60_000);

  // #756: a code span's closing backtick runs are found by one forward scan per inline run, shared by every opener in
  // it, so the characters scanned for backticks never exceed the text's length. A scan to the end of the text per
  // opener costs O(L^1.5) (321 KB: ~2.2 s against stock marked's ~80 ms). Counted, not timed.
  describe('backtick runs are scanned once per inline run (#756)', () => {
    const highlightModule = createRequire(require.resolve('@docmost/editor-ext'))('./lib/ccc/markdown/highlight.marked') as {
      BacktickRuns: { prototype: { scanRun(src: string): number } };
    };
    const scannedWhile = (convert: () => string): { html: string; scanned: number } => {
      const real = highlightModule.BacktickRuns.prototype.scanRun;
      let scanned = 0;
      const spy = jest.spyOn(highlightModule.BacktickRuns.prototype, 'scanRun').mockImplementation(function (this: unknown, src: string) {
        const n = real.call(this, src);
        scanned += n;
        return n;
      });
      try {
        return { html: convert(), scanned };
      } finally {
        spy.mockRestore();
      }
    };
    const runs = (from: number, unit: (n: number) => string): string =>
      Array.from({ length: from }, (_, i) => unit(from - i)).join('');

    it.each([
      ['one opener, then runs of strictly shrinking length', '==a' + runs(300, (n) => '`'.repeat(n) + 'x')],
      ['an opener before each run, shrinking', runs(300, (n) => '==a ' + '`'.repeat(n) + ' ')],
    ])('%s: at most one pass over the text', (_name, input) => {
      const { html, scanned } = scannedWhile(() => md(input));
      expect(scanned).toBeGreaterThan(0); // the shared scan really ran (anti-vacuity)
      expect(scanned).toBeLessThanOrEqual(input.length);
      expect(html).not.toContain('<mark');
    });

    it('still matches a closing run of exactly the same length, past shorter and longer ones', () => {
      expect(md('==a `b`` ``` c` d==')).toBe('<p><mark>a <code>b`` ``` c</code> d</mark></p>\n');
      expect(md('==a ``b` ``` c`` d==')).toBe('<p><mark>a <code>b` ``` c</code> d</mark></p>\n');
    });
  });

  it('round-trips through the real paths; the colour is lossy (ADR 0012 §4)', () => {
    const colored = doc(para(text('a '), text('hi', [{ type: 'highlight', attrs: { color: '#ffd43b' } }]), text(' b')));
    const markdown = jsonToMarkdown(colored);
    expect(markdown).toBe('a ==hi== b');
    const back = htmlToJson(md(markdown)) as Json;
    const hi = findAll(back, 'text').find((t) => t.text === 'hi');
    expect(hi?.marks?.map((m) => m.type)).toEqual(['highlight']);
    expect(hi?.marks?.[0].attrs?.color || null).toBeNull(); // no colour comes back (null or '')
  });
});

describe('literal == and ~ in text survive a Markdown round trip (#756)', () => {
  const bold = [{ type: 'bold' }];
  const roundTrip = (page: Json): Json => htmlToJson(md(jsonToMarkdown(page))) as Json;
  const plain = (page: Json): string => findAll(page, 'text').map((t) => t.text).join('');

  it.each<[string, Json]>([
    ['mid-line ==x==', doc(para(text('see ==this== now')))],
    ['==x== at the start of a text node', doc(para(text('==this== now')))],
    ['an opener at the end of one text node, its closer in the next', doc(para(text('a =='), text('b', bold), text('x== c')))],
    ['==x== after a literal backslash', doc(para(text('a \\==x== b')))],
    ['mid-line ~~x~~', doc(para(text('see ~~this~~ now')))],
    ['mid-line ~x~', doc(para(text('a ~b~ c')))],
    ['~~x~~ at the start of a text node', doc(para(text('~~this~~ now')))],
    ['a ~~ opener at the end of one text node', doc(para(text('a ~~'), text('b', bold), text('x~~ c')))],
    ['~~~x~~~ mid-line', doc(para(text('a ~~~x~~~ b')))],
    ['~~~x~~~ at the start of a text node (already escaped as a fence)', doc(para(text('~~~x~~~ b')))],
  ])('%s reads back as the same text, with no highlight or strike mark', (_name, page) => {
    const back = roundTrip(page);
    expect(plain(back)).toBe(plain(page));
    expect(marksOf(back).filter((m) => m === 'highlight' || m === 'strike')).toEqual([]);
    expect(marksOf(back)).toEqual(marksOf(page));
  });

  it('escapes the opener once: mid-line and at the start of a node, never a double backslash', () => {
    expect(jsonToMarkdown(doc(para(text('see ==this== now'))))).toBe('see \\==this== now');
    expect(jsonToMarkdown(doc(para(text('==this== now'))))).toBe('\\==this== now');
    expect(jsonToMarkdown(doc(para(text('a =='), text('b', bold), text('x== c'))))).toBe('a \\==**b**x== c');
  });

  it('leaves `==` that cannot open a highlight alone (no noise in ordinary text)', () => {
    expect(jsonToMarkdown(doc(para(text('if a==b and c==d'))))).toBe('if a==b and c==d');
  });

  it('a real strike still round-trips', () => {
    const page = doc(para(text('a '), text('x', [{ type: 'strike' }]), text(' b')));
    const markdown = jsonToMarkdown(page);
    expect(markdown).toBe('a ~~x~~ b');
    const x = findAll(roundTrip(page), 'text').find((t) => t.text === 'x');
    expect(x?.marks?.map((m) => m.type)).toEqual(['strike']);
  });

  it('code keeps its == and ~ verbatim', () => {
    const page = doc(para(text('==x== ~y~', [{ type: 'code' }])));
    expect(jsonToMarkdown(page)).toBe('`==x== ~y~`');
  });

  // marked's GFM autolink takes a bare URL before strikethrough or the highlight reader, and never unescapes it: an
  // escape inside one would land in the link text and the href (`/~smith` → `/%5C~smith`).
  it.each<[string, string, string]>([
    ['a ~ path', 'see https://people.example.edu/~smith/x now', 'https://people.example.edu/~smith/x'],
    ['www. with several ~', 'www.example.com/~a/~b/ and', 'http://www.example.com/~a/~b/'],
    ['a base64 == and a /== in the query', 'q https://x.com/?t=abc==&y=/==z ok', 'https://x.com/?t=abc==&y=/==z'],
    ['a trailing ~ that the autolink trims', 'home https://x.com/~ and', 'https://x.com/'],
    // After the first pass the trimmed `~` is text right after the link; the link is then written `<url>`, or the
    // URL would take in the escaped `\~` on the next read.
    ['a trailing ~ at the end of the line', 'home https://x.com/~', 'https://x.com/'],
    ['a trailing ~ before a closing parenthesis', '(see https://x.com/~)', 'https://x.com/'],
    ['a trailing ~ before a full stop', 'end https://x.com/~.', 'https://x.com/'],
  ])('a bare URL with %s keeps its href and its text over two round trips', (_name, line, href) => {
    let page = doc(para(text(line)));
    for (let pass = 0; pass < 2; pass++) {
      const html = md(jsonToMarkdown(page));
      expect(html).toContain(`href="${href}"`);
      expect(html).not.toContain('%5C');
      page = htmlToJson(html) as Json;
      expect(plain(page)).toBe(line);
      expect(marksOf(page).filter((m) => m === 'highlight' || m === 'strike')).toEqual([]);
    }
  });

  it('a link written as a bare URL is written <url> when text follows it directly, and bare otherwise', () => {
    const link = (href: string) => [{ type: 'link', attrs: { href } }];
    expect(jsonToMarkdown(doc(para(text('https://x.com/', link('https://x.com/')), text('~ b')))))
      .toBe('<https://x.com/>\\~ b');
    expect(jsonToMarkdown(doc(para(text('https://x.com/', link('https://x.com/')), text(' b'))))).toBe('https://x.com/ b');
    expect(jsonToMarkdown(doc(para(text('https://x.com/', link('https://x.com/')))))).toBe('https://x.com/');
  });

  it('a strike followed directly by a literal ~ keeps both over two round trips', () => {
    let page = doc(para(text('a '), text('x', [{ type: 'strike' }]), text('~ y')));
    for (let pass = 0; pass < 2; pass++) {
      page = roundTrip(page);
      expect(plain(page)).toBe('a x~ y');
      expect(findAll(page, 'text').find((t) => t.text === 'x')?.marks?.map((m) => m.type)).toEqual(['strike']);
    }
  });

  it('text outside a URL in the same node is still escaped', () => {
    expect(jsonToMarkdown(doc(para(text('a ~b~ https://x.com/~c ==d== e'))))).toBe('a \\~b\\~ https://x.com/~c \\==d== e');
  });

  // The toggle title is written inside a raw `<summary>` HTML block, which marked passes through unread: an escape
  // there would gain a backslash on every round trip.
  it('a toggle title keeps its ~ and == over two round trips', () => {
    const title = 'T ~x~ and ==y== ok';
    let page = doc({
      type: 'details',
      content: [
        { type: 'detailsSummary', content: [text(title)] },
        { type: 'detailsContent', content: [para(text('body ~z~'))] },
      ],
    });
    for (let pass = 0; pass < 2; pass++) {
      const markdown = jsonToMarkdown(page);
      expect(markdown).toContain(`<summary>${title}</summary>`);
      expect(markdown).toContain('body \\~z\\~');
      page = htmlToJson(md(markdown)) as Json;
      expect(plain(findAll(page, 'detailsSummary')[0])).toBe(title);
      expect(plain(findAll(page, 'detailsContent')[0])).toBe('body ~z~');
    }
  });

  // No Markdown escape applies in the title: marked never unescapes a raw HTML block, so `\\`, `*` or `_` escaped
  // there would gain backslashes on every pass. A tag-shaped run is written as character references.
  it('a toggle title with Markdown syntax and a tag-shaped run comes back verbatim over two round trips', () => {
    const title = 'a \\ b *c* _d_ [e] `f` # g <i>h</i> ~x~ ==y==';
    let page = doc({
      type: 'details',
      content: [
        { type: 'detailsSummary', content: [text(title)] },
        { type: 'detailsContent', content: [para(text('body'))] },
      ],
    });
    for (let pass = 0; pass < 2; pass++) {
      const markdown = jsonToMarkdown(page);
      expect(markdown).toContain('<summary>a \\ b *c* _d_ [e] `f` # g &lt;i&gt;h&lt;/i&gt; ~x~ ==y==</summary>');
      page = htmlToJson(md(markdown)) as Json;
      expect(plain(findAll(page, 'detailsSummary')[0])).toBe(title);
    }
  });

  // The HTML parser that reads the `<summary>` back decodes character references, so its text is written with `&`, `<`
  // and `>` as references: raw HTML in a toggle title stays text, and the title comes back exactly.
  const toggle = (...title: Json[]): Json =>
    doc({
      type: 'details',
      content: [
        { type: 'detailsSummary', content: title },
        { type: 'detailsContent', content: [para(text('body'))] },
      ],
    });
  it.each([
    ['<img src=x title=t//', '&lt;img src=x title=t//'],
    ['a<b', 'a&lt;b'],
    ['<', '&lt;'],
    ['a < b > c', 'a &lt; b &gt; c'],
    ['>', '&gt;'],
    ['a & b', 'a &amp; b'],
    ['&amp;', '&amp;amp;'],
    ['&lt;i&gt; &copy; &#60;', '&amp;lt;i&amp;gt; &amp;copy; &amp;#60;'],
    ['<i>h</i> & <b', '&lt;i&gt;h&lt;/i&gt; &amp; &lt;b'],
  ])('a toggle title %j is written as text (%j) and comes back exactly over two round trips', (title, written) => {
    let page = toggle(text(title));
    for (let pass = 0; pass < 2; pass++) {
      const markdown = jsonToMarkdown(page);
      expect(markdown).toContain(`<summary>${written}</summary>`);
      expect(md(markdown)).not.toMatch(/<(?!\/?(?:details|summary|p)>)[a-z]/i);
      page = htmlToJson(md(markdown)) as Json;
      expect(plain(findAll(page, 'detailsSummary')[0])).toBe(title);
    }
  });

  it('a < or > in a toggle title\'s code span is encoded too, so the title holds no element', () => {
    const markdown = jsonToMarkdown(toggle(text('t '), text('<img src=x title=t//', [{ type: 'code' }])));
    expect(markdown).toContain('<summary>t <code>&lt;img src=x title=t//</code></summary>');
    expect(md(markdown)).not.toMatch(/<img/i);
  });

  it.each([
    ['a link href', text('t', [{ type: 'link', attrs: { href: 'https://x.org/<svg/title=t>' } }])],
    ['a bare-link href', text('https://x.org/<svg/title=t>', [{ type: 'link', attrs: { href: 'https://x.org/<svg/title=t>' } }])],
  ])('a < or > in %s inside a toggle title is encoded, so the title holds no element', (_name, node) => {
    const markdown = jsonToMarkdown(toggle(text('see '), node));
    const summary = /<summary>(.*?)<\/summary>/s.exec(markdown)?.[1] ?? '';
    expect(summary).toContain('&lt;svg');
    expect(summary).not.toMatch(/<svg/i);
    expect(md(markdown)).not.toMatch(/<svg/i);
  });

  it('subscript and superscript in a toggle title are still written as their tags and come back as marks', () => {
    let page = toggle(text('x'), text('2', [{ type: 'subscript' }]), text('y'), text('3', [{ type: 'superscript' }]));
    for (let pass = 0; pass < 2; pass++) {
      const markdown = jsonToMarkdown(page);
      expect(markdown).toContain('<summary>x<sub>2</sub>y<sup>3</sup></summary>');
      page = htmlToJson(md(markdown)) as Json;
      expect(marksOf(findAll(page, 'detailsSummary')[0])).toEqual(['subscript', 'superscript']);
    }
  });

  // #1415: a `<summary>` block is HTML that Markdown readers pass through unread, so the title is written as inline HTML
  // the writer builds from an allowlist, never as Markdown.
  const markTypes = (summary: Json): Record<string, string[]> =>
    Object.fromEntries(findAll(summary, 'text').map((t) => [t.text, (t.marks ?? []).map((m) => m.type)]));
  const linkOf = (summary: Json, t: string): Record<string, unknown> | undefined =>
    findAll(summary, 'text').find((n) => n.text === t)?.marks?.find((m) => m.type === 'link')?.attrs;

  it('a toggle title keeps its marks, link and hard break over two round trips', () => {
    const link = { type: 'link', attrs: { href: 'https://e.org/a?b=1&c=2', title: 'T "q" & <x>' } };
    let page = toggle(
      text('x '),
      text('b', [{ type: 'bold' }]),
      text(' '),
      text('i', [{ type: 'italic' }]),
      text(' '),
      text('s', [{ type: 'strike' }]),
      text(' '),
      text('c', [{ type: 'code' }]),
      text(' '),
      text('l', [link]),
      text(' '),
      text('h', [{ type: 'highlight' }]),
      text(' '),
      text('2', [{ type: 'subscript' }]),
      text('3', [{ type: 'superscript' }]),
      { type: 'hardBreak' },
      text('end '),
      { type: 'mathInline', attrs: { text: 'a^2' } },
    );
    for (let pass = 0; pass < 2; pass++) {
      const markdown = jsonToMarkdown(page);
      expect(markdown).toContain(
        '<summary>x <strong>b</strong> <em>i</em> <s>s</s> <code>c</code> ' +
          '<a href="https://e.org/a?b=1&amp;c=2" title="T &quot;q&quot; &amp; &lt;x&gt;">l</a> <mark>h</mark> ' +
          '<sub>2</sub><sup>3</sup><br>end $a^2$</summary>',
      );
      page = htmlToJson(md(markdown)) as Json;
      const summary = findAll(page, 'detailsSummary')[0];
      expect(plain(summary)).toBe('x b i s c l h 23end $a^2$'); // inline math stays `$…$` text, as before
      expect(markTypes(summary)).toMatchObject({
        b: ['bold'], i: ['italic'], s: ['strike'], c: ['code'], l: ['link'], h: ['highlight'],
        '2': ['subscript'], '3': ['superscript'], 'end $a^2$': [],
      });
      expect(linkOf(summary, 'l')).toMatchObject(link.attrs);
      expect(findAll(summary, 'hardBreak')).toHaveLength(1);
    }
  });

  it.each([
    ['followed directly by text', 'z'],
    ['followed directly by a ~', '~z'],
  ])('a link whose text is its href, %s, stays a link in a toggle title over two round trips', (_name, after) => {
    const href = 'https://e.org/a';
    let page = toggle(text(href, [{ type: 'link', attrs: { href } }]), text(after));
    for (let pass = 0; pass < 2; pass++) {
      const markdown = jsonToMarkdown(page);
      expect(markdown).toContain(`<summary><a href="${href}">${href}</a>${after}</summary>`);
      page = htmlToJson(md(markdown)) as Json;
      const summary = findAll(page, 'detailsSummary')[0];
      expect(plain(summary)).toBe(href + after);
      expect(linkOf(summary, href)?.href).toBe(href);
      expect(markTypes(summary)[after]).toEqual([]);
    }
  });

  it('a tag in a toggle title\'s code span or link title stays text and comes back exactly', () => {
    const code = '<sub>x</sub> &amp; <sup>';
    const title = '<ins>"&';
    let page = toggle(
      text('t '),
      text(code, [{ type: 'code' }]),
      text(' '),
      text('l', [{ type: 'link', attrs: { href: 'https://e.org/', title } }]),
    );
    for (let pass = 0; pass < 2; pass++) {
      const html = md(jsonToMarkdown(page));
      expect(html).not.toMatch(/<(?:sub|sup|ins)\b/i);
      page = htmlToJson(html) as Json;
      const summary = findAll(page, 'detailsSummary')[0];
      expect(findAll(summary, 'text').find((t) => t.text === code)?.marks?.map((m) => m.type)).toEqual(['code']);
      expect(linkOf(summary, 'l')?.title).toBe(title);
    }
  });

  it('a toggle title keeps nested and overlapping marks over two round trips', () => {
    const link = { type: 'link', attrs: { href: 'https://e.org/' } };
    let page = toggle(
      text('bi', [{ type: 'bold' }, { type: 'italic' }]),
      text(' '),
      text('lb', [link, { type: 'bold' }]),
      text('l', [link]),
    );
    for (let pass = 0; pass < 2; pass++) {
      page = htmlToJson(md(jsonToMarkdown(page))) as Json;
      const summary = findAll(page, 'detailsSummary')[0];
      expect(plain(summary)).toBe('bi lbl');
      const sorted = Object.fromEntries(Object.entries(markTypes(summary)).map(([t, m]) => [t, [...m].sort()]));
      expect(sorted).toEqual({ bi: ['bold', 'italic'], ' ': [], lb: ['bold', 'link'], l: ['link'] });
      expect(linkOf(summary, 'lb')?.href).toBe('https://e.org/');
    }
  });

  // Every mark of the server schema is either written in a title (and read back) or knowingly lossy there, so a mark
  // added to the schema later fails here until the title writer decides.
  it('every schema mark is written in a toggle title and read back, or listed as lossy there', () => {
    const written: Record<string, Json> = {
      bold: { type: 'bold' }, italic: { type: 'italic' }, strike: { type: 'strike' }, code: { type: 'code' },
      highlight: { type: 'highlight' }, subscript: { type: 'subscript' }, superscript: { type: 'superscript' },
      link: { type: 'link', attrs: { href: 'https://e.org/' } },
    };
    const lossy = ['underline', 'textStyle', 'comment'];
    expect(Object.keys(getSchema(tiptapExtensions).marks).sort()).toEqual([...Object.keys(written), ...lossy].sort());
    for (const [type, mark] of Object.entries(written)) {
      const page = htmlToJson(md(jsonToMarkdown(toggle(text('x', [mark]))))) as Json;
      expect(marksOf(findAll(page, 'detailsSummary')[0])).toEqual([type]);
    }
  });

  // The writer checks an href with tiptap's default `isAllowedUri`; the server schema's Link mark must accept exactly
  // the same hrefs on the way back in (no `protocols` or custom validator), or a written link would read back as text.
  it('the server schema Link mark accepts exactly the hrefs the title writer writes', () => {
    const hrefs = [
      'https://e.org/', 'http://e.org/', 'mailto:a@e.org', 'tel:+1', '/rel', '#frag', 'ftp://e.org/', 'xmpp:a@e.org',
      'javascript:x', ' JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', 'custom:x',
    ];
    for (const href of hrefs) {
      const page = htmlToJson(`<p><a href="${href}">t</a></p>`) as Json;
      expect([href, marksOf(page).includes('link')]).toEqual([href, !!isAllowedUri(href)]);
    }
  });

  // The done criterion: whatever a title holds, the exported `<summary>` holds only the elements the writer builds for
  // that title (each row names them) and all of its text, the HTML block does not end early, and a link keeps only an
  // href the Link mark would accept and a title.
  describe('a toggle title exports no element of its own content', () => {
    const ALLOWED = new Set(['STRONG', 'EM', 'S', 'CODE', 'MARK', 'SUB', 'SUP', 'BR', 'A']);
    const JSDOM = turndownJsdom();
    const expectOnly = (markdown: string, tags: string[], title: string) => {
      const dom = new JSDOM(md(markdown)) as unknown as { window: { document: Document; close(): void } };
      try {
        const document = dom.window.document;
        expect(document.querySelectorAll('details')).toHaveLength(1);
        expect(document.querySelectorAll('summary')).toHaveLength(1);
        const details = document.querySelector('details')!;
        expect(Array.from(details.children).map((c) => `${c.tagName}:${c.textContent}`)).toEqual([
          expect.stringMatching(/^SUMMARY:/),
          'P:body',
        ]);
        const summary = document.querySelector('summary')!;
        expect(summary.textContent).toBe(title);
        const elements = Array.from(summary.querySelectorAll('*'));
        expect(elements.map((el) => el.tagName)).toEqual(tags);
        for (const el of elements) {
          expect(ALLOWED.has(el.tagName)).toBe(true);
          const names = el.getAttributeNames();
          if (el.tagName !== 'A') {
            expect(names).toEqual([]);
            continue;
          }
          expect(names.filter((n) => n !== 'href' && n !== 'title')).toEqual([]);
          const href = el.getAttribute('href');
          expect(href).toBeTruthy();
          expect(isAllowedUri(href!)).toBeTruthy();
        }
      } finally {
        dom.window.close();
      }
    };

    const breakout = '"></summary><img src=x onerror=alert(1)>';
    const blank = 'a\n\n<img src=x onerror=alert(1)>';
    const link = (href: string | null, title?: string): Json[] => [{ type: 'link', attrs: { href, title: title ?? null } }];
    it.each<[string, Json[], string[]]>([
      ['a breakout in text', [text(breakout)], []],
      ['a breakout in code', [text(breakout, [{ type: 'code' }])], ['CODE']],
      ['a breakout in an href', [text('h', link(`https://e.org/${breakout}`))], ['A']],
      ['a breakout in a link title', [text('t', link('https://e.org/', breakout))], ['A']],
      ['a breakout in inline math', [{ type: 'mathInline', attrs: { text: breakout } }], []],
      ['a blank line in text', [text(blank)], []],
      ['a blank line in an href', [text('h', link(`https://e.org/${blank}`))], ['A']],
      ['a blank line in a link title', [text('t', link('https://e.org/', blank))], ['A']],
      ['a javascript: href', [text('j', link('javascript:alert(1)'))], []],
      ['a control-prefixed javascript: href', [text('j', link('\x01javascript:alert(1)'))], []],
      ['a mixed-case, space-prefixed javascript: href', [text('j', link(' JaVaScRiPt:alert(1)'))], []],
      ['a character reference in an href (stays literal)', [text('j', link('javascript&#58;x'))], ['A']],
      ['an empty href', [text('e', link(''))], []],
      ['no href', [text('n', link(null))], []],
      ['a tag in a code span', [text('<sub>x</sub> <img src=x onerror=alert(1)>', [{ type: 'code' }])], ['CODE']],
    ])('jsonToMarkdown: %s', (_name, title, tags) => {
      // The title's text, inline math as `$…$`, each HTML whitespace run as one space.
      const expected = title
        .map((n) => (n.type === 'mathInline' ? `$${n.attrs!.text}$` : n.text))
        .join('')
        .replace(/[ \t\n\r\f]+/g, ' ')
        .trim();
      expectOnly(jsonToMarkdown(toggle(...title)), tags, expected);
    });

    const enc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    it.each<[string, string, string[], string]>([
      ['an image whose alt is a tag', 't <img alt="<sub>" src="x" onerror="alert(1)">', [], 't <sub>'],
      ['a script', 't <script>alert(1)</script>', [], 't alert(1)'],
      ['a javascript: link with a handler', '<a onclick="alert(1)" href="javascript:alert(1)">x</a>', [], 'x'],
      ['underline and a styled span', '<u>u</u> <span style="color:red" onclick="x()">c</span>', [], 'u c'],
      ['marks with attributes', '<strong class="c" onclick="x()">b</strong><code style="x">c</code>', ['STRONG', 'CODE'], 'bc'],
      ['mark aliases', '<b>b</b><i>i</i><del>d</del><strike>k</strike>', ['STRONG', 'EM', 'S', 'S'], 'bidk'],
      ['an element inside code', '<code>a<sub>x</sub><img src=x></code>', ['CODE'], 'ax'],
      ['a breakout in text', `a ${enc(breakout)} b`, [], `a ${breakout} b`],
      ['a breakout in code', `<code>${enc(breakout)}</code>`, ['CODE'], breakout],
      ['a breakout in an href', `<a href="https://e.org/${enc(breakout)}">h</a>`, ['A'], 'h'],
      ['a breakout in a link title', `<a href="https://e.org/" title="${enc(breakout)}">t</a>`, ['A'], 't'],
      ['a breakout in inline math', `<span data-type="mathInline" data-katex="true">${enc(breakout)}</span>`, [], `$${breakout}$`],
      ['a blank line before a raw element', 'a\n\n<img src=x onerror=alert(1)>', [], 'a'],
      ['a blank line in an href', '<a href="https://e.org/a&#10;&#10;&lt;img src=x onerror=alert(1)&gt;">h</a>', ['A'], 'h'],
      ['a blank line in a link title', '<a href="https://e.org/" title="a&#13;&#10;&#10;&lt;img src=x&gt;">t</a>', ['A'], 't'],
      ['a control-prefixed javascript: href', '<a href="&#1;javascript:alert(1)">j</a>', [], 'j'],
      ['a mixed-case, space-prefixed javascript: href', '<a href=" JaVaScRiPt:alert(1)">j</a>', [], 'j'],
      // The first href is the literal text `javascript&#58;x` (a relative URL); the second decodes to `javascript:x`.
      ['a character reference in an href', '<a href="javascript&amp;#58;x">j</a> <a href="javascript&#58;x">k</a>', ['A'], 'j k'],
      ['a link with no href', '<a>n</a>', [], 'n'],
      ['a link with an empty href', '<a href="">e</a>', [], 'e'],
      ['block children', '<p>a</p><p>b</p><div>c</div>', [], 'a b c'],
    ])('htmlToMarkdown: %s', (_name, summary, tags, title) => {
      const html = `<details><summary>${summary}</summary><div data-type="detailsContent"><p>body</p></div></details>`;
      expectOnly(htmlToMarkdown(html), tags, title);
    });

    // Whitespace runs collapse across nodes and block boundaries, with none at either end of the title.
    it.each<[string, string]>([
      ['<p>a</p><p>b</p><div>c</div>', 'a b c'],
      [' <strong> b </strong>  <em>i</em> \n', '<strong>b</strong> <em>i</em>'],
      ['a <span> </span> <u> b</u>', 'a b'],
      ['<p> </p><p>a</p><p>\t</p>', 'a'],
    ])('htmlToMarkdown writes %j as one line with single spaces', (summary, out) => {
      const html = `<details><summary>${summary}</summary><div data-type="detailsContent"><p>body</p></div></details>`;
      expect(htmlToMarkdown(html)).toContain(`<summary>${out}</summary>`);
    });
  });
});


// A bare-URL link is written `<url>` only when Turndown wrote it bare because it linkified it (an http(s) href equal to
// its text). Other bare output is link text whose href Turndown dropped, which must stay text, never a live autolink.
describe('bareLinkBoundary wraps only a linkified http(s) URL', () => {
  it.each<[string, string, string]>([
    ['https (wrapped)', '<p><a href="https://x.com/">https://x.com/</a>~b</p>', '<https://x.com/>\\~b'],
    ['javascript: (href dropped, text kept)', '<p><a href="javascript:alert(1)">javascript:alert(1)</a>b</p>', 'javascript:alert(1)b'],
    ['file:// (linkified bare, not http)', '<p><a href="file:///etc/x">file:///etc/x</a>b</p>', 'file:///etc/xb'],
    ['mailto:', '<p><a href="mailto:a@x.org">mailto:a@x.org</a>b</p>', '[mailto:a@x.org](mailto:a@x.org)b'],
  ])('%s', (_name, html, expected) => {
    expect(htmlToMarkdown(html)).toBe(expected);
  });

  it('reads only the first character of the next sibling, never its whole textContent', () => {
    const JSDOM = turndownJsdom();
    const dom = new JSDOM(
      '<p><a id="a1" href="https://x.com/">https://x.com/</a><span id="s1"><b></b><!--c--><i>~y</i> tail</span></p>' +
        '<p><a id="a2" href="https://x.com/">https://x.com/</a><span id="s2"><b></b> y</span></p>' +
        '<p><a id="a3" href="https://x.com/">https://x.com/</a><span id="s3"><b></b><!--only a comment--></span></p>',
    );
    const document = dom.window.document;
    for (const id of ['s1', 's2', 's3']) {
      Object.defineProperty(document.getElementById(id), 'textContent', {
        get() {
          throw new Error('textContent read');
        },
      });
    }
    const rule = bareLinkBoundary({ filter: () => true, replacement: (content: string) => content });
    try {
      expect(rule.filter(document.getElementById('a1'), {})).toBe(true); // `~` glues to the URL
      expect(rule.filter(document.getElementById('a2'), {})).toBe(false); // a space ends the URL
      expect(rule.filter(document.getElementById('a3'), {})).toBe(false); // no text at all
    } finally {
      dom.window.close();
    }
  });
});

// `URL_START`/`URL_AT` are a hand copy of marked's GFM `url` rule (marked 17.0.5), so the bare-URL spans the escape
// skips are exactly the ones marked autolinks. A marked bump that changes the rule reds the pin.
describe('the bare-URL span agrees with marked\'s GFM url rule', () => {
  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  // jest's require (not fromEditorExt's) so jest transforms marked's ESM build; the path is the one editor-ext loads.
  const { Lexer } = require(fromEditorExt.resolve('marked')) as {
    Lexer: { rules: { inline: { gfm: { url: RegExp } } } };
  };
  const markedUrl = Lexer.rules.inline.gfm.url;

  it('pins marked\'s rule', () => {
    expect(markedUrl.source).toBe(
      '^((?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\\/\\/|www\\.)(?:[a-zA-Z0-9\\-]+\\.?)+[^\\s<]*' +
        '|^[A-Za-z0-9._+-]+(@)[a-zA-Z0-9-_]+(?:\\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![-_])',
    );
  });

  it.each<[string]>([
    ['https://x.org/~a b'],
    ['HTTP://X.ORG/a<b'],
    ['ftp://f.org/x~y z'],
    ['www.example.com/~a/~b/ and'],
    ['https://x.org/a)b. end'],
    ['https:// x.org'],
    ['wwwx.org/a'],
    ['user@x.org rest'],
  ])('%s', (input) => {
    const theirs = markedUrl.exec(input);
    const markedSpan = theirs && theirs[1] !== undefined ? theirs[0] : null; // the url branch, not the email branch
    URL_AT.lastIndex = 0;
    expect(URL_AT.exec(input)?.[0] ?? null).toBe(markedSpan);
  });

  it('URL_START is the url branch\'s own start group', () => {
    expect(markedUrl.source.startsWith(`^(${URL_START.source})(?:`)).toBe(true);
  });
});
describe('underline stays lossy on Markdown (ADR 0012 §4, owner decision #145)', () => {
  it('<u>x</u> exports as plain x — no HTML-in-Markdown', () => {
    expect(htmlToMarkdown('<p><u>x</u></p>')).toBe('x');
    const markdown = jsonToMarkdown(doc(para(text('under', [{ type: 'underline' }]))));
    expect(markdown).toBe('under');
    expect(markdown).not.toContain('<u>');
  });
});

describe('task lists keep their content (#145)', () => {
  const task = (checked: boolean, ...content: Json[]): Json => ({ type: 'taskItem', attrs: { checked }, content });
  const taskList = (...items: Json[]): Json => ({ type: 'taskList', content: items });
  const linked = doc(
    taskList(
      task(
        false,
        para(
          text('see '),
          text('doc', [{ type: 'link', attrs: { href: 'https://e.org/doc' } }]),
          text(' '),
          text('x', [{ type: 'code' }]),
          text(' '),
          text('b', [{ type: 'bold' }]),
        ),
        taskList(task(true, para(text('child'))), task(false, para(text('child 2')))),
      ),
      task(true, para(text('second'))),
    ),
  );
  const expected = '- [ ] see [doc](https://e.org/doc) `x` **b**\n  - [x] child\n  - [ ] child 2\n- [x] second';

  it('exports links, code, marks and nested tasks, as a tight list', () => {
    expect(jsonToMarkdown(linked)).toBe(expected);
    expect(htmlToMarkdown(jsonToHtml(linked))).toBe(expected);
  });

  it('round-trips: nested taskList, checked state, link and code survive markdownToHtml → htmlToJson', () => {
    const back = htmlToJson(md(jsonToMarkdown(linked))) as Json;
    const lists = findAll(back, 'taskList');
    expect(lists).toHaveLength(2);
    const items = findAll(back, 'taskItem');
    expect(items.map((i) => i.attrs?.checked)).toEqual([false, true, false, true]);
    expect(findAll(lists[1], 'text').map((t) => t.text)).toEqual(['child', 'child 2']);
    expect(marksOf(items[0])).toEqual(expect.arrayContaining(['link', 'code', 'bold']));
    expect(jsonToMarkdown(back)).toBe(expected); // stable on a second trip
  });

  it('plain items are unchanged from before (the existing export shape)', () => {
    const html =
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>done</p></div></li>' +
      '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p>todo</p></div></li></ul>';
    expect(htmlToMarkdown(html)).toBe('- [x] done\n- [ ] todo');
  });

  it('a two-paragraph item keeps both paragraphs, and a code block in an item keeps its blank line', () => {
    const multi = doc(
      taskList(
        task(false, para(text('p1')), para(text('p2'))),
        task(false, { type: 'codeBlock', content: [text('a\n\n- b')] }),
      ),
    );
    const markdown = jsonToMarkdown(multi);
    expect(markdown).toBe('- [ ] p1\n\n  p2\n- [ ] ```\n  a\n\n  - b\n  ```');
    const back = htmlToJson(md(markdown)) as Json;
    expect(findAll(back, 'paragraph').map((p) => findAll(p, 'text').map((t) => t.text).join(''))).toEqual(
      expect.arrayContaining(['p1', 'p2']),
    );
  });

  it('a toggle with a list inside a task item keeps the list (#756: the blank line that ends the HTML block)', () => {
    const page = doc(
      taskList(
        task(
          false,
          para(text('parent')),
          {
            type: 'details',
            content: [
              { type: 'detailsSummary', content: [text('S')] },
              {
                type: 'detailsContent',
                content: [
                  {
                    type: 'bulletList',
                    content: [
                      { type: 'listItem', content: [para(text('a'))] },
                      { type: 'listItem', content: [para(text('b'))] },
                    ],
                  },
                ],
              },
            ],
          },
        ),
      ),
    );
    const markdown = jsonToMarkdown(page);
    expect(markdown).toContain('<summary>S</summary>\n\n  - a');
    const back = htmlToJson(md(markdown)) as Json;
    const details = findAll(back, 'details');
    expect(details).toHaveLength(1);
    const lists = findAll(details[0], 'bulletList');
    expect(lists).toHaveLength(1);
    expect(findAll(lists[0], 'listItem').map((i) => findAll(i, 'text').map((t) => t.text).join(''))).toEqual(['a', 'b']);
  });
});

describe('<details> converts its children as DOM nodes (#145)', () => {
  // Captured from the pre-#145 string-based rule: the DOM-node rule must not move a byte. Every editor-shaped case is
  // byte-identical through #756 too; only the non-editor 'text nodes and whitespace' case differs (see there). Since
  // #1415 a title's marks are written as HTML tags ('nested').
  const GOLDEN: Array<[string, string, string]> = [
    [
      'snippet',
      '<details><summary>More</summary><div data-type="detailsContent"><p>hidden</p></div></details>',
      '<details>\n<summary>More</summary>\n\nhidden\n\n</details>',
    ],
    [
      'nested',
      '<details open=""><summary data-type="detailsSummary">Outer <strong>b</strong></summary><div data-type="detailsContent"><p>one</p>' +
        '<details><summary data-type="detailsSummary">Inner</summary><div data-type="detailsContent"><p>deep <em>e</em></p><ul><li><p>x</p></li></ul></div></details>' +
        '<p>two</p></div></details>',
      '<details>\n<summary>Outer <strong>b</strong></summary>\n\none\n\n<details>\n<summary>Inner</summary>\n\ndeep _e_\n\n- x\n\n</details>\n\ntwo\n\n</details>',
    ],
    [
      // Not the editor's shape (direct text and block children, no detailsContent). The children are converted once,
      // with Turndown's own block separators, never each alone and glued (` textp1```…```tail`: a fence not on its own
      // line, #756).
      'text nodes and whitespace',
      '<details>  <summary>S  with   space</summary>\n text <p>p1</p><pre><code>a\n  b</code></pre> tail </details>',
      '<details>\n<summary>S with space</summary>\n\n text\n\np1\n\n```\na\n  b\n```\n\ntail\n\n</details>',
    ],
    ['no summary', '<details><p>only</p></details>', '<details>\n\n\nonly\n\n</details>'],
    [
      'in a list',
      '<ul><li><p>a</p><details><summary>s</summary><div data-type="detailsContent"><p>c</p><p>d</p></div></details></li></ul>',
      '- a\n  <details>\n  <summary>s</summary>\n  \n  c\n  \n  d\n  \n  </details>',
    ],
  ];

  it.each(GOLDEN)('%s: same output as before, on both the string and the DOM-node path', (_name, html, expected) => {
    expect(htmlToMarkdown(html)).toBe(expected);
    expect(htmlToMarkdownReleasingDom(html)).toBe(expected);
  });

  it('never hands Turndown a string (= a new, unclosed jsdom in Node) while converting a details-heavy page', () => {
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const Turndown = fromEditorExt('@joplin/turndown') as { prototype: { turndown: (input: unknown) => string } };
    const inputs: unknown[] = [];
    const real = Turndown.prototype.turndown;
    const spy = jest.spyOn(Turndown.prototype, 'turndown').mockImplementation(function (this: unknown, input: unknown) {
      inputs.push(input);
      return real.call(this, input);
    });
    const toggle = (i: number) =>
      `<details><summary data-type="detailsSummary">T${i}</summary><div data-type="detailsContent"><p>a${i}</p><p>b${i}</p></div></details>`;
    let out: string;
    try {
      out = htmlToMarkdownReleasingDom(Array.from({ length: 10 }, (_, i) => toggle(i)).join(''));
    } finally {
      spy.mockRestore();
    }
    expect(out).toContain('<summary>T9</summary>');
    expect(inputs.length).toBe(1); // the root only: the content is converted once (#756), the summary written (#1415)
    expect(inputs.filter((i) => typeof i === 'string')).toEqual([]);
  });

  // #756: re-converting every child, nested toggles included, doubles the work per nesting level (depth 14 took
  // ~1.5 s, depth 20 minutes). Counted, not timed: every text node Turndown converts goes through its
  // `escape`, so the number of escape calls is the work done. Linear means each extra level adds the same amount.
  it('converts nested toggles in work linear in their depth (counted, not timed)', () => {
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const Turndown = fromEditorExt('@joplin/turndown') as { prototype: { escape: (s: string) => string } };
    const nested = (depth: number): string => {
      let html = '<p>leaf</p>';
      for (let d = depth; d > 0; d--) {
        html = `<details><summary data-type="detailsSummary">S${d}</summary><div data-type="detailsContent"><p>p${d}</p>${html}</div></details>`;
      }
      return html;
    };
    const work = (depth: number): number => {
      const spy = jest.spyOn(Turndown.prototype, 'escape');
      try {
        htmlToMarkdownReleasingDom(nested(depth));
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const counts = [4, 5, 6, 7, 8].map(work);
    const steps = counts.slice(1).map((c, i) => c - counts[i]);
    expect(new Set(steps).size).toBe(1); // the same added work per level
    expect(steps[0]).toBe(2); // a level adds 2 text nodes (summary, paragraph), each escaped once, by the root pass
    expect(htmlToMarkdown(nested(2))).toBe(
      '<details>\n<summary>S1</summary>\n\np1\n\n<details>\n<summary>S2</summary>\n\np2\n\nleaf\n\n</details>\n\n</details>',
    );
  });
});

describe('the #145 rules keep #699 (no DOM kept after the conversion returns)', () => {
  it('a page of toggles, task lists and header tables keeps no DOM, where htmlToMarkdown keeps one (control)', () => {
    // The rules #145 touched: details (summary + children), task items, the colgroup strip. Each could keep the jsdom
    // alive: a string handed to Turndown (a new JSDOM) or a selector query (nwsapi).
    const p = (i: number) => `<p>word ${i} the of and <strong>bold</strong> <a href="https://e.org/${i}">link</a> text text</p>`;
    const block = (i: number) =>
      i % 3 === 0
        ? `<details><summary data-type="detailsSummary">S ${i}</summary><div data-type="detailsContent">${p(i)}${p(i)}</div></details>`
        : i % 3 === 1
          ? `<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox"></label><div>${p(i)}</div></li></ul>`
          : `<table><colgroup><col><col></colgroup><tbody><tr><th>${p(i)}</th><th>x</th></tr><tr><td>${p(i)}</td><td>y</td></tr></tbody></table>`;
    const html = Array.from({ length: 900 }, (_, i) => block(i)).join('');
    const runs = 4;

    let before = heapAfterGc();
    for (let i = 0; i < runs; i++) htmlToMarkdownReleasingDom(html);
    const ours = heapAfterGc() - before;

    before = heapAfterGc();
    for (let i = 0; i < runs; i++) htmlToMarkdown(html);
    const upstream = heapAfterGc() - before;

    expect(upstream).toBeGreaterThan(runs * html.length * 20);
    expect(ours).toBeLessThan(upstream / 10);
  }, 120_000);
});

describe('literal <br> survives outside table rows (#145)', () => {
  it('a code block and inline code keep a literal <br>', () => {
    const page = doc(
      { type: 'codeBlock', attrs: { language: 'html' }, content: [text('line<br>\n<br/>')] },
      para(text('use '), text('<br>', [{ type: 'code' }]), text(' tags')),
    );
    expect(jsonToMarkdown(page)).toBe('```html\nline<br>\n<br/>\n```\n\nuse `<br>` tags');
  });

  it('a table row that only LOOKS like one inside a fence is left alone', () => {
    const page = doc({ type: 'codeBlock', content: [text('| a<br>b |')] });
    expect(jsonToMarkdown(page)).toBe('```\n| a<br>b |\n```');
  });

  it('a multi-paragraph table cell still exports on one line', () => {
    const page = doc({
      type: 'table',
      content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', content: [para(text('H'))] }] },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [para(text('p1')), para(text('p2'))] }] },
      ],
    });
    const markdown = jsonToMarkdown(page);
    expect(markdown).not.toContain('<br>');
    expect(markdown.split('\n')).toEqual(['| H   |', '| --- |', '| p1  p2 |']);
  });
});
