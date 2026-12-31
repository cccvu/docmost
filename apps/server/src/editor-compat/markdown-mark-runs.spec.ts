/**
 * CCC #1624 — a nested `*`/`**` run and a highlight ending in `=` keep their marks over a Markdown round trip read back
 * by the real reader. Fork-owned; the rules are editor-ext `ccc/markdown/mark-edge-breaks.ts`.
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;
const m = (src: string): string => `<span data-type="mathInline" data-katex="true">${src}</span>`;
const noStrayComment = (markdown: string): void =>
  expect(md(markdown).replace(/<!---->/g, '')).not.toMatch(/<!--|&lt;!--/);

/**
 * Each paragraph's and heading's text (a hard break as a newline) and the marks of each run of non-space characters,
 * sorted (a link with its href). A space at a mark's edge is written outside it (CCC #1502), so a space's marks are not
 * compared.
 */
const paragraphs = (page: Json): string[] =>
  [...findAll(page, 'paragraph'), ...findAll(page, 'heading')].map((p) => {
    let text = '';
    const runs: string[] = [];
    for (const n of p.content ?? []) {
      const value = n.type === 'text' ? n.text! : n.type === 'hardBreak' ? '\n' : `[${n.type}]`;
      text += value;
      const marks = (n.marks ?? [])
        .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
        .sort()
        .join(',');
      for (const word of value.split(/\s+/).filter(Boolean)) {
        const key = `[${marks}]`;
        const last = runs[runs.length - 1];
        if (last?.endsWith(key)) runs[runs.length - 1] = last.slice(0, -key.length) + word + key;
        else runs.push(word + key);
      }
    }
    return JSON.stringify([text, runs]);
  })
    // A table reads back with an empty paragraph on each side.
    .filter((p) => p !== '["",[]]');

/**
 * `html` is written as `markdown` (by the engine path, or with `direct` by Turndown on `html` itself), and three round
 * trips (`markdownToHtml`, `htmlToJson`, export) read back `expected` (by default `html`) each time and write `later` (by
 * default `markdown`; with `direct`, the engine's first export) each time.
 */
const expectRoundTrip = (
  html: string,
  markdown: string,
  { expected = html, direct = false, later }: { expected?: string; direct?: boolean; later?: string } = {},
): void => {
  const want = paragraphs(htmlToJson(expected) as Json);
  const written = [direct ? htmlToMarkdownReleasingDom(html) : jsonToMarkdown(htmlToJson(html))];
  for (let pass = 0; pass < 3; pass++) {
    noStrayComment(written[pass]);
    const current = read(written[pass]);
    expect(paragraphs(current)).toEqual(want);
    written.push(jsonToMarkdown(current));
  }
  expect(written[0]).toBe(markdown);
  const rest = written.slice(1);
  expect(rest).toEqual(rest.map(() => later ?? (direct ? rest[0] : markdown)));
};

