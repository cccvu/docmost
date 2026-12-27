/**
 * CCC #1587, #1591 — a bare URL glued to an escaped `<` or to inline code ends where its text does over a Markdown round
 * trip, and a link destination keeps its backslash. Fork-owned; the pre-pass is editor-ext `ccc/markdown/url-ends.ts`,
 * the rule `urlEndRule` in `ccc/markdown/literal-escape.ts`.
 *
 * The pre-pass needs a DOM, which the engine passes (`htmlToMarkdownReleasingDom`, used by `jsonToMarkdown`); a string
 * in Node skips it. Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { performance } from 'node:perf_hooks';
import { htmlToMarkdown } from '@docmost/editor-ext';
import { safeDestination, urlEndRule } from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';
import { endGluedUrls } from '@docmost/editor-ext/dist/lib/ccc/markdown/url-ends';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom, turndownJsdom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;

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

/** What a raw element, comment or processing instruction looks like in the read-back HTML. */
const RAW = /<(?:img|b|span|a|x)[\s>]|<!--|<\?/i;

/**
 * Three round trips of `html` read back as `expected`: every block, break, run, mark and href, with no raw element
 * (the writer's own link and `<!---->` aside), and the same Markdown once the source's bare URL has become a link.
 */
const expectRoundTrip = (html: string, expected: string): void => {
  const want = htmlToJson(expected) as Json;
  let current = htmlToJson(html) as Json;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const markdown = jsonToMarkdown(current);
    written.push(markdown);
    expect(md(markdown).replace(/<a href="[^"]*">|<!---->/g, '')).not.toMatch(RAW);
    current = read(markdown);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(new Set(written.slice(1)).size).toBe(1);
};

const link = (href: string, text = href): string => `<a href="${href}">${text}</a>`;

describe('a bare URL before an escaped < ends there (CCC #1587)', () => {
  it.each<[string, string, string]>([
    ['the interim shape', '<p>https://e.x&lt;b</p>', `<p>${link('https://e.x')}&lt;b</p>`],
    [
      'tag-like text split by a hard break',
      '<p>https://e.x&lt;span<br>title="x"&gt;</p>',
      `<p>${link('https://e.x')}&lt;span<br>title="x"&gt;</p>`,
    ],
    [
      'a non-tag split by a hard break',
      '<p>https://e.x&lt;b "q"<br>&gt;</p>',
      `<p>${link('https://e.x')}&lt;b "q"<br>&gt;</p>`,
    ],
    [
      'a URL inside a coloured span, then a <',
      '<p><span style="color: #ff0000">https://e.x</span>&lt;b</p>',
      `<p>${link('https://e.x')}&lt;b</p>`,
    ],
    [
      'a < inside a coloured span',
      '<p>https://e.x<span style="color: #ff0000">&lt;b</span></p>',
      `<p>${link('https://e.x')}&lt;b</p>`,
    ],
    [
      'two URLs in one text node',
      '<p>a https://e.x&lt;b https://f.y/z&lt;c</p>',
      `<p>a ${link('https://e.x')}&lt;b ${link('https://f.y/z')}&lt;c</p>`,
    ],
    ['a heading', '<h2>https://e.x&lt;b</h2>', `<h2>${link('https://e.x')}&lt;b</h2>`],
  ])('%s: the link ends before the <, the text comes back', (_name, html, expected) => {
    expectRoundTrip(html, expected);
  });
});

describe('a bare URL before inline code ends there (CCC #1591)', () => {
  it.each<[string, string, string]>([
    [
      'the issue repro',
      '<p>https://a/<code>x &lt;img src=x onerror=alert(1)&gt;</code></p>',
      `<p>${link('https://a/')}<code>x &lt;img src=x onerror=alert(1)&gt;</code></p>`,
    ],
    [
      'a URL inside a coloured span',
      '<p><span style="color: #ff0000">https://a/</span><code>c</code></p>',
      `<p>${link('https://a/')}<code>c</code></p>`,
    ],
    ['a URL ending in a .', '<p>see https://a/b.<code>c</code></p>', `<p>see ${link('https://a/b')}.<code>c</code></p>`],
  ])('%s: the code and its text come back', (_name, html, expected) => {
    expectRoundTrip(html, expected);
  });

  // Already done by CCC #1582: a backtick in a written destination is %60, so it pairs with no later code span.
  it('already done: a link whose href holds a backtick, before inline code', () => {
    expectRoundTrip(
      '<p><a href="https://e.x/`">l</a> <code>z</code></p>',
      '<p><a href="https://e.x/%60">l</a> <code>z</code></p>',
    );
  });
});

describe('a glued URL is written <url> only when marked reads it back with the same extent', () => {
  it.each<[string, string, string, string]>([
    ['a plain URL', '<p>https://e.x&lt;b</p>', '<https://e.x>&lt;b', `<p>${link('https://e.x')}&lt;b</p>`],
    ['a www. URL', '<p>www.e.x&lt;b</p>', 'www.e.x<!---->&lt;b', `<p>${link('http://www.e.x', 'www.e.x')}&lt;b</p>`],
    ['a final .', '<p>https://e.x.&lt;b</p>', 'https://e.x.<!---->&lt;b', `<p>${link('https://e.x')}.&lt;b</p>`],
    ['a )', '<p>https://e.x/a)&lt;b</p>', 'https://e.x/a)<!---->&lt;b', `<p>${link('https://e.x/a')})&lt;b</p>`],
    [
      'a & in a query',
      '<p>https://e.x/?a&amp;b&lt;c</p>',
      '<https://e.x/?a&b>&lt;c',
      `<p>${link('https://e.x/?a&amp;b')}&lt;c</p>`,
    ],
    [
      "a character reference's &",
      '<p>https://e.x/?a&amp;copy;=1&lt;b</p>',
      '<https://e.x/?a&amp;copy;=1>&lt;b',
      `<p>${link('https://e.x/?a&amp;copy;=1')}&lt;b</p>`,
    ],
    ['inline code next', '<p>https://a/<code>c</code></p>', '<https://a/>`c`', `<p>${link('https://a/')}<code>c</code></p>`],
    [
      'a www. URL with a port',
      '<p>www.e.x:80&lt;b</p>',
      'www.e.x:80<!---->&lt;b',
      `<p>${link('http://www.e.x:80', 'www.e.x:80')}&lt;b</p>`,
    ],
    [
      'a > in the URL',
      '<p>https://e.x/a&gt;b&lt;c</p>',
      'https://e.x/a>b<!---->&lt;c',
      `<p>${link('https://e.x/a%3Eb', 'https://e.x/a&gt;b')}&lt;c</p>`,
    ],
  ])('%s is written as expected and reads back', (_name, html, markdown, expected) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expectRoundTrip(html, expected);
  });

  // The editor writes a code block as `<pre><code>`; a `<pre>` alone (pasted HTML) is written as text.
  it('a <pre> without code is written as text, its URL ended', () => {
    const markdown = htmlToMarkdownReleasingDom('<pre>https://e.x&lt;b</pre>');
    expect(markdown).toBe('<https://e.x>&lt;b');
    expect(md(markdown)).toBe(`<p>${link('https://e.x')}&lt;b</p>\n`);
  });

  // Turndown's escape inside a bare URL (the `\`) is a separate, known gap; the code and the link's end are what count.
  it('a backtick in the URL: the <!----> form, and the code comes back', () => {
    const markdown = htmlToMarkdownReleasingDom('<p>https://e.x/a`b<code>c</code></p>');
    expect(markdown).toBe('https://e.x/a\\`b<!---->`c`');
    expect(runs(read(markdown)).slice(-1)[0]).toBe('"c"[code]');
    expect(md(markdown).replace(/<a href="[^"]*">|<!---->/g, '')).not.toMatch(RAW);
  });

  it.each<[string, string, string]>([
    ['a URL followed by a space', '<p>https://e.x &lt;b <code>c</code></p>', 'https://e.x &lt;b `c`'],
    ['a URL not at the end of its node', '<p>https://e.x/a b<code>c</code></p>', 'https://e.x/a b`c`'],
    ['a URL before a hard break', '<p>https://e.x<br>&lt;b</p>', 'https://e.x  \n&lt;b'],
    ['a URL in inline code', '<p><code>https://e.x&lt;b</code></p>', '`https://e.x<b`'],
    ['a URL in a link label', '<p><a href="https://y.z">https://e.x&lt;b</a></p>', '[https://e.x&lt;b](https://y.z)'],
    [
      'a URL in a toggle title',
      '<details><summary>https://e.x<code>c</code></summary><div data-type="detailsContent"><p>x</p></div></details>',
      '<details>\n<summary>https://e.x<code>c</code></summary>\n\nx\n\n</details>',
    ],
    ['a URL in a code block', '<pre><code>https://e.x&lt;b</code></pre>', '```\nhttps://e.x<b\n```'],
    [
      'a URL in inline math',
      '<p>x <span data-type="mathInline" data-katex="true">https://e.x&lt;b</span> y</p>',
      'x $https://e.x&lt;b$ y',
    ],
  ])('%s is written as before', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });
});

