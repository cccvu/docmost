/**
 * The `==highlight==` and math Markdown readers stay linear. Fork-owned.
 *
 * A quadratic reader (every unclosed opener rescanning to the end of the paragraph) holds the one shared conversion
 * worker past its 7 s deadline on ~120 KB of Markdown. Timed by `markdown-linearity.testkit.ts`. Its own file, so its
 * large inputs do not add to another spec file's worker heap.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { expectLinear, measure } from './markdown-linearity.testkit';

const md = (markdown: string): string => markdownToHtml(markdown) as string;

describe('==highlight== and math readers stay linear', () => {
  // Every `==` scans to the end of the text, as the quadratic reader did.
  const quadratic = (s: string) => {
    let h = 0;
    for (let i = s.indexOf('=='); i !== -1; i = s.indexOf('==', i + 2)) {
      for (let j = i; j < s.length; j++) h = (h + s.charCodeAt(j)) | 0;
    }
    return [md(s), h];
  };
  const input = '(==a '.repeat(12_000);
  // Three rounds put three reference samples between the timed side's samples, so one stall cannot make these pass.
  it('the measurement itself: quadratic extra work on unclosed openers fails the input bound', () => {
    const unclosedOnly = (s: string) => (s.includes('==x==') ? md(s) : quadratic(s));
    expect(measure(unclosedOnly, input, { minRounds: 3 })).toMatchObject({ inputLinear: false });
  }, 60_000);

  it('the measurement itself: quadratic extra work on every opener fails the benign bound', () => {
    expect(measure(quadratic, input, { minRounds: 3 })).toMatchObject({ benignLinear: false });
  }, 60_000);

  it.each([
    ['==a ', 30_000],
    ['(==a ', 24_000],
    ['a==b `c` ', 20_000],
    ['a == b `c` ', 12_000],
    ['==a `', 20_000],
    // Larger: reading the previous token's growing `raw` copied the whole run per `==`, quadratic past ~300 KB.
    ['==a ', 120_000],
    ['a==b ', 100_000],
  ])('%j × %i stays linear', (unit, times) => {
    expectLinear(measure(md, unit.repeat(times)));
  }, 60_000);

  // Math (#1445): unclosed inline openers (an escaped `\$` never closes one), escapes that split the text into many
  // segments (each one a `start()` call), and escaped `$$`.
  it.each([
    ['$a\\$ ', 24_000],
    [' $a\\', 30_000],
    ['xa\\$ ', 24_000],
    ['$$x\\', 20_000],
    ['$a ', 40_000],
    ['\\$$a\n', 40_000],
  ])('math %j × %i stays linear', (unit, times) => {
    expectLinear(measure(md, unit.repeat(times)));
  }, 60_000);
});
