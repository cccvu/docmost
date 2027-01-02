/**
 * CCC — where the inline code spans of a lexed string are, for the readers that must not take Markdown syntax
 * inside one: the callout and block-math openers (block-starts.ts, math-block-open.ts), the callout closer
 * (callout-close.ts) and the `==` highlight closer (highlight.marked.ts, `BacktickRuns`). Fork-owned.
 *
 * A code span is a backtick run closed by the next run of exactly the same length on the same line. Outside a span,
 * `\`` and `\\` are escapes, so an escaped backtick opens nothing; inside one a backslash is literal. Each line is read
 * from its start in the lexed string, so whether a position is in code depends only on that string and the position,
 * never on where a block pass starts: a memo kept per lexed string stays exact. marked reads some backticks otherwise
 * (a span it closes on a later line of the paragraph, a backtick in a link destination, an autolink, an HTML tag or a
 * formula); this reader does not follow it there (a known limitation).
 *
 * Linear: a string's lines are read once, in order and on demand, and a span's closer is looked up in the exact-length
 * run index `BacktickRuns` (#756), whose scan only moves forward. A lookup gallops from the span the last one found
 * (`seekRegion`), so the lookups of a scan that moves forward cost O(1) each, amortized, and any other O(log) (#1781).
 */

const NEWLINE = 10;
const BACKSLASH = 92;
const BACKTICK = 96;

/**
 * Every backtick run of one string, found by ONE forward scan shared by every lookup on it (#756). A code span's closer
 * is the next run of exactly the same length; searching for it with `indexOf` scanned to the end of the text for every
 * unmatched run, once per opener, so runs of distinct lengths cost O(L^1.5). Here the scan only moves forward
 * (`frontier`), each run is recorded once by length, and a lookup is a binary search.
 *
 * Positions are kept as distances from the END of the text, so they stay valid for every later call on a suffix of the
 * same string. Whatever the input, `next` returns an index at or after `from` and inside `src`, so the caller always
 * makes progress.
 */
export class BacktickRuns {
  /** Run starts by run length, as distances from the end, in scan order (so decreasing). */
  private readonly starts = new Map<number, number[]>();
  /** Distance from the end of the first character not scanned yet (0: all of it). */
  private frontier: number;
  /** The characters `scanRun` has scanned over the life of the index (at most `length`). */
  scanned = 0;

  constructor(readonly length: number) {
    this.frontier = length;
  }

  /** The index in `src` of the first run of exactly `n` backticks starting at or after `from`, or -1. */
  next(src: string, from: number, n: number): number {
    const want = src.length - from;
    const list = this.starts.get(n);
    if (list && list.length > 0) {
      // the first recorded start at or after `from` (distance <= want)
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid] <= want) hi = mid;
        else lo = mid + 1;
      }
      if (lo < list.length) return src.length - list[lo];
    }
    while (this.frontier > 0) {
      const before = this.frontier;
      this.scanRun(src);
      const recorded = this.starts.get(n);
      const last = recorded?.[recorded.length - 1];
      if (last !== undefined && last <= want && last <= before) return src.length - last;
    }
    return -1;
  }

  /**
   * Moves the frontier past the next backtick run (or to the end), recording that run. Returns the number of
   * characters it scanned, which over the life of the index adds up to at most the text's length.
   */
  scanRun(src: string): number {
    let j = src.length - this.frontier;
    if (j < 0) j = 0; // `src` starts after the frontier: nothing before it is ever asked for
    const begin = j;
    while (j < src.length && src[j] !== '`') j++;
    if (j === src.length) {
      this.frontier = 0;
      this.scanned += j - begin;
      return j - begin;
    }
    let end = j;
    while (src[end] === '`') end++;
    const n = end - j;
    let list = this.starts.get(n);
    if (!list) this.starts.set(n, (list = []));
    list.push(src.length - j);
    this.frontier = src.length - end;
    this.scanned += end - begin;
    return end - begin;
  }
}

let read = 0;
/**
 * @internal Test-only: the characters the code-span reader has read since load: the lines it walked, the line ends it
 * looked up and its backtick-run scans. block-starts.ts reports it as `codeSpanRead`.
 */
export const codeSpanReadChars = (): number => read;

let lookups = 0;
let probes = 0;
/** @internal Test-only: the lookups (`outsideCode`) since load, and the span starts they compared (`seekRegion`). */
export const codeSpanLookupCounts = () => ({ lookups, probes });

