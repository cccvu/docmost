/**
 * CCC #1620 — a bare URL in text reads back as written over a Markdown round trip: one the text escape would change
 * (`\ * _ $ [ ] backtick`), one glued to a following mark, link or formula, and one holding a `&` its href decodes
 * (`&copy/`, `&#169`). Fork-owned; the pre-pass is editor-ext `ccc/markdown/url-ends.ts`, the writer `linkRule` and
 * `safeDestination` in `ccc/markdown/literal-escape.ts`. Its own file, like each markdown-fidelity-*.spec.ts area; it
 * loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { Window } from 'happy-dom';
import { htmlToMarkdown } from '@docmost/editor-ext';
import {
  LEGACY_REF_NAMES,
  safeDestination,
  urlEndRule,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';
import { MAX_URL, markedUrl, readBackHref } from '@docmost/editor-ext/dist/lib/ccc/markdown/url-ends';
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
/** What the writer itself may produce: a link, a formula, an empty comment. */
const WRITTEN = /<a href="[^"]*">|<span data-type="mathInline" data-katex="true">|<!---->/g;

/**
 * `html` is written as `markdown`, and three round trips read back as `expected`: every block, break, run, mark and
 * href, with no raw element (the writer's own link, a formula and `<!---->` aside), and the same Markdown from the
 * second pass on.
 */
const expectRoundTrip = (html: string, markdown: string, expected: string): void => {
  expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  const want = htmlToJson(expected) as Json;
  let current = htmlToJson(html) as Json;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const out = jsonToMarkdown(current);
    written.push(out);
    expect(md(out).replace(WRITTEN, '')).not.toMatch(RAW);
    current = read(out);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(new Set(written.slice(1)).size).toBe(1);
};

const link = (href: string, text = href): string => `<a href="${href}">${text}</a>`;
const formula = (tex: string): string => `<span data-type="mathInline" data-katex="true">${tex}</span>`;

type Row = [name: string, html: string, markdown: string, expected: string];

describe('a bare URL holding a character the text escape changes reads back as written (CCC #1620)', () => {
  it.each<Row>([
    [
      'the issue repro: _ and $',
      '<p>see https://e.x/a_b$c</p>',
      'see https://e.x/a_b$c',
      `<p>see ${link('https://e.x/a_b$c')}</p>`,
    ],
    ['an escaped _', '<p>see https://e.x/a/_b x</p>', 'see https://e.x/a/_b x', `<p>see ${link('https://e.x/a/_b')} x</p>`],
    ['a $ pair', '<p>see https://e.x/$x$ y</p>', 'see https://e.x/$x$ y', `<p>see ${link('https://e.x/$x$')} y</p>`],
    [
      'a backslash',
      '<p>see https://e.x/a\\b</p>',
      'see [https://e.x/a\\\\b](https://e.x/a%5Cb)',
      `<p>see ${link('https://e.x/a%5Cb', 'https://e.x/a\\b')}</p>`,
    ],
    [
      'a backtick, before inline code',
      '<p>see https://e.x/a`b <code>c</code></p>',
      'see [https://e.x/a\\`b](https://e.x/a%60b) `c`',
      `<p>see ${link('https://e.x/a%60b', 'https://e.x/a`b')} <code>c</code></p>`,
    ],
    ['a *', '<p>see https://e.x/a*b</p>', 'see <https://e.x/a*b>', `<p>see ${link('https://e.x/a*b')}</p>`],
    [
      'brackets',
      '<p>see https://e.x/a[1]b</p>',
      'see [https://e.x/a\\[1\\]b](https://e.x/a%5B1%5Db)',
      `<p>see ${link('https://e.x/a%5B1%5Db', 'https://e.x/a[1]b')}</p>`,
    ],
    [
      'an escaped character in the trimmed tail',
      '<p>see https://e.x/a.* x</p>',
      'see <https://e.x/a>.\\* x',
      `<p>see ${link('https://e.x/a')}.* x</p>`,
    ],
    [
      'a www. URL',
      '<p>see www.e.x/a/_b x</p>',
      'see [www.e.x/a/\\_b](http://www.e.x/a/_b) x',
      `<p>see ${link('http://www.e.x/a/_b', 'www.e.x/a/_b')} x</p>`,
    ],
    [
      'parentheses',
      '<p>see https://en.wikipedia.org/wiki/A_(b)$ x</p>',
      'see <https://en.wikipedia.org/wiki/A_(b)$> x',
      `<p>see ${link('https://en.wikipedia.org/wiki/A_(b)$')} x</p>`,
    ],
    ['a heading', '<h2>https://e.x/a_b$c</h2>', '## https://e.x/a_b$c', `<h2>${link('https://e.x/a_b$c')}</h2>`],
    [
      'bold',
      '<p><strong>https://e.x/a_b$c</strong> x</p>',
      '**https://e.x/a_b$c** x',
      `<p><strong>${link('https://e.x/a_b$c')}</strong> x</p>`,
    ],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });
});

