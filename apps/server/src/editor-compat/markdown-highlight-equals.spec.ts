/**
 * CCC #1701 — a highlight whose written text holds a `==` the reader could take as its closer (in text, a link label or
 * a link URL) is written as `<mark>…</mark>` tags and keeps its mark over a Markdown round trip read back by the real
 * reader. Fork-owned; the rule is editor-ext `ccc/markdown/mark-edge-breaks.ts` (`highlightStopsEarly`).
 */
import { highlightStopsEarly } from '@docmost/editor-ext/dist/lib/ccc/markdown/mark-edge-breaks';
import { md } from './markdown-fixtures.testkit';
import { expectRoundTrip, matrixMisreads } from './markdown-round-trip.testkit';

const link = (href: string, label = href): string => `<a href="${href}">${label}</a>`;

describe('a highlight holding == reads back with its mark (CCC #1701)', () => {
  it.each<[string, string, string]>([
    ['text', '<p><mark>a== b</mark></p>', '<mark>a== b</mark>'],
    ['between letters', '<p>a== b <mark>a==b</mark></p>', 'a== b <mark>a==b</mark>'],
    ['an escaped _ after ==', '<p><mark>a==_b</mark></p>', '<mark>a==\\_b</mark>'],
    ['next to letters', '<p>q<mark>a== b</mark>q</p>', 'q<mark>a== b</mark>q'],
    ['inside bold', '<p><strong><mark>a== b</mark></strong></p>', '**<mark>a== b</mark>**'],
    ['with a break inside', '<p><mark>a==<br>b</mark></p>', '<mark>a==  \nb</mark>'],
    ['in a heading', '<h2>x <mark>a== b</mark></h2>', '## x <mark>a== b</mark>'],
    [
      'in a table cell',
      '<table><tr><td><p>h</p></td></tr><tr><td><p><mark>a== b</mark></p></td></tr></table>',
      '|     |\n| --- |\n| h   |\n| <mark>a== b</mark> |',
    ],
    // The engine writes a link outside a highlight.
    ['a link label', `<p>${link('https://e.x', '<mark>see== x</mark>')}</p>`, '[<mark>see== x</mark>](https://e.x)'],
  ])('tags: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // Edge breaks are written outside the tags as `<br>` and read back outside the mark (CCC #1502).
  it('tags: with edge breaks', () => {
    const expected = '<p>x<br><mark>a== b</mark><br>y</p>';
    expectRoundTrip('<p>x<mark><br>a== b<br></mark>y</p>', 'x<br><mark>a== b</mark><br>y', {
      expected,
      later: 'x  \n<mark>a== b</mark>  \ny',
    });
  });

  // A highlight around a link reaches Turndown only from HTML; the engine writes the link outside it.
  it.each<[string, string, string, string]>([
    [
      'a link URL and label ending in ==',
      `<p><mark>${link('https://x.y/?a==', 'see==')}</mark></p>`,
      '<mark>[see==](https://x.y/?a==)</mark>',
      '[==see=<!---->=<!---->==](https://x.y/?a==)',
    ],
    [
      'a link URL holding ==',
      `<p><mark>${link('https://x.y/?a==b', 'x')}</mark></p>`,
      '<mark>[x](https://x.y/?a==b)</mark>',
      '[==x==](https://x.y/?a==b)',
    ],
  ])('direct HTML: %s', (_name, html, markdown, later) => {
    expectRoundTrip(html, markdown, { direct: true, later });
  });

  // A bare URL in text reads back as a link, which the next export writes outside the highlight.
  it('an autolink holding ==', () => {
    expectRoundTrip('<p><mark>https://x.y/?a==b</mark></p>', '<mark>https://x.y/?a==b</mark>', {
      expected: `<p><mark>${link('https://x.y/?a==b')}</mark></p>`,
      later: '[<mark>https://x.y/?a==b</mark>](https://x.y/?a==b)',
    });
  });

  // No run of exactly two `=` the reader could stop at: `==` as before.
  it.each<[string, string, string]>([
    ['one =', '<p><mark>a=b</mark></p>', '==a=b=='],
    ['===', '<p><mark>a===b</mark></p>', '==a===b=='],
    ['====', '<p><mark>a====b</mark></p>', '==a====b=='],
    ['trailing ==', '<p><mark>a==</mark></p>', '==a=<!---->=<!---->=='],
    ['an escaped opener', '<p><mark>a ==b</mark></p>', '==a \\==b=='],
  ])('unchanged: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // Every text of up to 5 characters over a small alphabet reads back inside a highlight.
  const ALPHABET = ['a', '=', '\\', '`', ' '];
  const strings = (max: number): string[] => {
    const out: string[] = [];
    let level = [''];
    for (let n = 1; n <= max; n++) {
      level = level.flatMap((s) => ALPHABET.map((c) => s + c));
      out.push(...level);
    }
    return out;
  };
  const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

  it('every short text reads back inside a highlight', () => {
    const texts = strings(5).filter((s) => s.trim() !== '');
    const { wrong } = matrixMisreads(
      texts,
      texts.map((s) => `<p>x <mark>${escapeHtml(s)}</mark> y</p>`).join(''),
    );
    expect(wrong).toEqual([]);
  });

  // The predicate leans toward tags: wherever the reader misreads `==t==`, it holds. `t` as the writer could write it:
  // no edge space (written outside), no first `=` (escaped), no last `=` (each gets a `<!---->`), no last lone `\`.
  it('holds wherever the reader stops a highlight early', () => {
    const inline = (markdown: string): string => md(`x ${markdown} y`).trim();
    const missed = strings(5).filter(
      (t) =>
        t.trim() === t &&
        !t.startsWith('=') &&
        !t.endsWith('=') &&
        /(?:^|[^\\])(?:\\\\)*$/.test(t) &&
        !highlightStopsEarly(t) &&
        inline(`==${t}==`) !== inline(t).replace(/^<p>x /, '<p>x <mark>').replace(/ y<\/p>$/, '</mark> y</p>'),
    );
    expect(missed).toEqual([]);
  });

  it.each<[string, boolean]>([
    ['a==b', true],
    ['a== b', true],
    ['a\\==b', false],
    ['a\\\\==b', true],
    ['a\\===b', true],
    ['a=b', false],
    ['a===b', false],
    ['a\\==', false],
    ['a=<!---->=<!---->', false],
  ])('the predicate on %s', (written, stops) => {
    expect(highlightStopsEarly(written)).toBe(stops);
  });
});
