/**
 * CCC #1588, #1589, #1594 — text the Markdown export writes reads back unchanged: tag-like text whatever splits it,
 * literal character references, and link titles. Fork-owned; the escape is editor-ext `ccc/markdown/literal-escape.ts`.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import {
  CHAR_REF_BODY,
  URL_AT,
  URL_START,
  escapeLabel,
  escapeLinkTitle,
  escapeMarkup,
  safeDestination,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom, turndownJsdom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';
import {
  type Charge,
  type Meter,
  expectLinear,
  measure,
  reading,
  searchSpan,
  spyMeter,
  wrap,
  wrapsMeter,
} from './markdown-linearity.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;

/** Each text run with its sorted mark types and any link href. */
const marksKey = (t: Json): string =>
  (t.marks ?? [])
    .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
    .sort()
    .join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);
/** Every node type but text in document order, and each math node's source. */
const shape = (node: Json): string[] =>
  node.type === 'text'
    ? []
    : [
        node.attrs?.text !== undefined ? `${node.type}=${JSON.stringify(node.attrs.text)}` : node.type,
        ...(node.content ?? []).flatMap((child) => shape(child)),
      ];
const plain = (page: Json): string => findAll(page, 'text').map((t) => t.text).join('');

/** What a raw element, comment or processing instruction looks like in the read-back HTML. */
const RAW = /<(?:img|b|span|a|x)[\s>]|<!--|<\?/i;

/**
 * Three round trips of `html` keep every block, run, mark, href and math source, read back with no raw element, and
 * write the same Markdown each pass.
 */
