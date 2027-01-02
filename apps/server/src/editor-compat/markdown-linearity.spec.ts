/**
 * The `==highlight==` and math Markdown readers stay linear. Fork-owned.
 *
 * A quadratic reader (every unclosed opener rescanning to the end of the paragraph) holds the one shared conversion
 * worker past its 7 s deadline on ~120 KB of Markdown. Counted by `markdown-linearity.testkit.ts`. Its own file, so
 * its large inputs do not add to another spec file's worker heap.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { createRequire } from 'node:module';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import {
  BLOCK_SCANS,
  HIGHLIGHT_READ,
  HIGHLIGHT_START,
  INLINE_MATH,
  MATH_START,
  type Meter,
  READ_METERS,
  expectLinear,
  measure,
  reading,
} from './markdown-linearity.testkit';

const md = (markdown: string): string => markdownToHtml(markdown) as string;

describe('==highlight== and math readers stay linear', () => {
  // The quadratic reader: every opener searches on to the end of the paragraph. Driven through the real tokenizer on
  // each opener's suffix with every later `==` removed but a final closer's, so no opener stops the search early.
  const searchToEnd = (s: string): void => {
    const lexer = { inlineTokens: () => [] };
    const last = s.endsWith('==') ? s.length - 2 : s.length;
    for (let i = s.indexOf('=='); i !== -1 && i < last; i = s.indexOf('==', i + 2)) {
      const rest = '==' + s.slice(i + 2, last).split('==').join('') + s.slice(last);
      highlightExtension.tokenizer.call({ lexer }, rest, []);
    }
  };
  it.each([
    ['unclosed openers', '(==a '.repeat(2_000)],
    ['openers that all close at the end', '(==a '.repeat(2_000) + 'x=='],
  ])('the measurement itself: searching to the end of the paragraph per opener fails the bound, %s', (_, input) => {
    const m = reading(measure(searchToEnd, input, [HIGHLIGHT_READ]), 'highlight tokenizer');
    expect(m.perChar).toBeGreaterThan(100);
  });

  it.each<[string, number, Meter[]]>([
    ['==a ', 30_000, [HIGHLIGHT_READ, HIGHLIGHT_START]],
    ['(==a ', 24_000, [HIGHLIGHT_READ, HIGHLIGHT_START]],
    ['a==b `c` ', 20_000, [HIGHLIGHT_READ, HIGHLIGHT_START]],
    ['a == b `c` ', 12_000, [HIGHLIGHT_START]], // no opener: the tokenizer reads nothing
    ['==a `', 20_000, [HIGHLIGHT_READ, HIGHLIGHT_START]],
    // Larger: reading the previous token's growing `raw` copied the whole run per `==`, quadratic past ~300 KB.
    ['==a ', 120_000, [HIGHLIGHT_READ, HIGHLIGHT_START]],
    ['a==b ', 100_000, [HIGHLIGHT_READ, HIGHLIGHT_START]],
  ])('%j × %i stays linear', (unit, times, meters) => {
    expectLinear(measure(md, unit.repeat(times), [...READ_METERS, ...meters]));
  }, 60_000);

  // Math (#1445): unclosed inline openers (an escaped `\$` never closes one), escapes that split the text into many
  // segments (each one a `start()` call), and escaped `$$`. At a `$$` the bound leaves no table to marked.
  it.each<[string, number, Meter[]]>([
    ['$a\\$ ', 24_000, [...READ_METERS, MATH_START, INLINE_MATH]],
    [' $a\\', 30_000, [...READ_METERS, MATH_START, INLINE_MATH]],
    ['xa\\$ ', 24_000, [...READ_METERS, MATH_START]], // no opener: the tokenizer reads nothing
    ['$$x\\', 20_000, [BLOCK_SCANS, MATH_START, INLINE_MATH]],
    ['$a ', 40_000, [...READ_METERS, MATH_START, INLINE_MATH]],
    ['\\$$a\n', 40_000, [...READ_METERS, MATH_START, INLINE_MATH]],
  ])('math %j × %i stays linear', (unit, times, meters) => {
    expectLinear(measure(md, unit.repeat(times), meters));
  }, 60_000);

  // `start()` per text segment (#1601): with `breaks`, every line break starts a segment, and marked calls the
  // highlight `start()` on the rest of the paragraph once per segment. Each `==` is found once per inline run.
  it.each([
    ['no `==` ahead', 'a =\n'.repeat(80_000)],
    ['one `==` at the end', 'a =\n'.repeat(80_000) + '==x=='],
  ])('a hard break per segment, %s: start() reads each character at most twice', (_, input) => {
    expectLinear(measure(md, input, [...READ_METERS, HIGHLIGHT_START]));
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
