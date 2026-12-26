/**
 * The `==highlight==` and math Markdown readers stay linear. Fork-owned.
 *
 * A quadratic reader (every unclosed opener rescanning to the end of the paragraph) holds the one shared conversion
 * worker past its 7 s deadline on ~120 KB of Markdown. Timed against references measured in the same run, with
 * interleaved best-of samples, so a slowdown on a loaded runner cannot fail it and a quadratic reader cannot pass it.
 * Its own file, so its large inputs do not add to markdown-fidelity.spec.ts's worker heap.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';

const md = (markdown: string): string => markdownToHtml(markdown) as string;

describe('==highlight== and math readers stay linear', () => {
  // Two references, both anchored on stock marked:
  //  - the input against stock marked on the same input (marked has its own cost on code-span-heavy text) plus our
  //    reader on a benign input of the same length and shape (every highlight closes);
  //  - that benign time against stock marked on the same shape with `**` (as many inline tokens), so a regression
  //    that slows every opener, closed or not, cannot hide in the first reference.
  // Linear, each stays within a small multiple of its reference (input 0.2-0.3x, benign 1.4-3.3x of stock); quadratic,
  // it is 30–1000x.
  const stockMarked = new (createRequire(require.resolve('@docmost/editor-ext'))('marked').Marked)();
  const MIN_ROUNDS = 2;
  const MAX_ROUNDS = 25;
  const BUDGET_MS = 1_000;
  let sink: unknown;
  const time = (fn: () => unknown): number => {
    const started = performance.now();
    sink = fn(); // kept live, so V8 cannot drop the measured call
    return performance.now() - started;
  };
  /**
   * Best-of times, sampled in turn (input, benign, stock on the input, stock on the strong shape) for up to
   * `MAX_ROUNDS` rounds, stopping after `BUDGET_MS` once `minRounds` are done, then one closing benign and input
   * sample. The minimum is kept: preemption only adds time. Each timed side's samples come first and last around its
   * reference's, so a slowdown that inflates every sample of one side also covers every reference sample between them.
   * At least two rounds: a regressed input outlasts the budget, and its bound must not rest on one reference sample.
   */
  const measure = (convert: (s: string) => unknown, input: string, { minRounds = MIN_ROUNDS } = {}) => {
    const benign = '==x== '.repeat(Math.ceil(input.length / 6));
    const strong = '**x** '.repeat(Math.ceil(input.length / 6));
    let inputMs = Infinity;
    let benignMs = Infinity;
    let stockMs = Infinity;
    let strongMs = Infinity;
    let rounds = 0;
    const t0 = performance.now();
    while (rounds < MAX_ROUNDS && (rounds < minRounds || performance.now() - t0 < BUDGET_MS)) {
      inputMs = Math.min(inputMs, time(() => convert(input)));
      benignMs = Math.min(benignMs, time(() => convert(benign)));
      stockMs = Math.min(stockMs, time(() => stockMarked.parse(input)));
      strongMs = Math.min(strongMs, time(() => stockMarked.parse(strong)));
      rounds++;
    }
    benignMs = Math.min(benignMs, time(() => convert(benign)));
    inputMs = Math.min(inputMs, time(() => convert(input)));
    const bound = 4 * (stockMs + benignMs) + 20;
    const benignBound = 12 * strongMs + 20;
    const inputLinear = inputMs < bound;
    const benignLinear = benignMs < benignBound;
    return { inputLinear, benignLinear, inputMs, bound, benignMs, benignBound, stockMs, strongMs, rounds };
  };
  /** A failure message carries every measurement, so load can be told apart from a regression. */
  const expectLinear = (m: ReturnType<typeof measure>) => {
    if (!(m.inputLinear && m.benignLinear)) {
      throw new Error(`want inputMs < bound and benignMs < benignBound, got ${JSON.stringify(m)}`);
    }
  };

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