const expectRoundTrip = (html: string): void => {
  const want = htmlToJson(html) as Json;
  let current = want;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const markdown = jsonToMarkdown(current);
    written.push(markdown);
    const back = md(markdown);
    // The writer's own markup: a link, a formula and the empty comment beside one (math-inline-source.ts).
    expect(back.replace(/<a href="[^"]*">|<span data-type="mathInline"[^>]*>|<!---->/g, '')).not.toMatch(RAW);
    current = read(markdown);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(new Set(written).size).toBe(1);
};

const m = (src: string): string => `<span data-type="mathInline" data-katex="true">${src}</span>`;

describe('tag-like text reads back as text, whatever splits it (CCC #1588)', () => {
  it.each<[string, string]>([
    ['a comment inside tag-like text', '<p>&lt;a&lt;!--x&gt;--&gt;y</p>'],
    ['a processing instruction inside tag-like text', '<p>&lt;&lt;?x&gt;?&gt;</p>'],
    ['a quoted value split by an italic', '<p>&lt;img src="<em>a</em>" onerror=alert(1)&gt;</p>'],
    ['a quoted value split by inline code', '<p>&lt;img src="<code>a</code>" onerror=alert(1)&gt;</p>'],
    ['a quoted value split by an italic, in a heading', '<h2>&lt;img src="<em>a</em>" onerror=alert(1)&gt;</h2>'],
    ['a quoted value split by inline code, in a heading', '<h2>&lt;img src="<code>a</code>" onerror=alert(1)&gt;</h2>'],
    ['a quoted value split by a link', '<p>&lt;img src="<a href="https://e.x">a</a>" onerror=alert(1)&gt;</p>'],
    ['a quoted value split by inline math', `<p>&lt;img src="${m('x')}" onerror=alert(1)&gt;</p>`],
    ['a tag split by bold', '<p>&lt;span <strong>title</strong>="x"&gt; y</p>'],
    ['a comment split by an italic', '<p>a &lt;!-- <em>b</em> --&gt; c</p>'],
    ['an unpaired < before a space', '<p>1 &lt; 2 and 3 &gt; 2</p>'],
    ['a < ending a text node', '<p>a&lt;<em>b</em>&gt;</p>'],
    ['autolink-shaped text', '<p>&lt;mailto:x&gt; and &lt;x-y:z&gt;</p>'],
    ['a block tag starting a paragraph', '<p>&lt;div&gt; x</p>'],
    ['a pair Turndown already escapes', '<p>&lt;b&gt;</p>'],
  ])('%s: the text and every mark come back', (_name, html) => {
    expectRoundTrip(html);
  });
});

describe('link syntax in a link label stays text (CCC #1594)', () => {
  it.each<[string, string]>([
    ['a link', '<p><a href="https://e.x">[b](c)</a></p>'],
    ['an image', '<p><a href="https://e.x">![b](c)</a></p>'],
    ['a link, in italic in a heading', '<h2><a href="https://e.x"><em>a [b](c) d</em></a></h2>'],
    ['a formula holding link syntax', `<p><a href="https://e.x">${m('[a](b)')}</a></p>`],
  ])('%s: the text, href and formula come back', (_name, html) => {
    expectRoundTrip(html);
  });
});

describe('literal character references read back as written (CCC #1589)', () => {
  const REFS = '&amp;copy; &amp;#169; &amp;#xA9; &amp;notit; &amp;lt;b&amp;gt; a&amp;b &amp;';
  it.each<[string, string]>([
    ['text', `<p>${REFS}</p>`],
    ['a heading', `<h2>${REFS}</h2>`],
    ['italic text', `<p><em>${REFS}</em></p>`],
    ['a link label', `<p><a href="https://e.x">${REFS}</a></p>`],
    ['inline math', `<p>x ${m(REFS)} y</p>`],
    ['block math', `<div data-type="mathBlock" data-katex="true">${REFS}</div>`],
    ['a link label equal to its href', '<p><a href="https://e.x/?a&amp;copy;=1">https://e.x/?a&amp;copy;=1</a> z</p>'],
    ['a link label equal to its href, text right after it', '<p><a href="https://e.x/?a&amp;copy;=1">https://e.x/?a&amp;copy;=1</a>z</p>'],
    ['an href holding one', '<p><a href="https://e.x/&amp;lt;b">x</a></p>'],
  ])('in %s: every run, mark, href and formula comes back', (_name, html) => {
    expectRoundTrip(html);
  });

  it.each<[string, string, string]>([
    ['text', '<p>&amp;lt;b&amp;gt;</p>', '\\&lt;b\\&gt;'],
    ['an ordinary query string', '<p>https://e.x/?a=1&amp;b=2 &amp; c</p>', 'https://e.x/?a=1&b=2 & c'],
    ['a decimal reference past 7 digits', '<p>&amp;#12345678;</p>', '&#12345678;'],
    ['a bare URL', '<p>see https://e.x/?a&amp;copy;=1</p>', 'see https://e.x/?a&copy;=1'],
    ['a link label equal to its href', '<p><a href="https://e.x/&amp;copy;">https://e.x/&amp;copy;</a></p>', '[https://e.x/\\&copy;](https://e.x/&amp;copy;)'],
    ['inline math', `<p>x ${m('&amp;lt;')} y</p>`, 'x $\\&lt;$ y'],
  ])('in %s, a reference is written as expected', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  // A bare URL is plain text that marked autolinks on read-back, keeping its `&` as written; a backslash or `&amp;`
  // would stay in it.
  it.each<[string, string]>([
    ['mid-URL', '<p>see https://e.x/?a&amp;copy;=1 and www.e.x/&amp;#169;/c</p>'],
    ['ending a URL', '<p>see https://e.x/a&amp;copy;</p>'],
    ['a URL in a heading', '<h2>https://e.x/&amp;lt;b</h2>'],
  ])('in a bare URL %s: the text is equal over three round trips', (_name, html) => {
    const want = plain(htmlToJson(html) as Json);
    let current = htmlToJson(html) as Json;
    for (let pass = 0; pass < 3; pass++) {
      current = read(jsonToMarkdown(current));
      expect(plain(current)).toBe(want);
    }
  });

  // marked's trim ends the URL before a trailing reference, which is then text.
  it("a bare URL ending in a reference: the link's href is marked's own bare-URL extent", () => {
    const markdown = htmlToMarkdownReleasingDom('<p>see https://e.x/a&amp;copy;</p>');
    expect(markdown).toBe('see <https://e.x/a>\\&copy;');
    const page = read(markdown);
    const links = findAll(page, 'text').flatMap((t) => (t.marks ?? []).filter((mk) => mk.type === 'link'));
    expect(links.map((mk) => mk.attrs!.href)).toEqual(['https://e.x/a']);
    expect(runs(page)).toEqual(['"see "[]', '"https://e.x/a"[link=https://e.x/a]', '"&copy;"[]']);
  });
});

describe('a link title reads back as written (CCC #1594, #1589)', () => {
  /** The first link of the read-back HTML: its text, href and title. */
  const anchor = (markdown: string): { text: string; href: string | null; title: string | null; raw: number } => {
    const dom = new (turndownJsdom())('');
    try {
      const body = dom.window.document.body;
      body.innerHTML = md(markdown);
      const a = body.querySelector('a');
      return {
        text: a?.textContent ?? '',
        href: a?.getAttribute('href') ?? null,
        title: a?.getAttribute('title') ?? null,
        raw: body.querySelectorAll('img, b, span, x').length,
      };
    } finally {
      dom.window.close();
    }
  };
  const titled = (title: string, label = 'x', href = 'https://e.x'): string => {
    const attr = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/\r/g, '&#13;');
    return `<p><a href="${attr(href)}" title="${attr(title)}">${label}</a> <code>c</code></p>`;
  };

  it.each<[string, string]>([
    ['quotes and a tag', 'a "b" <img src=x onerror=alert(1)>'],
    ['a final backslash', 'a\\'],
    ['a backslash before a quote', 'a\\"b'],
    ['a backtick and a backslash', 't\\`u'],
    ['character references', '&copy; &#169; &amp;copy; &notit;'],
    ['quotes, backticks and a reference', '"\\`&lt;`"'],
    ['a line feed', 'a\nb'],
    ['a carriage return and a line feed', 'a\r\nb'],
    ['a blank line and a tag', 'a\n\n<img src=x onerror=alert(1)>'],
  ])('a title holding %s, before inline code, is stable over three round trips', (_name, title) => {
    let html = titled(title);
    for (let pass = 0; pass < 3; pass++) {
      const markdown = htmlToMarkdownReleasingDom(html);
      expect(anchor(markdown)).toEqual({ text: 'x', href: 'https://e.x', title, raw: 0 });
      expect(md(markdown)).toContain('<code>c</code>');
      html = md(markdown);
    }
  });

  it.each<[string, string, string]>([
    ['quotes and a tag', titled('a "b" <img src=x onerror=alert(1)>'), '[x](https://e.x "a \\"b\\" <img src=x onerror=alert(1)>") `c`'],
    ['a title equal to its href, which is not written', titled('https://e.x/a"b', 'x', 'https://e.x/a"b'), '[x](https://e.x/a"b) `c`'],
    ['a label equal to its href, with a title', titled('t"', 'https://e.x', 'https://e.x'), '[https://e.x](https://e.x "t\\"") `c`'],
  ])('%s is written as expected', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });

  it('a line ending in a title stays in the title in a heading too', () => {
    const title = 'a\n<script>alert(1)</script>\n\nb';
    const markdown = htmlToMarkdownReleasingDom(`<h2>${titled(title).slice(3, -4)}</h2>`);
    expect(markdown.split('\n')).toHaveLength(1);
    expect(md(markdown)).not.toContain('<script');
    expect(anchor(markdown)).toEqual({ text: 'x', href: 'https://e.x', title, raw: 0 });
  });

  it('a label equal to its href, with a title, reads back with both', () => {
    expect(anchor(htmlToMarkdownReleasingDom(titled('t"', 'https://e.x', 'https://e.x')))).toEqual({
      text: 'https://e.x',
      href: 'https://e.x',
      title: 't"',
      raw: 0,
    });
  });
});