describe('a bare URL glued to a following mark, link or formula ends there (CCC #1620)', () => {
  it.each<Row>([
    [
      'the issue repro: italic',
      '<p>https://a/<em>b</em></p>',
      '<https://a/>*b*',
      `<p>${link('https://a/')}<em>b</em></p>`,
    ],
    ['bold', '<p>https://a/<strong>b</strong></p>', '<https://a/>**b**', `<p>${link('https://a/')}<strong>b</strong></p>`],
    ['strike', '<p>https://a/<s>b</s></p>', '<https://a/>~~b~~', `<p>${link('https://a/')}<s>b</s></p>`],
    ['highlight', '<p>https://a/<mark>b</mark></p>', '<https://a/>==b==', `<p>${link('https://a/')}<mark>b</mark></p>`],
    [
      'a link',
      '<p>https://a/<a href="https://y/">b</a></p>',
      '<https://a/>[b](https://y/)',
      `<p>${link('https://a/')}${link('https://y/', 'b')}</p>`,
    ],
    [
      'a formula',
      `<p>https://a/${formula('x')}</p>`,
      '<https://a/><!---->$x$',
      `<p>${link('https://a/')}${formula('x')}</p>`,
    ],
    [
      'a trimmed . before the mark',
      '<p>https://a/x.<em>b</em></p>',
      '<https://a/x>.*b*',
      `<p>${link('https://a/x')}.<em>b</em></p>`,
    ],
    [
      'a URL in a coloured span, then a mark',
      '<p><span style="color: #ff0000">https://a/</span><em>b</em></p>',
      '<https://a/>*b*',
      `<p>${link('https://a/')}<em>b</em></p>`,
    ],
    [
      'a URL ending a mark, then text: the mark ends it',
      '<p><em>https://a/x</em>b</p>',
      '*https://a/x*b',
      `<p><em>${link('https://a/x')}</em>b</p>`,
    ],
    [
      'balanced parentheses, before inline code',
      '<p>see https://e.x/A_(b)<code>x</code></p>',
      'see <https://e.x/A_(b)>`x`',
      `<p>see ${link('https://e.x/A_(b)')}<code>x</code></p>`,
    ],
    [
      'a href-decoded &, before inline code',
      '<p>https://e.x/&amp;copy/b<code>c</code></p>',
      '[https://e.x/&copy/b](https://e.x/&amp;copy/b)`c`',
      `<p>${link('https://e.x/&amp;copy/b')}<code>c</code></p>`,
    ],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });

  it.each<[string, string]>([
    ['a space', '<p>https://a/ <em>b</em></p>'],
    ['a hard break', '<p>https://a/<br><em>b</em></p>'],
    ['the end of the block', '<p><em>b</em> https://a/</p>'],
  ])('a URL followed by %s is written bare', (_name, html) => {
    expect(htmlToMarkdownReleasingDom(html)).toMatch(/(?:^|\s)https:\/\/a\/(?:\s|$)/);
  });
});