describe('endGluedUrls and urlEndRule', () => {
  const withRoot = <T>(html: string, fn: (root: HTMLElement) => T): T => {
    const dom = new (turndownJsdom())(`<x-turndown id="turndown-root">${html}</x-turndown>`);
    try {
      return fn(dom.window.document.getElementById('turndown-root')!);
    } finally {
      dom.window.close();
    }
  };

  it('passes a string through in Node, where there is no DOMParser', () => {
    const html = '<p>https://e.x&lt;b</p>';
    expect(endGluedUrls(html)).toBe(html);
  });

  it('hands back a node with nothing glued untouched and never clones it', () => {
    withRoot('<p>https://e.x &lt;b</p>', (root) => {
      const clone = jest.spyOn(root, 'cloneNode');
      expect(endGluedUrls(root as never)).toBe(root);
      expect(clone).not.toHaveBeenCalled();
    });
  });

  it("wraps in place when the root's clone is the root itself (the engine), cloning once, deep", () => {
    withRoot('<p>a https://e.x&lt;b</p>', (root) => {
      const clones: unknown[] = [];
      root.cloneNode = (deep?: boolean) => (clones.push(deep), root);
      expect(endGluedUrls(root as never)).toBe(root);
      expect(clones).toEqual([true]);
      expect(root.innerHTML).toBe('<p>a <span data-ccc-url-end="">https://e.x</span>&lt;b</p>');
    });
  });

  it('wraps a real clone and leaves its input as it was', () => {
    withRoot('<p>https://a/<code>c</code></p>', (root) => {
      const out = endGluedUrls(root as never) as unknown as HTMLElement;
      expect(out).not.toBe(root);
      expect(out.innerHTML).toBe('<p><span data-ccc-url-end="">https://a/</span><code>c</code></p>');
      expect(root.innerHTML).toBe('<p>https://a/<code>c</code></p>');
    });
  });

  it.each<[string, string, boolean]>([
    ['one whole URL', '<span data-ccc-url-end="">https://e.x</span>', true],
    ['one whole www. URL', '<span data-ccc-url-end="">www.e.x</span>', true],
    ['text before the URL', '<span data-ccc-url-end="">x https://e.x</span>', false],
    ['text after the URL', '<span data-ccc-url-end="">https://e.x y</span>', false],
    ['an element child', '<span data-ccc-url-end=""><em>https://e.x</em></span>', false],
    ['the URL, then an element', '<span data-ccc-url-end="">https://e.x<em>y</em></span>', false],
    ['no marker', '<span>https://e.x</span>', false],
  ])('the rule matches a span holding %s: %s', (_name, html, matches) => {
    withRoot(html, (root) => {
      expect(urlEndRule.filter(root.firstElementChild!)).toBe(matches);
    });
  });
});