describe('an ordered list marker with ) at a node start stays text', () => {
  it.each<string>(['<p>1) foo</p>', '<p>a<br>1) foo</p>', '<p>12)</p>', '<p>a</p><p>3)\tb</p>', '<h2>1) foo</h2>'])(
    '%j is stable over three round trips',
    (html) => expectRoundTrip(html),
  );

  it.each<[string, string]>([
    ['<p>1) foo</p>', '1\\) foo'],
    ['<p>1)foo</p>', '1)foo'],
    ['<p>a 1) b</p>', 'a 1) b'],
    ['<p>a)</p>', 'a)'],
  ])('%j is written %j', (html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });
});

describe('the link helpers (CCC #1589, #1594)', () => {
  it.each<[string, string]>([
    ['plain', 'plain'],
    ['a "b" \\ `c`', 'a \\"b\\" \\\\ \\`c\\`'],
    ['&copy; &#169; &#xA9; & a&b', '&amp;copy; &amp;#169; &amp;#xA9; & a&b'],
    ['a\r\nb\nc', 'a&#13;&#10;b&#10;c'],
  ])('escapeLinkTitle(%j) is %j', (title, written) => {
    expect(escapeLinkTitle(title)).toBe(written);
  });

  it.each<[string, string]>([
    ['https://e.x/?a=1&b=2', 'https://e.x/?a=1&b=2'],
    ['/a`b<c>&lt;', '/a%60b%3Cc>&amp;lt;'],
  ])('safeDestination(%j) is %j', (href, written) => {
    expect(safeDestination(href)).toBe(written);
  });

  it.each<[string, string]>([
    ['/a<b', '/a%3Cb'],
    ['<a>b', '%3Ca%3Eb'],
    ['/a&copy;b', '/a&copy;b'],
    ['/a`b', '/a%60b'],
  ])('a link to %j reads back with the href marked writes for it', (href, readHref) => {
    const html = `<p><a href="${href.replace(/&/g, '&amp;').replace(/</g, '&lt;')}">x</a></p>`;
    const page = read(htmlToMarkdownReleasingDom(html));
    expect(runs(page)).toEqual([`"x"[link=${readHref}]`]);
  });
});