describe('a bare URL holding a & its href decodes keeps its href (CCC #1620)', () => {
  it.each<Row>([
    [
      'the issue repro: a legacy name',
      '<p>see https://e.x/&amp;copy/b</p>',
      'see https://e.x/&amp;copy/b',
      `<p>see ${link('https://e.x/&amp;copy/b')}</p>`,
    ],
    [
      'a legacy name ending the URL',
      '<p>see https://e.x/?a&amp;not x</p>',
      'see https://e.x/?a&amp;not x',
      `<p>see ${link('https://e.x/?a&amp;not')} x</p>`,
    ],
    [
      'a numeric reference',
      '<p>see https://e.x/&amp;#169/b</p>',
      'see https://e.x/&amp;#169/b',
      `<p>see ${link('https://e.x/&amp;#169/b')}</p>`,
    ],
    [
      'a hex reference',
      '<p>see https://e.x/&amp;#x41b</p>',
      'see https://e.x/&amp;#x41b',
      `<p>see ${link('https://e.x/&amp;#x41b')}</p>`,
    ],
    [
      'a query &',
      '<p>see https://e.x/?a=1&amp;b=2</p>',
      'see https://e.x/?a=1&b=2',
      `<p>see ${link('https://e.x/?a=1&amp;b=2')}</p>`,
    ],
    [
      'a legacy name before =',
      '<p>see https://e.x/?a=1&amp;not=2</p>',
      'see https://e.x/?a=1&not=2',
      `<p>see ${link('https://e.x/?a=1&amp;not=2')}</p>`,
    ],
    [
      'a legacy name before a letter',
      '<p>see https://e.x/&amp;copyb</p>',
      'see https://e.x/&copyb',
      `<p>see ${link('https://e.x/&amp;copyb')}</p>`,
    ],
    [
      'with an escaped character: the link form',
      '<p>see https://e.x/a/_&amp;copy/b</p>',
      'see [https://e.x/a/\\_&copy/b](https://e.x/a/_&amp;copy/b)',
      `<p>see ${link('https://e.x/a/_&amp;copy/b')}</p>`,
    ],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });
});

describe('safeDestination writes &amp; for every & an href decodes, against jsdom and happy-dom (CCC #1620)', () => {
  const Jsdom = turndownJsdom();
  const happy = new Window();
  afterAll(() => happy.happyDOM.close());

  /** Whether each parser decodes a reference in `href` (the attribute value as written). */
  const decodes = (href: string): [boolean, boolean] => {
    const html = `<a href="${href}">x</a>`;
    const dom = new Jsdom(html);
    try {
      const viaJsdom = dom.window.document.querySelector('a')!.getAttribute('href') !== href;
      happy.document.body.innerHTML = html;
      const viaHappy = happy.document.querySelector('a')!.getAttribute('href') !== href;
      return [viaJsdom, viaHappy];
    } finally {
      dom.window.close();
    }
  };

  it('lists the 106 legacy names', () => {
    expect(new Set(LEGACY_REF_NAMES).size).toBe(106);
  });

  it.each<string>(LEGACY_REF_NAMES)('&%s', (name) => {
    for (const [after, decoded] of [
      ['/', true],
      ['', true],
      [';', true],
      ['=', false],
      ['z', false],
      ['0', false],
    ] as const) {
      const href = `https://e.x/&${name}${after}`;
      expect([after, decodes(href)]).toEqual([after, [decoded, decoded]]);
      expect([after, safeDestination(href).includes('&amp;')]).toEqual([after, decoded]);
    }
  });

  it.each<[string, boolean]>([
    ['&#169a', true],
    ['&#0/', true],
    ['&#x41/', true],
    ['&#X41/', true],
    ['&#xg/', false],
    ['&#/', false],
    ['&b=2', false],
    ['&lang=en', false],
    ['&sup=1', false],
    ['&sup/', false],
    ['&part/', false],
    ['&foo;', false],
  ])('%s: decoded %s', (tail, decoded) => {
    const href = `https://e.x/${tail}`;
    expect(decodes(href)).toEqual([decoded, decoded]);
    // marked's `\w+;` reference is escaped whether or not the name exists: harmless, it reads back as written.
    expect(safeDestination(href).includes('&amp;')).toBe(decoded || tail === '&foo;');
  });
});

