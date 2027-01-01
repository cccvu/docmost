/**
 * CCC #1592, #1603 — a mark keeps its delimiters over a Markdown round trip: a delimiter the reader would refuse next
 * to a letter gets an empty `<!---->` boundary, and a sup/sub run's edge breaks are written outside its tag. Fork-owned;
 * the rules are editor-ext `ccc/markdown/mark-edge-breaks.ts`.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import {
  DELIMITER_PUNCT,
  HIGHLIGHT_WORD,
  OPENS_AFTER,
  STAR_WORD,
  STAR_WORD_BEFORE,
  STRIKE_WORD,
  boundaryAfter,
  boundaryBefore,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/mark-edge-breaks';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;

/** Each text run with its sorted mark types and any link href. */
const marksKey = (t: Json): string =>
  (t.marks ?? [])
    .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
    .sort()
    .join(',');
const runs = (page: Json): string[] => findAll(page, 'text').map((t) => `${JSON.stringify(t.text)}[${marksKey(t)}]`);
/** Every node type but text in document order, each with its marks, and each math node's source. */
const shape = (node: Json): string[] =>
  node.type === 'text'
    ? []
    : [
        [node.type, node.attrs?.text, marksKey(node)].filter((x) => x !== undefined && x !== '').join(' '),
        ...(node.content ?? []).flatMap((child) => shape(child)),
      ];

/**
 * `html` is written as `markdown`, and three round trips (export, `markdownToHtml`, `htmlToJson`) give `expected` (by
 * default `html` itself): every block, break, run, mark and math source, no comment but the writer's own, the same
 * Markdown each pass.
 */
const expectRoundTrip = (html: string, markdown: string, expected = html): void => {
  const want = htmlToJson(expected) as Json;
  let current = htmlToJson(html) as Json;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const out = jsonToMarkdown(current);
    written.push(out);
    expect(md(out).replace(/<!---->/g, '')).not.toMatch(/<!--|&lt;!--/);
    current = read(out);
    expect(shape(current)).toEqual(shape(want));
    expect(runs(current)).toEqual(runs(want));
  }
  expect(written[0]).toBe(markdown);
  expect(new Set(written.slice(1)).size).toBe(1);
};

const m = (src: string): string => `<span data-type="mathInline" data-katex="true">${src}</span>`;
const TAGS: Array<[string, string, string]> = [
  ['bold', 'strong', '**'],
  ['italic', 'em', '*'],
  ['strike', 's', '~~'],
  ['highlight', 'mark', '=='],
];
const cell = (inner: string): string => `<table><tbody><tr><th><p>h</p></th></tr><tr><td><p>${inner}</p></td></tr></tbody></table>`;
const tableMarkdown = (inner: string): string => `| h   |\n| --- |\n| ${inner} |`;