describe("escapeMarkup closes a > exactly where Turndown's pair step would", () => {
  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  const turndownSource = readFileSync(fromEditorExt.resolve('@joplin/turndown'), 'utf8');

  // The escape emulates this step: a Turndown bump that changes it reds here.
  it("pins Turndown's text-node pair step", () => {
    expect(turndownSource).toContain("replacement = replacement.replace(/<(.+?)>/g, '&lt;$1&gt;');");
  });

  let seed = 1588;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >>> 16) % n;
  };
  const randomString = (alphabet: string[]): string =>
    Array.from({ length: random(24) }, () => alphabet[random(alphabet.length)]).join('');

  it('on random text nodes, escapeLabel is Turndown\'s escape and pair step with every other < as &lt;', () => {
    const Turndown = fromEditorExt('@joplin/turndown') as new () => { escape(text: string): string };
    const turndown = new Turndown();
    const pair = /<(.+?)>/g;
    for (let i = 0; i < 20_000; i++) {
      const s = randomString(['<', '<', '>', '>', 'a', '\\', ' ']);
      const stock = turndown.escape(s).replace(pair, '&lt;$1&gt;');
      expect([s, escapeLabel(s)]).toEqual([s, stock.replace(/</g, '&lt;')]);
    }
  });

  it('across a newline too, escapeMarkup is the [\\s\\S] pair step with every other < as &lt;', () => {
    for (let i = 0; i < 20_000; i++) {
      const s = randomString(['<', '<', '>', '>', 'a', '\\', ' ', '\n']);
      const stock = s.replace(/<([\s\S]+?)>/g, '&lt;$1&gt;');
      expect([s, escapeMarkup(s)]).toEqual([s, stock.replace(/</g, '&lt;')]);
    }
  });

  it.each<[string, string, number[], string]>([
    ['a reference in text', 'a&copy;b', [], 'a\\&copy;b'],
    ['a reference in a URL span', 'a&copy;b', [1, 8], 'a&copy;b'],
    ['a reference after a URL span', 'x&copy;', [0, 1], 'x\\&copy;'],
    ['no reference', '& &a &#; &#x; &#12345678; &#x1234567;', [], '& &a &#; &#x; &#12345678; &#x1234567;'],
    ['a non-ASCII word', '&é;', [], '&é;'],
  ])('%s', (_name, text, urls, written) => {
    expect(escapeMarkup(text, urls)).toBe(written);
  });
});

/** The source of Turndown's text-node pair step, `replacement.replace(/<(.+?)>/g, '&lt;$1&gt;')`. */
const PAIR_STEP = '<(.+?)>';
/** What `.` does not match without the `s` flag. */
const LINE_END = /^[\n\r\u2028\u2029]$/;

/**
 * The characters the pair step's search reads in `text`, and where it matches. From each `<` it tries, it reads to the
 * first `>` after at least one character (a match: the search resumes after the `>`) or to the line end (no match: it
 * resumes at the next character). Many unclosed `<` on one line read the rest of the line each: the quadratic term.
 * Linear: the next `>` and the next line end are precomputed right to left.
 */