/** The code spans of one lexed string, read a line at a time as far as a lookup needs. */
class CodeSpanIndex {
  private readonly runs: BacktickRuns;
  /**
   * Everything before this index has been read, and no code span is open at it: a line start, a point in a line past
   * the last lookup, or the end of the text. So a lookup near a long line's start reads only that far.
   */
  private parsed = 0;
  /** The end of the line `parsed` is in, once a backtick run there needed it (-1: not yet). */
  private lineEnd = -1;
  /** The spans read so far as `[start, end)` pairs, in order. */
  private readonly spans: number[] = [];
  /** The last answer of `seekRegion` (spans are only added, so it stays a valid count). */
  private finger = 0;

  constructor(readonly text: string) {
    this.runs = new BacktickRuns(text.length);
  }

  /** The first index at or after `i` (an index in `text`) that is not inside a code span. */
  outside(i: number): number {
    while (this.parsed <= i && this.parsed < this.text.length) this.readLine(i);
    lookups++;
    const s = this.spans;
    const k = this.seekRegion(i); // the last span that starts at or before `i` is `k - 1`
    return k > 0 && i < s[2 * k - 1] ? s[2 * k - 1] : i;
  }

  /**
   * The number of spans that start at or before `i`, found by galloping from the last answer (`finger`) towards `i`,
   * then a binary search in the bracket found: O(log d) comparisons for an answer d spans away.
   */
  private seekRegion(i: number): number {
    const s = this.spans;
    const count = s.length >> 1;
    const starts = (k: number): boolean => {
      probes++;
      return s[2 * k] <= i;
    };
    // the answer is in [lo, hi]
    let lo: number;
    let hi: number;
    const f = this.finger;
    if (f > 0 && !starts(f - 1)) {
      lo = 0;
      hi = f - 1;
      for (let step = 1; hi - step >= 0; step *= 2) {
        if (starts(hi - step)) {
          lo = hi - step + 1;
          break;
        }
        hi -= step;
      }
    } else {
      lo = f;
      hi = count;
      for (let step = 1; lo + step - 1 < count; step *= 2) {
        if (!starts(lo + step - 1)) {
          hi = lo + step - 1;
          break;
        }
        lo += step;
      }
    }
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts(mid)) lo = mid + 1;
      else hi = mid;
    }
    this.finger = lo;
    return lo;
  }

  /** Reads on to the end of the line, or to the first point past `upto` where no span is open. */
  private readLine(upto: number): void {
    const t = this.text;
    const n = t.length;
    const start = this.parsed;
    const scannedBefore = this.runs.scanned;
    let lineEnd = this.lineEnd;
    let j = start;
    while (j < n && j <= upto) {
      const c = t.charCodeAt(j);
      if (c === NEWLINE) {
        j++;
        lineEnd = -1;
        break;
      }
      if (c === BACKSLASH) {
        const d = t.charCodeAt(j + 1);
        j += d === BACKTICK || d === BACKSLASH ? 2 : 1;
        continue;
      }
      if (c !== BACKTICK) {
        j++;
        continue;
      }
      let e = j + 1;
      while (t.charCodeAt(e) === BACKTICK) e++;
      const close = this.runs.next(t, e, e - j);
      if (close !== -1 && lineEnd === -1) {
        lineEnd = t.indexOf('\n', e);
        if (lineEnd === -1) lineEnd = n;
        read += lineEnd - e;
      }
      if (close !== -1 && close < lineEnd) {
        this.spans.push(j, close + e - j);
        j = close + e - j;
      } else {
        j = e;
      }
    }
    read += j - start + this.runs.scanned - scannedBefore;
    this.parsed = j;
    this.lineEnd = lineEnd;
  }
}

/** Per lexed string (a key its reader keeps for it): the whole string, and its index once a lookup needs it. */
const lexed = new WeakMap<object, { text: string; index?: CodeSpanIndex }>();

/**
 * Records `text` as the string lexed under `key`, unless a string at least as long is recorded. Every reader of a key
 * calls it with the longest text it knows (the whole string, or its pass), so the index reads each line from its start.
 */
export function noteLexedText(key: object, text: string): void {
  const known = lexed.get(key);
  if (known === undefined || known.text.length < text.length) lexed.set(key, { text });
}

/**
 * The first index at or after `i` in `src` that is not inside a code span (`src.length` at the end). `src` is a suffix
 * of the string lexed under `key`; without a key, `src` is read as a whole string, and nothing is kept.
 */
export function outsideCode(key: object | undefined, src: string, i: number): number {
  let entry = key === undefined ? undefined : lexed.get(key);
  if (entry === undefined || entry.text.length < src.length) {
    entry = { text: src };
    if (key !== undefined) lexed.set(key, entry);
  }
  const index = (entry.index ??= new CodeSpanIndex(entry.text));
  const offset = entry.text.length - src.length;
  return index.outside(offset + i) - offset;
}