describe('the URL is the one marked reads, with the href marked writes (CCC #1620)', () => {
  it.each<[string, string, string]>([
    ['https://e.x/a.', 'https://e.x/a', 'https://e.x/a'],
    ['https://e.x/a)', 'https://e.x/a', 'https://e.x/a'],
    ['https://e.x/(a)', 'https://e.x/(a)', 'https://e.x/(a)'],
    ['https://e.x/a&copy;', 'https://e.x/a', 'https://e.x/a'],
    ['www.e.x/é', 'www.e.x/é', 'http://www.e.x/%C3%A9'],
    ['https://e.x/a>b%20[c]', 'https://e.x/a>b%20[c]', 'https://e.x/a%3Eb%20%5Bc%5D'],
  ])('%j reads as %j with href %j', (span, url, href) => {
    expect(markedUrl(span)).toEqual({ url, href });
    // marked's own output for the same text, escaped as HTML
    expect(md(span)).toContain(`<a href="${href}">`);
  });

  it('reads no URL from text that is none', () => {
    expect(markedUrl('https:// x')).toBeNull();
  });

  it('writes no link where marked writes none (a lone surrogate)', () => {
    expect(readBackHref('https://e.x/\ud800')).toBeNull();
  });

  it(`a URL over ${MAX_URL} characters is not read by marked: glued, it is ended by <!---->; else left as text`, () => {
    const at = (length: number): string => `https://e.x/$${'a'.repeat(length - 'https://e.x/$'.length)}`;
    expect(htmlToMarkdownReleasingDom(`<p>${at(MAX_URL)}&lt;b</p>`)).toBe(`<${at(MAX_URL)}>&lt;b`);
    expect(htmlToMarkdownReleasingDom(`<p>${at(MAX_URL + 1)}&lt;b</p>`)).toMatch(/^https:\/\/e\.x\/\\\$a+<!---->&lt;b$/);
    expect(htmlToMarkdownReleasingDom(`<p>${at(MAX_URL + 1)} b</p>`)).toMatch(/^https:\/\/e\.x\/\\\$a+ b$/);
  });

  // The glue is still ended past the limit (CCC #1587): the URL keeps its extent, and what follows its mark or text.
  const long = `https://e.x/${'a'.repeat(2_100)}`;
  it.each<Row>([
    ['glued to inline code', `<p>${long}<code>c</code></p>`, `${long}<!---->\`c\``, `<p>${link(long)}<code>c</code></p>`],
    ['glued to a <', `<p>${long}&lt;b</p>`, `${long}<!---->&lt;b`, `<p>${link(long)}&lt;b</p>`],
    ['glued to a mark', `<p>${long}<em>b</em></p>`, `${long}<!---->*b*`, `<p>${link(long)}<em>b</em></p>`],
  ])(`a URL over ${MAX_URL} characters %s reads back as written`, (_name, html, markdown, expected) =>
    expectRoundTrip(html, markdown, expected),
  );
});

describe('urlEndRule matches only a span holding one whole bare URL (CCC #1587)', () => {
  const Jsdom = turndownJsdom();

  it.each<[string, string, boolean]>([
    ['one whole URL', '<span data-ccc-url-end="">https://e.x</span>', true],
    ['one whole www. URL', '<span data-ccc-url-end="">www.e.x</span>', true],
    ['text before the URL', '<span data-ccc-url-end="">x https://e.x</span>', false],
    ['text after the URL', '<span data-ccc-url-end="">https://e.x y</span>', false],
    ['an element child', '<span data-ccc-url-end=""><em>https://e.x</em></span>', false],
    ['the URL, then an element', '<span data-ccc-url-end="">https://e.x<em>y</em></span>', false],
    ['no marker', '<span>https://e.x</span>', false],
  ])('a span with %s: %s', (_name, html, matches) => {
    const dom = new Jsdom(html);
    try {
      expect(urlEndRule.filter(dom.window.document.body.firstElementChild!)).toBe(matches);
    } finally {
      dom.window.close();
    }
  });
});

describe('the SPA path: a string with a DOMParser is written as the engine writes it (CCC #1620)', () => {
  const g = globalThis as { DOMParser?: unknown };
  beforeAll(() => {
    g.DOMParser = new (turndownJsdom())('').window.DOMParser;
  });
  afterAll(() => {
    delete g.DOMParser;
  });

  it.each<[string, string]>([
    ['<p>https://a/<em>b</em></p>', '<https://a/>*b*'],
    ['<p>see https://e.x/a_b$c</p>', 'see https://e.x/a_b$c'],
    ['<p>see https://e.x/&amp;copy/b</p>', 'see https://e.x/&amp;copy/b'],
  ])('%j is written %j', (html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(htmlToMarkdown(html)).toBe(markdown);
  });
});