function pairStepCost(text: string): { cost: number; matches: number[] } {
  const n = text.length;
  const nextGt = new Int32Array(n + 2).fill(n);
  const nextEnd = new Int32Array(n + 2).fill(n);
  for (let k = n - 1; k >= 0; k--) {
    nextGt[k] = text[k] === '>' ? k : nextGt[k + 1];
    nextEnd[k] = LINE_END.test(text[k]) ? k : nextEnd[k + 1];
  }
  let cost = 0;
  const matches: number[] = [];
  for (let i = text.indexOf('<'); i !== -1; ) {
    const gt = nextGt[i + 2];
    const end = nextEnd[i + 1];
    if (gt < end) {
      cost += gt + 1 - i;
      matches.push(i);
      i = text.indexOf('<', gt + 1);
    } else {
      cost += end - i;
      i = text.indexOf('<', i + 1);
    }
  }
  return { cost, matches };
}

/** `fn()` with every pair-step `replace` counted: the calls and the `pairStepCost` of their strings; restored after. */
function countingPairStep<T>(fn: () => T): { result: T; calls: number; cost: number } {
  const replace = String.prototype.replace;
  let calls = 0;
  let cost = 0;
  String.prototype.replace = function (this: string, pattern: unknown, ...rest: unknown[]): string {
    if (typeof pattern === 'object' && pattern !== null && (pattern as RegExp).source === PAIR_STEP) {
      calls++;
      cost += pairStepCost(String(this)).cost;
    }
    return (replace as (...args: unknown[]) => string).call(this, pattern, ...rest);
  } as typeof replace;
  try {
    const result = fn();
    return { result, calls, cost };
  } finally {
    String.prototype.replace = replace;
  }
}

/**
 * Turndown's pair step: its search visits each character of the escaped text once, plus `pairStepCost`. The escaped
 * text is at most 4 characters per input character (`<` is written `&lt;`).
 */
const PAIR_STEP_READS = spyMeter('pair step', 4, String.prototype, 'replace', (self, [pattern], call) => {
  call();
  const watched = typeof pattern === 'object' && pattern !== null && (pattern as RegExp).source === PAIR_STEP;
  return watched ? String(self).length + pairStepCost(String(self)).cost : 0;
});

const CHAR_REF_SOURCE = `&${CHAR_REF_BODY}`;
const WORD_RUN = /[#\w]*/y;
/**
 * The character reference check after each `&` (literal-escape.ts): a sticky try reads the `&`, the `#` and word run
 * after it, and the character that ends the run; a search reads on to its match or the end.
 */
const CHAR_REF_READS = spyMeter('character reference check', 2, RegExp.prototype, 'test', (self, [s], call) => {
  const re = self as RegExp;
  if (re.source !== CHAR_REF_SOURCE) {
    call();
    return 0;
  }
  const text = String(s);
  const from = re.lastIndex;
  const found = call() as boolean;
  WORD_RUN.lastIndex = from + 1;
  return searchSpan(re, text, from, found ? re.lastIndex : -1, WORD_RUN.exec(text)![0].length + 2);
});

/** A `URL_START` search reads to its match or the end; a failed `URL_AT` try reads at most its scheme and one more. */
const urlCharge = (re: RegExp, reach: number): Charge => (_self, [s], call) => {
  const text = String(s);
  const from = re.lastIndex;
  const m = call() as RegExpExecArray | null;
  return searchSpan(re, text, from, m === null ? -1 : m.index + m[0].length, reach);
};
/** The bare URL search of the text escape (`bareUrlSpans`). */
const URL_READS = wrapsMeter('bare URL search', 2, (tally) => [
  wrap(URL_START, 'exec', tally, urlCharge(URL_START, 1)),
  wrap(URL_AT, 'exec', tally, urlCharge(URL_AT, 9)),
]);

describe('the pair-step cost measure', () => {
  it.each<[string, string, number, number[]]>([
    ['no <', 'a > b', 0, []],
    ['a closed pair', '<a>', 3, [0]],
    ['an empty pair (.+? takes the first >)', '<>', 2, []],
    ['a pair holding a >', '<>>', 3, [0]],
    ['unclosed < on one line, each to the end', '< < <', 5 + 3 + 1, []],
    ['a pair split by a line end', '<a\n>', 2, []],
    ['a closed, an unclosed, then a closed one over lines', '<a>b<c\n<d>', 3 + 2 + 3, [0, 7]],
    ['each line terminator', '<\r>< \u2028>< \u2029>', 1 + 2 + 2, []],
  ])('%s', (_name, text, cost, matches) => {
    expect(pairStepCost(text)).toEqual({ cost, matches });
  });

  it('matches where the pair step does, on random text', () => {
    let seed = 1589;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >>> 16) % n;
    };
    const alphabet = ['<', '<', '>', '>', 'a', ' ', '\n', '\r', '\u2028'];
    for (let i = 0; i < 20_000; i++) {
      const s = Array.from({ length: random(24) }, () => alphabet[random(alphabet.length)]).join('');
      const want = [...s.matchAll(/<(.+?)>/g)].map((m) => m.index);
      expect([s, pairStepCost(s).matches]).toEqual([s, want]);
    }
  });
});