describe('the SPA path: a string with a DOMParser is written as the engine writes it (CCC #1587, #1591)', () => {
  // The SPA passes `htmlToMarkdown` a string and has a `DOMParser`; the engine passes a node (`htmlToMarkdownReleasingDom`).
  const g = globalThis as { DOMParser?: unknown };
  beforeAll(() => {
    g.DOMParser = new (turndownJsdom())('').window.DOMParser;
  });
  afterAll(() => {
    delete g.DOMParser;
  });

  it.each<[string, string]>([
    ['<p>https://e.x&lt;b</p>', '<https://e.x>&lt;b'],
    ['<p>https://a/<code>c</code></p>', '<https://a/>`c`'],
    ['<p>a https://e.x.&lt;b</p>', 'a https://e.x.<!---->&lt;b'],
    [
      '<p>https://e.x&lt;b</p><div data-type="mathBlock" data-katex="true">a\nb</div>',
      '<https://e.x>&lt;b\n\n$$\na\nb\n$$',
    ],
  ])('%j is written %j', (html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(htmlToMarkdown(html)).toBe(markdown);
  });

  it.each<string>(['<p>https://e.x &lt;b</p>', '<p>no URL &lt;b</p>'])('%j with nothing glued is handed back as it is', (html) => {
    expect(endGluedUrls(html)).toBe(html);
  });
});