describe('a mark next to a letter keeps its delimiters (CCC #1603)', () => {
  it('the issue repro: a formula inside bold right after a letter', () => {
    expectRoundTrip(`<p>q<strong>${m('x')}</strong></p>`, 'q<!---->**<!---->$x$**');
  });

  it.each(TAGS)('%s: q, then (a) inside the mark, then q: both sides', (_name, tag, d) => {
    expectRoundTrip(`<p>q<${tag}>(a)</${tag}></p>`, `q<!---->${d}(a)${d}`);
    expectRoundTrip(`<p><${tag}>(a)</${tag}>q</p>`, `${d}(a)${d}<!---->q`);
    expectRoundTrip(`<p>q<${tag}>(a)</${tag}>q</p>`, `q<!---->${d}(a)${d}<!---->q`);
  });

  it.each(TAGS)('%s: a formula inside the mark, after a letter', (_name, tag, d) => {
    expectRoundTrip(`<p>q<${tag}>${m('x')}</${tag}></p>`, `q<!---->${d}<!---->$x$${d}`);
  });

  it.each<[string, string, string]>([
    ['a digit on both sides', '<p>5<strong>(a)</strong>5</p>', '5<!---->**(a)**<!---->5'],
    ['an accented letter and guillemets', '<p>é<em>«a»</em>é</p>', 'é<!---->*«a»*<!---->é'],
    ['CJK and full-width brackets', '<p>中<s>（a）</s>中</p>', '中<!---->~~（a）~~<!---->中'],
    ['a symbol first inside', '<p>q<strong>😀</strong></p>', 'q<!---->**😀**'],
    ['a final . before a letter (closer only)', '<p>q<strong>a.</strong>q</p>', 'q**a.**<!---->q'],
    ['an escaped ~ first inside', '<p>q<strong>~a</strong></p>', 'q<!---->**\\~a**'],
    ['a highlight between letters', '<p>q<mark>a</mark>q</p>', 'q<!---->==a==<!---->q'],
    // A `_` alone in its text node is escaped: what follows it is unknown there (CCC #1660).
    ['a highlight before _', '<p>q<mark>(a)</mark>_</p>', 'q<!---->==(a)==<!---->\\_'],
    ['a highlight after =', '<p>a=<mark>b</mark></p>', 'a=<!---->==b=='],
    ['in a heading', '<h2>q<strong>(a)</strong>q</h2>', '## q<!---->**(a)**<!---->q'],
    ['in a table cell', cell('q<strong>(a)</strong>q'), tableMarkdown('q<!---->**(a)**<!---->q')],
    ['before a hard break', '<p>q<strong>(a)</strong><br>b</p>', 'q<!---->**(a)**  \nb'],
  ])('%s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // The walker stops at a parent mark: the reader reads a mark's content as a run of its own.
  it.each<[string, string, string]>([
    ['italic inside bold', '<p>q<strong><em>(a)</em></strong>q</p>', 'q<!---->***(a)***<!---->q'],
    // A nested run that can both open and close is written as tags (CCC #1624).
    ['italic inside bold, mid-run', '<p>q<strong>x<em>(a)</em>y</strong>q</p>', 'q**x<em>(a)</em>y**q'],
    // The schema writes bold outside a highlight and a strike: its first character is the inner `=`.
    ['a highlight inside bold', '<p>q<strong><mark>(a)</mark></strong>q</p>', 'q<!---->**==(a)==**<!---->q'],
    ['a highlight inside strike', '<p>q<s><mark>a</mark></s>q</p>', 'q<!---->~~==a==~~<!---->q'],
    ['a highlight inside italic, inside a word', '<p>q<em><mark>a</mark></em>q</p>', 'q<!---->*==a==*<!---->q'],
    ['bold inside a link label', '<p>q <a href="https://e.x">x<strong>(a)</strong></a></p>', 'q [x<!---->**(a)**](https://e.x)'],
  ])('nested: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // No boundary where the delimiter already works.
  it.each<[string, string, string]>([
    ['spaces around', '<p>a <strong>b</strong> c</p>', 'a **b** c'],
    ['a letter inside, after a letter', '<p>q<strong>a</strong></p>', 'q**a**'],
    ['letters inside and around', '<p>q<strong>a</strong>q</p>', 'q**a**q'],
    ['italic inside a word', '<p>q<em>a</em>q</p>', 'q*a*q'],
    ['strike inside a word', '<p>q<s>a</s>q</p>', 'q~~a~~q'],
    ['italic inside bold, inside a word', '<p>q<strong><em>a</em></strong>q</p>', 'q***a***q'],
    ['punctuation around', '<p>(<strong>(a)</strong>)</p>', '(**(a)**)'],
    ['a highlight in brackets', '<p>(<mark>a</mark>)</p>', '(==a==)'],
    ['spaces around punctuation', '<p>q <strong>(a)</strong> q</p>', 'q **(a)** q'],
  ])('unchanged: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // An edge space or break is written outside the mark and reads back outside it (CCC #1502, #1573).
  it.each<[string, string, string, string]>([
    ['a leading space inside', '<p>q<strong> (a)</strong></p>', 'q **(a)**', '<p>q <strong>(a)</strong></p>'],
    ['a trailing space inside', '<p><strong>(a) </strong>q</p>', '**(a)** q', '<p><strong>(a)</strong> q</p>'],
    ['a leading break inside', '<p>q<strong><br>(a)</strong></p>', 'q<br>**(a)**', '<p>q<br><strong>(a)</strong></p>'],
    ['a trailing break inside', '<p><strong>(a)<br></strong>q</p>', '**(a)**<br>q', '<p><strong>(a)</strong><br>q</p>'],
  ])('unchanged: %s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });

  it.each<[string, string, string]>([
    ['after a hard break', '<p>a<br><strong>(b)</strong></p>', 'a  \n**(b)**'],
    ['at the block start and end', '<p><strong>(a)</strong></p>', '**(a)**'],
    ['a formula inside bold after a space', `<p>q <strong>${m('x')}</strong> z</p>`, 'q **$x$** z'],
  ])('unchanged: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  it('the boundary never starts a line', () => {
    const lines = [
      '<p>q<strong>(a)</strong></p>',
      '<p>a<br>q<strong>(a)</strong></p>',
      '<ul><li><p>q<em>(a)</em></p><ul><li><p>q<s>(a)</s></p></li></ul></li></ul>',
      '<blockquote><p>q<mark>a</mark></p></blockquote>',
    ].flatMap((html) => htmlToMarkdownReleasingDom(html).split('\n'));
    expect(lines.filter((line) => /^\s*(?:[-*>]\s*)*<!--/.test(line))).toEqual([]);
    expect(lines.filter((line) => line.includes('<!---->'))).toHaveLength(5);
  });
});

// The classes are hand copies of marked's GFM delimiter rules (marked 18.4.4) and the fork's `==` reader. A marked bump
// that changes a rule reds the source pins; the reader rows check each class against the real read-back.
describe("the boundary agrees with the readers' delimiter rules", () => {
  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  // jest's require (not fromEditorExt's) so jest transforms marked's ESM build; the path is the one editor-ext loads.
  const { Lexer } = require(fromEditorExt.resolve('marked')) as {
    Lexer: { rules: { inline: { gfm: Record<string, RegExp> } } };
  };
  const gfm = Lexer.rules.inline.gfm;
  const punct = DELIMITER_PUNCT.source.slice(1); // `(?!~)[\p{P}\p{S}]`, as marked spells it
  const punctSpace = OPENS_AFTER.source.slice('^(?![*_])'.length);
  const starWord = STAR_WORD.source.slice(1);
  const strikeWord = STRIKE_WORD.source.slice(1);

  it("pins marked's rules", () => {
    expect(OPENS_AFTER.source).toBe('^(?![*_])[\\s\\p{P}\\p{S}]');
    expect(gfm.punctuation.source).toBe(`^((?![*_])${punctSpace})`);
    expect(gfm.emStrongLDelim.source.startsWith(`^(?:\\*+(?:((?!\\*)${punct})|([^\\s*]))?)`)).toBe(true);
    expect(gfm.emStrongRDelimAst.source).toContain(`|(?!\\*)(?!~)${punctSpace}(\\*+)(?=${starWord})|`);
    expect(gfm.emStrongRDelimAst.source).toContain(`|${STAR_WORD_BEFORE.source.slice(1)}(\\*+)(?!\\*)(?=`);
    expect(gfm.delLDelim.source).toBe(`^~~?(?:(${punct})|[^\\s~])`);
    expect(gfm.delRDelim.source).toContain(`|(?!~)${punctSpace}(~~?)(?=${strikeWord})|`);
    for (const re of [OPENS_AFTER, DELIMITER_PUNCT, STAR_WORD, STAR_WORD_BEFORE, STRIKE_WORD, HIGHLIGHT_WORD]) {
      expect(re.flags).toBe('u');
    }
  });

  // Characters with no other Markdown meaning here: letters, digits, punctuation, symbols, a space.
  const CHARS = ['q', 'é', '中', '5', '(', ')', '.', ',', '-', '+', '"', "'", '#', '%', '/', ':', ';', '?', '@', '^', '|', '}', '°', '€', '©', '—', '«', '😀', ' ', '~', '='];
  const MARK = { '**': 'strong', '*': 'em', '~~': 'del', '==': 'mark' } as const;
  const opens = (markdown: string, d: keyof typeof MARK): boolean => md(markdown).includes(`<${MARK[d]}>`);

  it.each(Object.keys(MARK) as Array<keyof typeof MARK>)('%s: a boundary is written before the opener exactly where the reader refuses it', (d) => {
    const wrong: string[] = [];
    for (const before of CHARS) {
      for (const first of CHARS.filter((c) => c !== ' ' && c !== '=' && c !== '~')) {
        const refused = !opens(`${before}${d}${first}b${d}`, d);
        const fixed = opens(`${before}<!---->${d}${first}b${d}`, d);
        if (boundaryBefore(d, before, first) !== (refused && fixed)) wrong.push(`${before}${d}${first}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  // A text `~` is written escaped, so `~` after a `*` closer is a sibling strike's `~~` (`NEIGHBOUR.strike`), here with
  // a letter first: marked's `*` closer reads past the `~`s to it.
  it.each(Object.keys(MARK) as Array<keyof typeof MARK>)('%s: a boundary is written after the closer exactly where the reader refuses it', (d) => {
    const wrong: string[] = [];
    for (const last of CHARS.filter((c) => c !== ' ' && c !== '=' && c !== '~')) {
      for (const after of CHARS) {
        const text = after === '~' && d[0] === '*' ? '~~q~~' : after;
        const refused = !opens(`${d}b${last}${d}${text}`, d);
        const fixed = opens(`${d}b${last}${d}<!---->${text}`, d);
        if (boundaryAfter(d, last, after) !== (refused && fixed)) wrong.push(`${last}${d}${after}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('a sup/sub edge break is written outside its tag (CCC #1592)', () => {
  it.each<[string, string, string, string]>([
    ['the issue repro', '<p><sup><br>a</sup> b</p>', '<br><sup>a</sup> b', '<p><br><sup>a</sup> b</p>'],
    ['a leading break mid-paragraph', '<p>x<sup><br>a</sup> b</p>', 'x<br><sup>a</sup> b', '<p>x<br><sup>a</sup> b</p>'],
    ['a trailing break', '<p>a <sup>b<br></sup>c</p>', 'a <sup>b</sup><br>c', '<p>a <sup>b</sup><br>c</p>'],
    ['sub, both edges', '<p>x<sub><br>a<br></sub>y</p>', 'x<br><sub>a</sub><br>y', '<p>x<br><sub>a</sub><br>y</p>'],
    ['sub starting a paragraph', '<p><sub><br>a</sub> b</p>', '<br><sub>a</sub> b', '<p><br><sub>a</sub> b</p>'],
    ['a heading', '<h2><sup><br>a</sup> b</h2>', '## <br><sup>a</sup> b', '<h2><br><sup>a</sup> b</h2>'],
    // A cell break reads back as a space (collapseTableCellBreaks).
    ['a table cell', cell('<sup><br>a</sup> b'), tableMarkdown(' <sup>a</sup> b'), cell('<sup>a</sup> b')],
  ])('%s: the break reads back outside the tag', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, expected);
  });

  it.each<[string, string, string]>([
    ['a break inside', '<p><sup>a<br>b</sup></p>', '<sup>a  \nb</sup>'],
    ['only a break', '<p>a<sup><br></sup>b</p>', 'a<br>b'],
    ['no break', '<p>a<sub>2</sub>b</p>', 'a<sub>2</sub>b'],
    ['inside inline code', '<p><code><sup>&lt;br&gt;a</sup></code></p>', '`<sup><br>a</sup>`'],
  ])('%s is written as before', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });
});
