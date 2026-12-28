/**
 * Turndown's `join` stays linear, with stock output (#1625). Fork-owned.
 *
 * Stock `process()` re-reads the growing output's trailing newlines once per child, and each read flattens the output
 * string, so one paragraph with many inline pieces is quadratic (seconds at ~20k pieces). The patch
 * (`patches/@joplin__turndown@4.0.82.patch`) keeps the trailing-newline count in a variable instead. This pins: the
 * growth is linear (with a quadratic control proving the measurement can fail), the output is stock's (goldens taken
 * from unpatched 4.0.82), and every lib build of the installed Turndown carries the patch, so a version bump that
 * drops it goes red. Its own file, so its large inputs add to no other spec file's heap.
 *
 * Not `markdown-linearity.testkit.ts`: its references are stock marked, a Markdown reader; this is the HTML → Markdown
 * writer, so it compares its own time at n and 4n pieces, with interleaved best-of samples in the same style.
 */
import { htmlToMarkdown } from '@docmost/editor-ext';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const TurndownService = fromEditorExt('@joplin/turndown') as new () => { turndown(html: string): string };
const MARKER = '[ccc #1625]';

const UNIT = 'q<strong>(a)</strong>';
const paragraph = (pieces: number) => `<p>${UNIT.repeat(pieces)}</p>`;
const piecesOf = (html: string) => (html.length - 7) / UNIT.length;

let sink: unknown;
const time = (fn: () => unknown): number => {
  const started = performance.now();
  sink = fn(); // kept live, so V8 cannot drop the measured call
  return performance.now() - started;
};

/**
 * Best-of times at `n` and `4n` pieces, sampled in turn so load inflates both sides alike. Linear is ~4x (measured
 * 3.5-4x), quadratic ~16x or more (stock htmlToMarkdown: 23x at 5k → 20k pieces, 13x with V8's optimizing compilers
 * off); the bound sits between.
 */
const RATIO_BOUND = 8;
function growth(convert: (html: string) => unknown, n: number, rounds = 3) {
  const small = paragraph(n);
  const large = paragraph(4 * n);
  let smallMs = Infinity;
  let largeMs = Infinity;
  for (let i = 0; i < rounds; i++) {
    smallMs = Math.min(smallMs, time(() => convert(small)));
    largeMs = Math.min(largeMs, time(() => convert(large)));
  }
  smallMs = Math.min(smallMs, time(() => convert(small)));
  return { ratio: largeMs / smallMs, smallMs, largeMs, n };
}

/** Stock join's cost shape: read the growing output's tail once per piece (each read flattens it). */
function stockShapedJoin(pieces: number): string {
  let out = '';
  for (let i = 0; i < pieces; i++) {
    let end = out.length;
    while (end > 0 && out[end - 1] === '\n') end--;
    out = out.substring(0, end) + 'q**(a)**<!---->';
  }
  return out;
}

describe('Turndown join stays linear (#1625)', () => {
  it('the measurement itself: a stock-shaped join fails the bound', () => {
    // The join alone: its cost is string copying, quadratic on any machine (measured 48-80x). Not added to a
    // conversion: the conversion is linear and its speed relative to the copy varies by runner, so the sum's ratio
    // does too (6.0 on a CI runner, 12.8 locally).
    const m = growth((html) => stockShapedJoin(piecesOf(html)), 5_000, 2);
    if (!(m.ratio >= RATIO_BOUND)) throw new Error(`want ratio >= ${RATIO_BOUND}, got ${JSON.stringify(m)}`);
  }, 120_000);

  it('one paragraph of many inline pieces grows linearly (htmlToMarkdown, the server and client writer)', () => {
    const m = growth((html) => htmlToMarkdown(html), 5_000);
    if (!(m.ratio < RATIO_BOUND)) throw new Error(`want ratio < ${RATIO_BOUND}, got ${JSON.stringify(m)}`);
  }, 120_000);
});

describe('Turndown output is stock 4.0.82 (#1625)', () => {
  // Taken from unpatched @joplin/turndown 4.0.82 with default options.
  const GOLDENS: Array<[string, string, string]> = [
    [
      'blocks',
      '<h1>T</h1><p>a</p><p>b</p><blockquote><p>q</p><p>r</p></blockquote><hr><pre><code>x\n\ny</code></pre><p>c</p>',
      'T\n=\n\na\n\nb\n\n> q\n> \n> r\n\n* * *\n\n    x\n    \n    y\n\nc',
    ],
    [
      'nested lists (an item ending in newlines)',
      '<ul><li>a<ul><li>b<ol><li>c</li><li>d</li></ol></li></ul></li><li><p>e</p><p>f</p></li></ul><p>after</p>',
      '* a\n    * b\n        1.  c\n        2.  d\n* e\n    \n    f\n    \n\nafter',
    ],
    [
      'trailing newlines',
      '<p>a<br></p><p><br></p><p>b<br><br>c</p><div>d<br><br><br></div><p>e</p>',
      'a  \n\n  \n\nb  \n<br/>c\n\nd  \n<br/><br/>\n\ne',
    ],
    [
      'empty nodes',
      '<p></p><div></div><p>x</p><span></span><strong></strong><p></p><em> </em><p>y</p><div><p></p></div>',
      'x\n\ny',
    ],
    ['br', 'a<br>b<br><br>c<p>d<br></p><br><br>e', 'a  \nb  \n<br/>c\n\nd  \n\n  \n<br/>e'],
    [
      'code (the unjoined path)',
      '<pre><code>\n\nlead\n\ntrail\n\n</code></pre><p>z</p><code>in\nline</code>',
      '    \n    \n    lead\n    \n    trail\n    \n    \n\nz\n\n`in line`',
    ],
    ['text between blocks', '<div><p>a</p>text<p>b</p>tail</div><div>\n\n<span>s</span>\n\n</div>', 'a\n\ntext\n\nb\n\ntail\n\ns'],
  ];

  it.each(GOLDENS)('%s', (_name, html, markdown) => {
    expect(new TurndownService().turndown(html)).toBe(markdown);
  });

  it('a dense paragraph', () => {
    const range = Array.from({ length: 30 }, (_, i) => i);
    const html = `<p>${range.map((i) => `w${i} <strong>(b${i})</strong> <em>i</em><a href="https://e.org/${i}">l</a>`).join('')}</p>`;
    expect(new TurndownService().turndown(html)).toBe(range.map((i) => `w${i} **(b${i})** _i_[l](https://e.org/${i})`).join(''));
  });
});

describe('every installed Turndown build carries the patch (#1625)', () => {
  it('main, browser and every other lib file', () => {
    const pkgPath = fromEditorExt.resolve('@joplin/turndown/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string; main: string; browser: string };
    expect(pkg.version).toBe('4.0.82'); // a bump must re-patch (and re-take the goldens)
    const root = dirname(pkgPath);
    const libs = readdirSync(join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`);
    const files = new Set([pkg.main, pkg.browser, ...libs].map((f) => f.replace(/^\.\//, '')));
    expect(files.size).toBeGreaterThanOrEqual(2);
    for (const f of files) expect([f, readFileSync(join(root, f), 'utf8').includes(MARKER)]).toEqual([f, true]);
  });
});
