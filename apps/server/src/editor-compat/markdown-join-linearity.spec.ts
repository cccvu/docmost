/**
 * Turndown's `join` stays linear, with stock output (#1625). Fork-owned.
 *
 * Stock `process()` re-reads the growing output's trailing newlines once per child, and each read flattens the output
 * string, so one paragraph with many inline pieces is quadratic (seconds at ~20k pieces). The patch
 * (`patches/@joplin__turndown@4.0.82.patch`) keeps the trailing-newline count in a variable instead. This pins: the
 * growth is linear (with a quadratic control proving the measurement can fail), the output is stock's (goldens taken
 * from unpatched 4.0.82), and every lib build of the installed Turndown carries the patch, so a version bump that
 * drops it goes red.
 *
 * Linearity is counted, never timed: the characters `substring` returns, which is how stock's `join` copies the output
 * on each child. A re-read that copies by other means is not counted.
 */
import { htmlToMarkdown } from '@docmost/editor-ext';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { growth, MAX_GROWTH, withPatches } from './string-work.testkit';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const TurndownService = fromEditorExt('@joplin/turndown') as new () => { turndown(html: string): string };
const MARKER = '[ccc #1625]';

const UNIT = 'q<strong>(a)</strong>';
const paragraph = (pieces: number) => `<p>${UNIT.repeat(pieces)}</p>`;
// 60 KB at most: past 64 KiB the HTML parser's own buffer trimming calls `substring` too.
const SIZES = [750, 1_500, 3_000];

/** Characters `String.prototype.substring` returns while `fn` runs. */
function substringChars(fn: () => unknown): number {
  let chars = 0;
  const substring = (original: (this: string, start: number, end?: number) => string) =>
    function (this: string, start: number, end?: number) {
      const out = original.call(this, start, end);
      chars += out.length;
      return out;
    };
  withPatches([[String.prototype, 'substring', substring]], fn);
  return chars;
}

/** The count at each of `SIZES` pieces; one that saw no work fails. */
const substringGrowth = (convert: (pieces: number) => unknown) =>
  growth(
    SIZES.map((n) => {
      const chars = substringChars(() => convert(n));
      expect(chars).toBeGreaterThanOrEqual(n);
      return chars;
    }),
  );

/** Stock 4.0.82's `join` and its two trims. */
const trimLeadingNewlines = (string: string) => string.replace(/^\n*/, '');
function trimTrailingNewlines(string: string) {
  let indexEnd = string.length;
  while (indexEnd > 0 && string[indexEnd - 1] === '\n') indexEnd--;
  return string.substring(0, indexEnd);
}
function stockJoin(output: string, replacement: string) {
  const s1 = trimTrailingNewlines(output);
  const s2 = trimLeadingNewlines(replacement);
  const nls = Math.max(output.length - s1.length, replacement.length - s2.length);
  return s1 + '\n\n'.substring(0, nls) + s2;
}

describe('Turndown join stays linear (#1625)', () => {
  it('the measurement itself: stock join fails the bound', () => {
    const joined = (pieces: number) => {
      let out = '';
      for (let i = 0; i < pieces; i++) out = stockJoin(out, 'q**(a)**<!---->');
      return out;
    };
    expect(substringGrowth(joined)).toBeGreaterThan(MAX_GROWTH);
  });

  it('one paragraph of many inline pieces grows linearly (htmlToMarkdown, the server and client writer)', () => {
    expect(substringGrowth((pieces) => htmlToMarkdown(paragraph(pieces)))).toBeLessThanOrEqual(MAX_GROWTH);
  });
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