describe('the bare-URL pass stays linear (CCC #1620)', () => {
  /** `html` through the engine path. */
  const convert = (html: string): unknown => {
    const dom = new (turndownJsdom())(`<x-turndown id="turndown-root">${html}</x-turndown>`);
    try {
      const root = dom.window.document.getElementById('turndown-root')!;
      root.cloneNode = () => root;
      return htmlToMarkdown(root as unknown as string);
    } finally {
      dom.window.close();
    }
  };

  /**
   * Best-of times of `input` and of `reference` (the same elements once the pass has made every URL a link, or the
   * same text with no URL), sampled in turn for at least 3 rounds and 1 s; linear, the input stays within 4x the
   * reference.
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

  const expectLinear = (m: ReturnType<typeof ratio>, linear = true): void => {
    if (m.linear !== linear) throw new Error(`want linear ${linear}, got ${JSON.stringify(m)}`);
  };

  const run = '*_'.repeat(1_000);
  it.each<[string, string, string, number]>([
    ['many escaped URLs', 'https://e.x/a_b$c ', `${link('https://e.x/a_b$c')} `, 8_000],
    ['many URLs glued to a mark', 'https://a/<em>b</em>', `${link('https://a/')}<em>b</em>`, 8_000],
    ['URLs ending in a long trimmed run', `https://a/${run}&lt;`, `${link('https://a/')}${run}&lt;`, 40],
    ['one URL over the limit', `https://a/${run.repeat(20)}&lt;`, `httpx/a/${run.repeat(20)}&lt;`, 1],
  ])('%s', (_name, unit, reference, times) => {
    expectLinear(
      ratio(
        () => convert(`<p>${unit.repeat(times)}</p>`),
        () => convert(`<p>${reference.repeat(times)}</p>`),
      ),
    );
  }, 60_000);

  it('the measurement itself: marked reading one over-limit URL, unbounded, fails the bound', () => {
    // What the pass would cost with no length limit: marked's own URL read (its trim) on the same span.
    const { Lexer, Tokenizer, marked } = require(
      createRequire(require.resolve('@docmost/editor-ext')).resolve('marked'),
    ) as {
      Lexer: new (options: object) => unknown;
      Tokenizer: new () => { url(src: string): unknown };
      marked: { defaults: object };
    };
    const span = `https://a/${run.repeat(20)}`;
    expectLinear(
      ratio(
        () => {
          const tokenizer = new Tokenizer();
          new Lexer({ ...marked.defaults, tokenizer });
          tokenizer.url(span);
          return convert(`<p>${span}&lt;</p>`);
        },
        () => convert(`<p>httpx/a/${run.repeat(20)}&lt;</p>`),
      ),
      false,
    );
  }, 60_000);
});

describe('a bare URL in a table cell or beside a formula reads back as written', () => {
  const table = (cell: string): string =>
    `<table><tbody><tr><th><p>h</p></th><th><p>i</p></th></tr><tr><td><p>${cell}</p></td><td><p>z</p></td></tr></tbody></table>`;
  const head = '| h   | i   |\n| --- | --- |\n';

  it.each<Row>([
    [
      'an escaped _ in a cell',
      table('see https://e.x/a_b x'),
      `${head}| see https://e.x/a_b x | z   |`,
      table(`see ${link('https://e.x/a_b')} x`),
    ],
    [
      'a URL glued to a mark in a cell',
      table('https://a/<em>b</em>'),
      `${head}| <https://a/>*b* | z   |`,
      table(`${link('https://a/')}<em>b</em>`),
    ],
    // The reader percent-encodes a destination's pipe, so the second pass writes a link with that href.
    [
      'a pipe in a URL in a cell',
      table('see https://e.x/a|b x'),
      `${head}| see https://e.x/a\\|b x | z   |`,
      table(`see ${link('https://e.x/a%7Cb', 'https://e.x/a|b')} x`),
    ],
    [
      'an escaped _, then a formula',
      `<p>https://e.x/a_b${formula('x')}</p>`,
      '<https://e.x/a_b><!---->$x$',
      `<p>${link('https://e.x/a_b')}${formula('x')}</p>`,
    ],
    [
      'a formula, then a URL',
      `<p>${formula('x')}https://e.x/a_b</p>`,
      '$x$https://e.x/a_b',
      `<p>${formula('x')}${link('https://e.x/a_b')}</p>`,
    ],
    [
      'a formula, then a URL, in a cell',
      table(`${formula('x')}https://a/ y`),
      `${head}| $x$https://a/ y | z   |`,
      table(`${formula('x')}${link('https://a/')} y`),
    ],
  ])('%s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });
});
