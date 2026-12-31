/**
 * CCC #1700 — a `*`/`**` run whose closer touches a sibling run's `*` opener keeps both marks over a Markdown round trip
 * read back by the real reader: one `<!---->` is written between them. Fork-owned; the rules are editor-ext
 * `ccc/markdown/mark-edge-breaks.ts`.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { expectRoundTrip, matrixMisreads } from './markdown-round-trip.testkit';

describe('touching sibling * runs read back with their marks (CCC #1700)', () => {
  it.each<[string, string, string]>([
    ['bold ending in an italic, then italic', '<p><strong>a <em>b</em></strong><em>c</em></p>', '**a *b***<!---->*c*'],
    ['italic, then bold starting with an italic', '<p><em>a</em><strong><em>b</em> c</strong></p>', '*a*<!---->***b* c**'],
    // One seam, written after the closer; the opener's side writes none.
    ['bold, then italic starting with punctuation', '<p><strong>a</strong><em>(c)</em></p>', '**a**<!---->*(c)*'],
    ['bold ending in punctuation, then italic', '<p><strong>a.</strong><em>c</em></p>', '**a.**<!---->*c*'],
    ['italic, then bold', '<p>x <em>a</em><strong>b</strong> y</p>', 'x *a*<!---->**b** y'],
  ])('%s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown);
  });

  // The engine splits bold at a text style (a higher-priority mark), so three bold runs touch. The colour is not
  // written (Markdown has none), so the bold reads back as one run.
  it('bold split at a colour span', () => {
    expectRoundTrip(
      '<p><strong>a<span style="color: #e03131">x.</span><em>b</em> c</strong></p>',
      '**a**<!---->**x.**<!---->***b* c**',
      { expected: '<p><strong>ax.<em>b</em> c</strong></p>', later: '**ax.*b* c**' },
    );
  });

  // Adjacent runs of one kind and other shapes the engine merges or reorders reach Turndown only from HTML.
  it.each<[string, string, string]>([
    ['two italics', '<p><em>a</em><em>b</em></p>', '*a*<!---->*b*'],
    ['two bolds', '<p><strong>a</strong><strong>b</strong></p>', '**a**<!---->**b**'],
    [
      'bold, then bold in bold starting with a highlight',
      '<p><strong>!a "</strong><strong><strong><mark>,c,(aé</mark> .</strong></strong></p>',
      '**!a "**<!---->**<strong>==,c,(aé== .</strong>**',
    ],
    // Nested touching runs keep the tag path (CCC #1624).
    ['two italics inside bold', '<p><strong><em>a</em><em>b</em></strong></p>', '**<em>a</em><em>b</em>**'],
    ['two italics inside bold, between words', '<p><strong>x <em>a</em><em>(b)</em> y</strong></p>', '**x <em>a</em><em>(b)</em> y**'],
  ])('direct HTML: %s', (_name, html, markdown) => {
    expectRoundTrip(html, markdown, { direct: true });
  });

  // Nothing touches: no seam. An edge space or break is written outside its run and reads back outside it.
  const spaced = '<p><strong>a</strong> <em>b</em></p>';
  const broken = '<p><strong>a</strong><br><em>b</em></p>';
  it.each<[string, string, string, string]>([
    ['a space at the end of the first', '<p><strong>a </strong><em>b</em></p>', '**a** *b*', spaced],
    ['a space at the start of the second', '<p><strong>a</strong><em> b</em></p>', '**a** *b*', spaced],
    ['a break at the end of the first', '<p><strong>a<br></strong><em>b</em></p>', '**a**<br>*b*', broken],
    ['a break at the start of the second', '<p><strong>a</strong><em><br>b</em></p>', '**a**<br>*b*', broken],
    ['a break between', broken, '**a**  \n*b*', broken],
  ])('no seam: %s', (_name, html, markdown, expected) => {
    expectRoundTrip(html, markdown, { expected, later: jsonToMarkdown(htmlToJson(expected)) });
  });

  it.each<[string, string, string]>([
    ['italic in a link after bold', '<p><strong>a</strong><a href="https://e.x"><em>b</em></a></p>', '**a**[*b*](https://e.x)'],
    ['bold in a link after italic', '<p><em>a</em><a href="https://e.x"><strong>b</strong></a></p>', '*a*[**b**](https://e.x)'],
    ['bold in a link before italic', '<p><a href="https://e.x"><strong>a</strong></a><em>b</em></p>', '[**a**](https://e.x)*b*'],
    ['italic in a link before bold', '<p><a href="https://e.x"><em>a</em></a><strong>b</strong></p>', '[*a*](https://e.x)**b**'],
    ['a highlight after bold', '<p><strong>a</strong><mark>b</mark></p>', '**a**<!---->==b=='],
    ['a strike after bold', '<p><strong>a</strong><s>b</s></p>', '**a**~~b~~'],
    ['text * after bold', '<p><strong>a</strong>*b</p>', '**a**\\*b'],
  ])('unchanged: %s', (_name, html, markdown) => {
    expect(jsonToMarkdown(htmlToJson(html))).toBe(markdown);
    expectRoundTrip(html, markdown);
  });

  // Each kind × each kind, with a letter or punctuation at each touching edge, the second run's edge plain or a nested
  // run of the other kind, between spaces or letters: one document per pair.
  const KINDS: Record<string, [string, string]> = { em: ['<em>', '</em>'], strong: ['<strong>', '</strong>'] };
  const other = (k: string): string => (k === 'em' ? 'strong' : 'em');
  const LAST = ['a', 'a.'];
  const FIRST = ['b', '(b'];
  const OUTSIDE: Array<[string, string]> = [[' ', ' '], ['q', 'q']];
  it.each<[string, string]>([
    ['em', 'em'],
    ['em', 'strong'],
    ['strong', 'em'],
    ['strong', 'strong'],
  ])('matrix: %s then %s', (left, right) => {
    const names: string[] = [];
    const html: string[] = [];
    const [lo, lc] = KINDS[left];
    const [ro, rc] = KINDS[right];
    const [lio, lic] = KINDS[other(left)];
    const [rio, ric] = KINDS[other(right)];
    for (const last of LAST)
      for (const first of FIRST)
        for (const nested of ['plain', 'left nested', 'right nested'])
          for (const [before, after] of OUTSIDE) {
            names.push(`${last}|${first}|${nested}|${before}`);
            const l = nested === 'left nested' ? `x ${lio}${last}${lic}` : last;
            const r = nested === 'right nested' ? `${rio}${first}${ric} y` : first;
            html.push(`<p>x${before}${lo}${l}${lc}${ro}${r}${rc}${after}y</p>`);
          }
    expect(names).toHaveLength(24);
    const { wrong, written } = matrixMisreads(names, html.join(''));
    expect(wrong).toEqual([]);
    // Each touching pair gets exactly one seam between the runs.
    const blocks = written[0].split('\n\n');
    expect(blocks).toHaveLength(24);
    expect(blocks.filter((p) => !/\*<!---->\*/.test(p) || p.split('<!---->').length !== 2)).toEqual([]);
  });
});
