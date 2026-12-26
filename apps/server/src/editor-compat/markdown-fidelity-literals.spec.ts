/**
 * CCC #145 — Markdown round-trip fidelity: literal text. Fork-owned.
 * Split from markdown-fidelity.spec.ts by area so no single file holds a jest worker near its heap limit; put new
 * specs in their own file.
 *
 * These pin, through the real server paths (`jsonToMarkdown`, `htmlToJson`), that:
 *  - a literal `==` or `~` in text, a bare URL and a toggle title come back verbatim, never as a mark;
 *  - `linkRule` wraps only a linkified http(s) URL in `<…>`;
 *  - the bare-URL span the escape skips agrees with marked's GFM url rule.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { createRequire } from 'node:module';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
// The built module, as the server loads it: compiling an editor-ext source file (outside this tsconfig) adds several
// hundred MB to ts-jest's whole-server program in every worker.
import { linkRule, URL_AT, URL_START } from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

const text = (t: string, marks?: Json[]): Json => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const md = (markdown: string): string => markdownToHtml(markdown) as string;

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
});

// A bare-URL link is written `<url>` only when Turndown wrote it bare because it linkified it (an http(s) href equal to
// its text). Other bare output is link text whose href Turndown dropped, which must stay text, never a live autolink.
describe('linkRule wraps only a linkified http(s) URL in <…>', () => {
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
    const { rule } = linkRule({ filter: () => true, replacement: (content: string) => content }, {});
    const write = (id: string) => rule.replacement('https://x.com/', document.getElementById(id), {});
    try {
      expect(write('a1')).toBe('<https://x.com/>'); // `~` glues to the URL
      expect(write('a2')).toBe('https://x.com/'); // a space ends the URL
      expect(write('a3')).toBe('https://x.com/'); // no text at all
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
