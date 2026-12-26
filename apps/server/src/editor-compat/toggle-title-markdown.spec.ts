/**
 * CCC #1415: a toggle title's Markdown export. Fork-owned.
 *
 * A toggle title is exported inside a raw `<summary>` HTML block, which Markdown readers pass through unread, so the
 * writer (`summaryHtml`, editor-ext `ccc/markdown/details.ts`) builds it as allowlisted inline HTML. These pin, through
 * the real server paths (`jsonToMarkdown`, `htmlToMarkdownReleasingDom`, `htmlToJson`), that its marks and links read
 * back and that it holds no element of its own content.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { isAllowedUri } from '@tiptap/extension-link';
import { getSchema } from '@tiptap/core';
import { htmlToJson, jsonToMarkdown, tiptapExtensions } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';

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
const plain = (page: Json): string => findAll(page, 'text').map((t) => t.text).join('');

/** The jsdom that Turndown (through editor-ext) uses, as html-to-markdown.ts resolves it. */
function turndownJsdom(): new (html: string) => {
  window: { document: { getElementById(id: string): any; querySelectorAll(s: string): ArrayLike<unknown> }; close(): void };
} {
  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
  return fromTurndown('jsdom').JSDOM;
}

/** A page holding one toggle whose title is `title`. */
const toggle = (...title: Json[]): Json =>
  doc({
    type: 'details',
    content: [
      { type: 'detailsSummary', content: title },
      { type: 'detailsContent', content: [para(text('body'))] },
    ],
  });

describe('a toggle title exports as inline HTML built from an allowlist (#1415)', () => {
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
      expectOnly(htmlToMarkdownReleasingDom(html), tags, title);
    });

    // Whitespace runs collapse across nodes and block boundaries, with none at either end of the title.
    it.each<[string, string]>([
      ['<p>a</p><p>b</p><div>c</div>', 'a b c'],
      [' <strong> b </strong>  <em>i</em> \n', '<strong>b</strong> <em>i</em>'],
      ['a <span> </span> <u> b</u>', 'a b'],
      ['<p> </p><p>a</p><p>\t</p>', 'a'],
    ])('htmlToMarkdown writes %j as one line with single spaces', (summary, out) => {
      const html = `<details><summary>${summary}</summary><div data-type="detailsContent"><p>body</p></div></details>`;
      expect(htmlToMarkdownReleasingDom(html)).toContain(`<summary>${out}</summary>`);
    });
  });
});