describe('a link destination keeps its backslash', () => {
  it('safeDestination writes a backslash as &#92;', () => {
    expect(safeDestination('/a\\_b\\')).toBe('/a&#92;_b&#92;');
  });

  // `\\` and `%5C` both read back as `%5C` (marked's encodeURI); a character reference reads back as the `\` itself.
  it.each<string>(['/a\\_b', 'https://e.x/a\\b\\\\c', '/a\\`b'])('a link to %j reads back with the same href', (href) => {
    const html = `<p><a href="${href}">x</a> <code>c</code></p>`;
    expect(htmlToMarkdownReleasingDom(html)).not.toContain('\\');
    expectRoundTrip(html, html.replace('`b', '%60b'));
  });
});

describe('the URL-end pass stays linear (CCC #1587, #1591)', () => {
  /** `html` through the engine path, with `edit` run on its DOM first. */
  const convert = (html: string, edit?: (root: HTMLElement) => void): unknown => {
    const dom = new (turndownJsdom())(`<x-turndown id="turndown-root">${html}</x-turndown>`);
    try {
      const root = dom.window.document.getElementById('turndown-root')!;
      root.cloneNode = () => root;
      edit?.(root);
      return htmlToMarkdown(root as unknown as string);
    } finally {
      dom.window.close();
    }
  };
  /** One edit per text node, as a naive pre-pass would make: jsdom walks the siblings for each. */
  const replaceEachText = (root: HTMLElement): void => {
    const p = root.firstElementChild!;
    const texts = Array.from(p.childNodes).filter((n) => n.nodeType === 3);
    for (const t of texts) {
      const span = p.ownerDocument.createElement('span');
      span.textContent = t.nodeValue;
      p.replaceChild(span, t);
    }
  };

  /**
   * Best-of times of `input` and of `reference` (the same elements once the pass has wrapped every URL, with nothing for
   * it to wrap), sampled in turn for at least 3 rounds and 1 s; linear, the input stays within 4x the reference.
   */
  const ratio = (input: () => unknown, reference: () => unknown) => {
    const time = (fn: () => unknown): number => {
      const started = performance.now();
      fn();
      return performance.now() - started;
    };
    let inputMs = Infinity;
    let referenceMs = Infinity;
    const t0 = performance.now();
    for (let round = 0; round < 3 || (round < 25 && performance.now() - t0 < 1_000); round++) {
      inputMs = Math.min(inputMs, time(input));
      referenceMs = Math.min(referenceMs, time(reference));
    }
    inputMs = Math.min(inputMs, time(input));
    return { linear: inputMs < 4 * referenceMs + 20, inputMs, referenceMs };
  };

  const ROWS: Array<[string, string, string, number]> = [
    ['many URLs glued to <', 'https://e.x&lt;', '<span>a</span>&lt;', 8_000],
    ['many URLs glued to code', 'https://e.x/<code>c</code>', '<span>a</span><code>c</code>', 8_000],
  ];

  it.each(ROWS)('%s', (_name, unit, reference, times) => {
    expect(convert(`<p>${unit.repeat(2)}</p>`)).toMatch(/^(?:<https:\/\/e\.x>&lt;){2}$|^(?:<https:\/\/e\.x\/>`c`){2}$/);
    const m = ratio(
      () => convert(`<p>${unit.repeat(times)}</p>`),
      () => convert(`<p>${reference.repeat(times)}</p>`),
    );
    expect(m).toMatchObject({ linear: true });
  }, 60_000);

  it('the measurement itself: one DOM edit per URL fails the bound', () => {
    const [, unit, reference] = ROWS[1];
    const times = 3_000;
    const m = ratio(
      () => convert(`<p>${unit.repeat(times)}</p>`, replaceEachText),
      () => convert(`<p>${reference.repeat(times)}</p>`),
    );
    expect(m).toMatchObject({ linear: false });
  }, 60_000);
});
