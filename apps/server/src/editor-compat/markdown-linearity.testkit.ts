/**
 * CCC #1551 — the counting harness of the Markdown linearity specs. Test-only (`.testkit.ts`).
 *
 * A quadratic reader holds the one shared conversion worker past its 7 s deadline on a few hundred KB of Markdown.
 * `measure` converts an input once under meters that count a reader's work, and `expectLinear` holds every count to a
 * constant per input character: a reader that rescans counts in proportion to the input's length at these sizes, and
 * load moves no count. A meter that saw no work fails, so a reader that stops reporting cannot pass. Imports only the
 * built `@docmost/editor-ext`.
 */
import { createRequire } from 'node:module';
import { blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import {
  highlightReadChars,
  startScannedChars,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { inlineMathReadChars } from '@docmost/editor-ext/dist/lib/ccc/markdown/math-tokens';

/** One count of a reader's work, held to `perChar` per input character. */
export interface Meter {
  name: string;
  perChar: number;
  /** Starts counting; the function returned stops and gives the count. */
  start(): () => number;
}

/** A meter over a counter the reader keeps since load. */
export const counterMeter = (name: string, perChar: number, read: () => number): Meter => ({
  name,
  perChar,
  start() {
    const before = read();
    return () => read() - before;
  },
});

/** Charges one call: runs it once through `call` (which returns its result) and returns its cost, 0 to ignore it. */
export type Charge = (self: unknown, args: unknown[], call: () => unknown) => number;

/** Wraps `method` of `target`, adding each call's charge to `tally`, until the returned function restores it. */
export const wrap = <T extends object>(
  target: T,
  method: keyof T & string,
  tally: { count: number },
  charge: Charge,
): (() => void) => {
  const slot = target as Record<string, unknown>;
  const own = Object.prototype.hasOwnProperty.call(target, method);
  const real = slot[method] as (...args: unknown[]) => unknown;
  slot[method] = function (this: unknown, ...args: unknown[]) {
    let result: unknown;
    const cost = charge(this, args, () => (result = real.apply(this, args))); // before the add: the call may add too
    tally.count += cost;
    return result;
  };
  return () => {
    if (own) slot[method] = real;
    else delete slot[method];
  };
};

/** A meter over the wraps `install` makes, each adding to `tally`; restored in reverse on stop. */
export const wrapsMeter = (
  name: string,
  perChar: number,
  install: (tally: { count: number }) => Array<() => void>,
): Meter => ({
  name,
  perChar,
  start() {
    const tally = { count: 0 };
    const restores = install(tally);
    return () => {
      for (let i = restores.length - 1; i >= 0; i--) restores[i]();
      return tally.count;
    };
  },
});

/** A meter that charges each call of `method` of `target` while it counts. */
export const spyMeter = <T extends object>(
  name: string,
  perChar: number,
  target: T,
  method: keyof T & string,
  charge: Charge,
): Meter => wrapsMeter(name, perChar, (tally) => [wrap(target, method, tally, charge)]);

/**
 * What a run of `re` from `from` read, given where its match ended (-1: none): up to that end, or to the end of `s`.
 * A sticky regex tries only at `from`, so a failed try reads `reach` there.
 */
export const searchSpan = (re: RegExp, s: string, from: number, end: number, reach = 1): number =>
  (end !== -1 ? end : re.sticky ? Math.min(s.length, from + reach) : s.length) - from;

const blocks = (key: keyof ReturnType<typeof blockStartCounts>) => (): number => blockStartCounts()[key];

/** The block `start()` and setext-heading scans (block-starts.ts): each character at most twice. */
export const BLOCK_SCANS = counterMeter('block scans', 2, () => {
  const counts = blockStartCounts();
  return counts.scanned + counts.setextScanned;
});
/** The `$$` closer search: each character at most once. */
export const MATH_CLOSER = counterMeter('`$$` closer search', 1, blocks('mathCloserRead'));
/** The callout closer search (callout-close.ts): each character at most once. */
export const CALLOUT_CLOSER = counterMeter('callout closer search', 1, blocks('calloutCloserRead'));
/** The code-span reader (code-spans.ts). */
export const CODE_SPANS = counterMeter('code-span reader', 2, blocks('codeSpanRead'));
/** The `==` tokenizer's closer searches and the character before each opener (highlight.marked.ts). */
export const HIGHLIGHT_READ = counterMeter('highlight tokenizer', 2, highlightReadChars);
/** The `==` `start()` scans. */
export const HIGHLIGHT_START = counterMeter('highlight start()', 2, startScannedChars);
/** The inline math tokenizer (math-tokens.ts). */
export const INLINE_MATH = counterMeter('inline math tokenizer', 2, inlineMathReadChars);
/**
 * The inline math `start()` search, the reader's only `indexOf('$')` (math-tokens.ts): each search reads from where
 * it starts to the `$` it finds, or to the end.
 */
export const MATH_START = spyMeter('inline math start()', 2, String.prototype, 'indexOf', (self, args, call) => {
  const [needle, from] = args;
  const found = call() as number;
  if (needle !== '$') return 0;
  const s = String(self);
  const at = Math.min(s.length, Math.max(0, Number(from) || 0));
  return (found === -1 ? s.length : found + 1) - at;
});

const { Lexer, marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');
const TABLE_RULES = new Lexer({ gfm: true }).tokenizer.rules;
const DELIMITER_CHAR = /[ \t|:-]/;
/** Where a failed try of marked's table header rule stops: its first line, then the delimiter row's characters. */
const headerReach = (s: string): number => {
  const line = s.indexOf('\n');
  if (line === -1) return s.length;
  let end = line + 1;
  while (end < s.length && DELIMITER_CHAR.test(s[end])) end++;
  return Math.min(s.length, end + 1);
};
/**
 * What marked's table tokenizer reads where the bound's `table` override leaves a text to it (the calls inside the
 * editor-ext parser's `table`): its search for a line break, to the first one, its header rule and its table rule. A
 * try per line start reads each line at most three times (line-break search and header rule as its first line, the
 * delimiter row of the try before); one after every cut of a long line would read the rest of that line.
 */
export const TABLE_READS = wrapsMeter('marked table tokenizer', 3, (tally) => {
  let inTable = 0;
  const rule: Charge = (_self, [s], call) => {
    const m = call() as RegExpExecArray | null;
    return inTable === 0 ? 0 : m !== null ? m[0].length : headerReach(String(s));
  };
  return [
    wrap(marked.defaults.tokenizer, 'table', tally, (_self, _args, call) => {
      inTable++;
      try {
        call();
      } finally {
        inTable--;
      }
      return 0;
    }),
    wrap(String.prototype, 'includes', tally, (self, [needle, from], call) => {
      call();
      if (inTable === 0 || needle !== '\n') return 0;
      const s = String(self);
      const at = Math.min(s.length, Math.max(0, Number(from) || 0));
      const found = s.indexOf('\n', at);
      return (found === -1 ? s.length : found + 1) - at;
    }),
    wrap(TABLE_RULES.other.tableHeader, 'exec', tally, rule),
    wrap(TABLE_RULES.block.table, 'exec', tally, rule),
  ];
});

/** The meters every top-level Markdown read moves: its block scans and the table tokenizer. */
export const READ_METERS: readonly Meter[] = [BLOCK_SCANS, TABLE_READS];

/** Each meter's count over one conversion of `input`, against its bound. */
export const measure = (convert: (s: string) => unknown, input: string, meters: readonly Meter[] = READ_METERS) => {
  const stops = meters.map((meter) => meter.start());
  const counts: number[] = [];
  try {
    convert(input);
  } finally {
    // in reverse, so meters that wrap the same method restore it in order
    for (let i = stops.length - 1; i >= 0; i--) counts[i] = stops[i]();
  }
  const readings = meters.map(({ name, perChar }, i) => ({
    name,
    count: counts[i],
    bound: perChar * input.length,
    perChar: counts[i] / input.length,
  }));
  return { length: input.length, linear: readings.every((r) => r.count > 0 && r.count <= r.bound), readings };
};

/** A failure message carries every reading. */
export const expectLinear = (m: ReturnType<typeof measure>) => {
  if (!m.linear) {
    throw new Error(`want every meter to count more than 0 and at most its bound, got ${JSON.stringify(m)}`);
  }
};

/** The reading of the meter named `name`. */
export const reading = (m: ReturnType<typeof measure>, name: string) => {
  const found = m.readings.find((r) => r.name === name);
  if (found === undefined) throw new Error(`no meter named ${name}`);
  return found;
};