describe('the text escape stays linear (CCC #1588, #1589)', () => {
  const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const asText = (s: string): unknown => htmlToMarkdown(`<p>${escapeHtml(s)}</p>`);
  const asLabel = (s: string): unknown => htmlToMarkdown(`<p><a href="https://e.x">${escapeHtml(s)}</a></p>`);

  // Measured by what the pair step reads, never by time: the count is exact, so load cannot move it.
  it("htmlToMarkdown('a < ' × 80 000): the pair step reads at most the input once", () => {
    const input = 'a < '.repeat(80_000);
    const { result: markdown, calls, cost } = countingPairStep(() => htmlToMarkdown(input));
    if (calls === 0) throw new Error('no pair step seen: re-check this count against the installed Turndown');
    expect(cost).toBeLessThanOrEqual(input.length);
    expect(markdown.startsWith('a &lt; a &lt; ')).toBe(true);
  });

  it('the measurement itself: the stock pair step on unclosed < reads quadratically', () => {
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    // jest's require (not fromEditorExt's), so its code runs in the realm whose String.prototype is counted.
    const Turndown = require(fromEditorExt.resolve('@joplin/turndown')) as new () => { turndown(html: string): string };
    const stock = new Turndown();
    const costOf = (times: number): number =>
      countingPairStep(() => stock.turndown(`<p>${escapeHtml('a < '.repeat(times))}</p>`)).cost;
    const [c1, c2, c4] = [1_000, 2_000, 4_000].map(costOf);
    expect((c4 - c2) / (c2 - c1)).toBeGreaterThan(3);
    expect(c4).toBeGreaterThan(100 * 'a < '.length * 4_000);
  });

  // Turndown's own pair step on many unclosed `<` is the quadratic shape these rows are for.
  it('the measurement itself: stock Turndown on unclosed < fails the pair-step bound', () => {
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const Turndown = require(fromEditorExt.resolve('@joplin/turndown')) as new () => { turndown(html: string): string };
    const stock = new Turndown();
    const m = measure((s) => stock.turndown(`<p>${escapeHtml(s)}</p>`), 'a < '.repeat(4_000), [PAIR_STEP_READS]);
    expect(reading(m, 'pair step').perChar).toBeGreaterThan(100);
  });

  // Each row is held to the pair step, the URL search on text (a link label has none) and, where a `&` is outside a
  // URL, the reference check.
  const TEXT = [PAIR_STEP_READS, URL_READS];
  const LABEL = [PAIR_STEP_READS];
  it.each<[string, string, number, Meter[], Meter[]]>([
    ['a < ', 'a < ', 30_000, TEXT, LABEL],
    ['<', '<', 120_000, TEXT, LABEL],
    ['&a', '&a', 60_000, [...TEXT, CHAR_REF_READS], [...LABEL, CHAR_REF_READS]],
    ['&#1', '&#1', 40_000, [...TEXT, CHAR_REF_READS], [...LABEL, CHAR_REF_READS]],
    ['one long &word with no ;', `&${'a'.repeat(120_000)}`, 1, [...TEXT, CHAR_REF_READS], [...LABEL, CHAR_REF_READS]],
    ['&word runs with no ;', `&${'a'.repeat(60)} `, 2_000, [...TEXT, CHAR_REF_READS], [...LABEL, CHAR_REF_READS]],
    ['< and a URL', 'https://e.x/&a<b ', 8_000, TEXT, [...LABEL, CHAR_REF_READS]],
  ])('%s stays linear in text and in a link label', (_name, unit, times, text, label) => {
    const input = unit.repeat(times);
    expectLinear(measure(asText, input, text));
    expectLinear(measure(asLabel, input, label));
  }, 60_000);
});
