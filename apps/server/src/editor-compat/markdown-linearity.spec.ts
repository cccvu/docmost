/**
 * The `==highlight==` and math Markdown readers stay linear. Fork-owned.
 *
 * A quadratic reader (every unclosed opener rescanning to the end of the paragraph) holds the one shared conversion
 * worker past its 7 s deadline on ~120 KB of Markdown. Timed by `markdown-linearity.testkit.ts`. Its own file, so its
 * large inputs do not add to another spec file's worker heap.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { createRequire } from 'node:module';
import {
  highlightExtension,
  startScannedChars,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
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

  // `start()` per text segment (#1601): with `breaks`, every line break starts a segment, and marked calls the
  // highlight `start()` on the rest of the paragraph once per segment. Each `==` is found once per inline run.
  it.each([
    ['no `==` ahead', 'a =\n'.repeat(80_000)],
    ['one `==` at the end', 'a =\n'.repeat(80_000) + '==x=='],
  ])('a hard break per segment, %s: start() reads each character at most twice', (_, input) => {
    const before = startScannedChars();
    md(input);
    const perChar = (startScannedChars() - before) / input.length;
    expect(perChar).toBeGreaterThan(0);
    expect(perChar).toBeLessThanOrEqual(2);
    expectLinear(measure(md, input));
  }, 60_000);

  it('the measurement itself: a plain indexOf start() rescans the rest of the paragraph per segment', () => {
    const { Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');
    let read = 0;
    const m = new Marked();
    m.use({
      extensions: [
        {
          ...highlightExtension,
          start(src: string) {
            const found = src.indexOf('==');
            read += found === -1 ? src.length : found + 2;
            return found === -1 ? undefined : found;
          },
        },
      ],
    });
    m.setOptions({ breaks: true });
    const input = 'a =\n'.repeat(4_000);
    m.parse(input);
    expect(read / input.length).toBeGreaterThan(100);
  });

  it('start() reads plainly on a text that is not its run, or is longer than the text it remembered', () => {
    const lexer = { inlineTokens: () => [] };
    const run: never[] = [];
    const see = (src: string) => highlightExtension.tokenizer.call({ lexer }, src, run);
    const start = (src: string) => highlightExtension.start.call({ lexer }, src);
    see('xa ==b');
    expect(start('a ==b')).toBe(2);
    expect(start('q ==')).toBe(2); // not the run the tokenizer saw
    see('yb c ==d ==');
    expect(start('b c ==d ==')).toBe(4); // the same run, longer than the remembered text
  });

  it('a highlight across hard breaks after many segments reads as before', () => {
    const lines = (n: number) => 'a =\n'.repeat(n);
    const html = (n: number) => 'a =<br>'.repeat(n);
    expect(md(`${lines(2_000)}x ==b\nc== y\n${lines(2_000)}==d\ne==`)).toBe(
      `<p>${html(2_000)}x <mark>b<br>c</mark> y<br>${html(2_000)}<mark>d<br>e</mark></p>\n`,
    );
  });
});