describe('a nested * / ** run reads back with its marks (CCC #1624)', () => {
  // A nested run that can both open and close is written as tags: marked's rule of 3 refused the outer run.
  it.each<[string, string, string]>([
    ['(b) inside bold before a period', '<p>x <strong>see <em>(b)</em>.</strong> y</p>', 'x **see <em>(b)</em>.** y'],
    ['two intraword italics in bold', '<p><strong>a<em>b</em> c<em>d</em> e</strong></p>', '**a<em>b</em> c<em>d</em> e**'],
    ['two punctuated italics in bold', '<p><strong>(<em>(b)</em> c (<em>(d)</em> e</strong></p>', '**(<em>(b)</em> c (<em>(d)</em> e**'],
    ['a second italic after one joined to the opener', '<p><strong><em>a</em> x<em>(b)</em>y</strong></p>', '***a* x<em>(b)</em>y**'],
    ['one intraword italic in bold', '<p><strong>a<em>b</em> c</strong></p>', '**a<em>b</em> c**'],
    ['italic joined to the opener, punctuation after', '<p><strong><em>(b)</em>, c</strong></p>', '**<em>(b)</em>, c**'],
    ['italic joined to the closer, punctuation before', '<p><strong>a.<em>(b)</em></strong></p>', '**a.<em>(b)</em>**'],
    ['italic after a hard break in bold', '<p><strong>a<br><em>(b)</em> c</strong></p>', '**a  \n<em>(b)</em> c**'],
    ['in a link label', '<p><a href="https://e.x"><strong>see <em>(b)</em>.</strong></a></p>', '[**see <em>(b)</em>.**](https://e.x)'],
    ['in a heading', '<h2>x <strong>see <em>(b)</em>.</strong> y</h2>', '## x **see <em>(b)</em>.** y'],
    // The schema writes a link outside bold: the italic's neighbours are letters.
    ['italic in a link in bold', '<p><strong>a <a href="https://e.x">x<em>(b)</em>y</a> c</strong></p>', '**a** [**x<em>(b)</em>y**](https://e.x) **c**'],
    [
      'in a table cell, beside a highlight ending in =',
      '<table><tr><td><p>h</p></td><td><p>i</p></td></tr><tr><td><p>x <strong>see <em>(b)</em>.</strong> y</p></td><td><p><mark>a=</mark></p></td></tr></table>',
      '|     |     |\n| --- | --- |\n| h   | i   |\n| x **see <em>(b)</em>.** y | ==a=<!---->== |',
    ],
    // marked reads a `*` run joined to each of the bold's edges as one run.
    ['a second italic joined to the closer', '<p>x <strong><em>Note</em>: see <em>below</em></strong> y</p>', 'x ***Note*: see <em>below</em>** y'],
    // A `_` that could open emphasis across the tags is escaped.
    ['an underscore at the edge of the tags', '<p><strong>(<em>_</em>)b_)</strong></p>', '**(<em>\\_</em>)b_)**'],
    ['underscore runs at both edges', '<p><strong>(<em>__a__</em>)b_)</strong></p>', '**(<em>\\_\\_a\\_\\_</em>)b_)**'],
    // A space at the italic's end is written after the tag, so the `_` before it could open there.
    ['an underscore before the italic\'s trailing space', '<p><strong>see<em>(a _ </em>and b_ c)</strong></p>', '**see<em>(a \\_</em> and b_ c)**'],
    ['an underscore alone before the trailing space', '<p><strong>a<em>_ </em>(_ </strong>(</p>', '**a<em>\\_</em> (\\_** ('],
    // The reader takes an escaped `~` as punctuation.
    ['italic ending in ~ before punctuation', '<p><strong>a <em>a~</em>,</strong></p>', '**a <em>a\\~</em>,**'],
    ['italic of ~ alone before punctuation', '<p>x <strong>a <em>~</em>.</strong> y</p>', 'x **a <em>\\~</em>.** y'],
    // A formula is punctuation beside the italic.
    ['a formula before', `<p><strong>a${m('x')}<em>(b)</em> c</strong></p>`, '**a<!---->$x$<em>(b)</em> c**'],
  ])('tags: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // The schema writes a strike inside italic, so the italic's neighbours are strikes; the spaces at their edges are
  // written outside them, between the strike and the italic.
  it.each<[string, string, boolean]>([
    ['as authored', '<p><strong>a <s>x <em>b</em> y</s> c</strong></p>', false],
    ['as the engine writes it', '<p><strong>a <s>x </s><em><s>b</s></em><s> y</s> c</strong></p>', true],
  ])('keeps *: an italic word in a bold strike, %s', (_name, html, direct) => {
    expectRoundTrip(html, '**a ~~x~~ *~~b~~* ~~y~~ c**', { direct, later: '**a ~~x~~ *~~b~~* ~~y~~ c**' });
  });

  // A sibling mark with no space at the facing edge is an unknown neighbour.
  it.each<[string, string, string]>([
    ['a strike glued before', '<p><strong>a <s>x</s><em>b</em> c</strong></p>', '**a ~~x~~<em>b</em> c**'],
    ['a strike glued after', '<p><strong>a <em>b</em><s>x</s> c</strong></p>', '**a <em>b</em>~~x~~ c**'],
  ])('tags: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // These rows keep `*`: one-sided or joined runs, and runs with no `*` parent.
  it.each<[string, string, string]>([
    ['top-level italic', '<p>x <em>a</em> y</p>', 'x *a* y'],
    ['top-level italic inside a word', '<p>q<em>a</em>q</p>', 'q*a*q'],
    ['top-level bold before punctuation', '<p>q<strong>(a)</strong>q</p>', 'q<!---->**(a)**<!---->q'],
    ['italic joined to both edges', '<p>q<strong><em>a</em></strong>q</p>', 'q***a***q'],
    ['italic between spaces in bold', '<p><strong>a <em>b</em> c</strong></p>', '**a *b* c**'],
    ['italic between punctuation, letters inside', '<p><strong>a (<em>b</em>) c</strong></p>', '**a (*b*) c**'],
    ['italic after a space, joined to the closer', '<p><strong>a, <em>(b)</em></strong></p>', '**a, *(b)***'],
    ['italic joined to the opener, a space after', '<p><strong><em>(b)</em> c</strong></p>', '***(b)* c**'],
    // The schema writes bold outside italic: italic around bold as the engine writes it. The bold's closer touches the
    // next italic's opener, so a `<!---->` goes between them (CCC #1700).
    ['shape A as the engine writes it', '<p>x <em>the <strong>“Act”</strong>, then</em> y</p>', 'x *the* ***“Act”***<!---->*, then* y'],
    ['a formula before a word', `<p><strong>a ${m('x')}<em>b</em> c</strong></p>`, '**a $x$*b* c**'],
  ])('keeps *: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // A mark order the schema never writes (bold inside italic) reaches Turndown only from HTML; the engine reorders it.
  it.each<[string, string, string]>([
    ['italic around bold', '<p>x <em>the <strong>“Act”</strong>, then</em> y</p>', 'x *the <strong>“Act”</strong>, then* y'],
    ['bold between spaces in italic', '<p><em>a <strong>b</strong> c</em></p>', '*a **b** c*'],
    ['bold inside a word in italic', '<p><em>a<strong>b</strong>c</em></p>', '*a<strong>b</strong>c*'],
    ['a third nested run', '<p><em>a <strong>b <em>c</em> d</strong> e</em></p>', '*a **b <em>c</em> d** e*'],
    // At a strike's edge the italic's neighbour is `~~`, which the check does not classify.
    ['italic inside a strike in bold, at its edge', '<p><strong>a <s><em>b</em></s> c</strong></p>', '**a ~~<em>b</em>~~ c**'],
    // A plain span's text is the neighbour.
    ['a span ending in a space before', '<p><strong>a <span>x </span><em>b</em> c</strong></p>', '**a x *b* c**'],
    ['a span starting with a space after', '<p><strong>a <em>b</em><span> x</span> c</strong></p>', '**a *b* x c**'],
    ['a span ending in a letter before', '<p><strong>a <span>x</span><em>(b)</em> c</strong></p>', '**a x<em>(b)</em> c**'],
    // A run inside one of its own length would join its delimiter: tags.
    ['bold in bold in bold', '<p>a( <strong><strong><strong>_(a</strong></strong>(b</strong> c</p>', String.raw`a( **<strong><strong>\_(a</strong></strong>(b** c`],
    ['italic in italic', '<p>=( <em><em><strong>(a)_.c(</strong></em><mark>é_(b</mark></em>a</p>', String.raw`\=( *<em><strong>(a)\_.c(</strong></em>==é_(b==*<!---->a`],
    ['bold inside 8 spans', `<p>q${'<span>'.repeat(8)}<strong>(a)</strong>${'</span>'.repeat(8)}q</p>`, 'q<!---->**(a)**<!---->q'],
    ['bold inside 9 spans', `<p>q${'<span>'.repeat(9)}<strong>(a)</strong>${'</span>'.repeat(9)}q</p>`, 'q<strong>(a)</strong>q'],
  ])('direct HTML: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown, { direct: true });
  });

  // The reader takes an escaped `~` at a run's closing edge as punctuation, so a letter after the run needs a separator.
  // After an even number of backslashes the last character is not escaped, so none is needed.
  it.each<[string, string, string]>([
    ['italic', '<p><em>a~</em>b</p>', '*a\\~*<!---->b'],
    ['bold', '<p><strong>a~</strong>b</p>', '**a\\~**<!---->b'],
    ['strike', '<p><s>a~</s>b</p>', '~~a\\~~~<!---->b'],
    ['italic, a letter after two escaped backslashes', '<p><em>a\\\\x</em>b</p>', String.raw`*a\\\\x*b`],
  ])('an escaped ~ at the closing edge: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // A sibling strike writes `~~` first, which the `*` closer takes as a letter, whatever its text starts with.
  it.each<[string, string, string]>([
    ['bold then a strike starting with punctuation', '<p><strong>(a)</strong><s>, x</s></p>', '**(a)**<!---->~~, x~~'],
    ['a struck sentence, bold ending in a tagged italic', '<p><s><strong>See<em>, e.g.</em></strong>, more</s></p>', '**~~See~~<em>~~, e.g.~~</em>**<!---->~~, more~~'],
  ])('a strike after: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // Every nesting × left and right neighbour inside the parent × content edge, outside a space or a letter: one document
  // per nesting, so a few conversions cover the whole matrix.
  const LEFT: Record<string, string> = { edge: '', space: 'a ', punct: 'a.', word: 'a', break: 'a<br>' };
  const RIGHT: Record<string, string> = { edge: '', space: ' z', punct: ',z', word: 'z', break: '<br>z' };
  const CONTENT = ['b', '(b)', 'b.', '(b'];
  const OUTSIDE: Array<[string, string]> = [[' ', ' '], ['q', 'q']];
  it.each<[string, string, string]>([
    ['italic in bold', 'strong', 'em'],
    ['bold in italic', 'em', 'strong'],
  ])('matrix: %s', (_name, outer, inner) => {
    const cases: string[] = [];
    const html: string[] = [];
    for (const [l, left] of Object.entries(LEFT))
      for (const [r, right] of Object.entries(RIGHT))
        for (const content of CONTENT)
          for (const [before, after] of OUTSIDE) {
            cases.push(`${l}|${content}|${r}|${before}`);
            html.push(`<p>x${before}<${outer}>${left}<${inner}>${content}</${inner}>${right}</${outer}>${after}y</p>`);
          }
    expect(cases).toHaveLength(200);
    const source = html.join('');
    const want = paragraphs(htmlToJson(source) as Json);
    const written = [htmlToMarkdownReleasingDom(source)];
    for (let pass = 0; pass < 3; pass++) {
      noStrayComment(written[pass]);
      const page = read(written[pass]);
      const got = paragraphs(page);
      expect(cases.filter((_c, i) => got[i] !== want[i])).toEqual([]);
      written.push(jsonToMarkdown(page));
    }
    // A hard break loses its mark on the first read-back (CCC #1502), so the Markdown is stable from the second export.
    expect(written[3]).toBe(written[2]);
  });
});

describe('a highlight ending in = reads back with its mark (CCC #1624)', () => {
  const link = (href: string, label = href): string => `<a href="${href}">${label}</a>`;
  it.each<[string, string, string]>([
    ['text ending in =', '<p><mark>a=</mark></p>', '==a=<!---->=='],
    ['two =', '<p><mark>a==</mark></p>', '==a=<!---->=<!---->=='],
    ['three =', '<p><mark>a===</mark></p>', '==a=<!---->=<!---->=<!---->=='],
    ['only =', '<p>x <mark>=</mark> y</p>', 'x ==\\=<!---->== y'],
    ['between letters', '<p>q<mark>a=</mark>q</p>', 'q<!---->==a=<!---->==<!---->q'],
    ['before =', '<p><mark>a=</mark>=</p>', '==a=<!---->==<!---->\\='],
    ['inside bold', '<p><strong><mark>a=</mark></strong></p>', '**==a=<!---->==**'],
    ['in a heading', '<h2>x <mark>a=</mark></h2>', '## x ==a=<!---->=='],
    ['= mid-highlight gets no separator', '<p><mark>a=b</mark></p>', '==a=b=='],
    // The engine writes a link outside a highlight, so the label's `==` boundaries leave the href whole.
    ['a link labelled with its href', `<p><mark>${link('https://x.y/?a==')}</mark></p>`, '[==https://x.y/?a=<!---->=<!---->==](https://x.y/?a==)'],
    ['a link label ending in =', `<p><mark>${link('https://e.x', 'see=')}</mark></p>`, '[==see=<!---->==](https://e.x)'],
  ])('%s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // A bare URL in text reads back as a link, which the next export writes outside the highlight.
  it.each<[string, string, string, string, string]>([
    [
      'a URL ending in one =',
      '<p><mark>https://x.y/?a=</mark></p>',
      '==https://x.y/?a=<!---->==',
      `<p><mark>${link('https://x.y/?a=')}</mark></p>`,
      '[==https://x.y/?a=<!---->==](https://x.y/?a=)',
    ],
    [
      'a URL, then text ending in =',
      '<p><mark>https://x.y/ a=</mark></p>',
      '==https://x.y/ a=<!---->==',
      `<p><mark>${link('https://x.y/')} a=</mark></p>`,
      '[==https://x.y/==](https://x.y/) ==a=<!---->==',
    ],
    // Known limitation: the reader's autolink stops at the first boundary, so the link ends one `=` short; the text and
    // the highlight read back exact.
    [
      'known limitation: a URL ending in == at the end of the highlight',
      '<p><mark>https://x.y/?a==</mark></p>',
      '==https://x.y/?a=<!---->=<!---->==',
      `<p><mark>${link('https://x.y/?a=')}=</mark></p>`,
      '[==https://x.y/?a=<!---->==<!---->](https://x.y/?a=)<!---->==\\=<!---->==',
    ],
  ])('%s', (_name, html, markdown, expected, later) => {
    expectRoundTrip(html, markdown, { expected, later });
  });
});

// A list item's later paragraph and a to-do's text after an empty first paragraph start a line of their own (#1600).
describe('a nested run and a highlight ending in = in a list item (CCC #1624, #1600)', () => {
  const later = (inner: string): string => `<ul><li><p>a</p><p>${inner}</p></li></ul>`;
  const todo = (inner: string): string =>
    `<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p></p><p>${inner}</p></div></li></ul>`;
  const nested = 'x <strong>see <em>(b)</em>.</strong> y';
  it.each<[string, string, string]>([
    ['a nested run in a later paragraph', later(nested), '- a\n  \n  x **see <em>(b)</em>.** y'],
    ['a nested run in a to-do after an empty paragraph', todo(nested), '- [ ] <!---->\n\n  x **see <em>(b)</em>.** y'],
    ['a highlight ending in = in a later paragraph', later('<mark>a=</mark>'), '- a\n  \n  ==a=<!---->=='],
    ['a highlight ending in = in a to-do after an empty paragraph', todo('<mark>a=</mark>'), '- [ ] <!---->\n\n  ==a=<!---->=='],
  ])('%s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });
});
