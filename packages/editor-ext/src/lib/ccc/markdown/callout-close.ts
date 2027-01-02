/**
 * CCC #1712, #1746, #1750 — the callout tokenizer's closer (markdown/utils/callout.marked.ts), which the callout
 * `start()` scan in block-starts.ts also asks before it cuts, so a cut and the tokenizer agree. Fork-owned. A `:::`
 * inside an inline code span (code-spans.ts) is text. Per lexed string, the closers found are remembered
 * (`closerFrom`), so text that several passes reach is not searched again.
 */
import { outsideCode } from './code-spans';
import { spanKey } from './pass-keys';

/** The characters the callout closer search has read since load (`closerFrom`). */
let calloutCloserRead = 0;
/** @internal Test-only: block-starts.ts reports it as `calloutCloserRead`. */
export const calloutCloserReadChars = (): number => calloutCloserRead;

/**
 * Per lexed string (`spanKey`): what the callout closer search has read, as distances from the end. Every `:::`
 * outside a code span that starts in `[n - from, n - to)` is in `found`, nearest the end last, with whether it is
 * shaped like an opener (`opener`, `typeRun`); `to` 0: it read to the end. Passes that reach the same opener (the
 * setext and `start()` scans, then the tokenizer) ask again without a search.
 */
interface CalloutClosers {
  from: number;
  to: number;
  found: number[];
  opener: boolean[];
}
const calloutClosers = new WeakMap<object, CalloutClosers>();

const COLON = 58;
const WHITESPACE = /\s/;
/** `[A-Za-z0-9]`, the opener rule's type character. */
const isTypeChar = (c: number): boolean => (c >= 48 && c <= 57) || ((c | 32) >= 97 && (c | 32) <= 122);

/**
 * For the `:::` at `at`, the end of the type run after it, and whether it is shaped like an opener: whitespace before
 * it, then a type and a whitespace (`:::type `). Such a `:::` closes no callout: the writer follows a callout's closer
 * with a line break or the end and escapes a `:::` in text (literal-escape.ts), so it is the next callout's opener.
 * Fenced code and block math are not skipped, so an opener-shaped line in them leaves the callout holding them
 * unclosed: its wrapper is lost, its content kept (a known limit).
 */
function typeRun(src: string, at: number): { end: number; opener: boolean } {
  let end = at + 3;
  while (end < src.length && isTypeChar(src.charCodeAt(end))) end++;
  const typed = end > at + 3 && end < src.length && WHITESPACE.test(src[end]);
  return { end, opener: typed && WHITESPACE.test(src[at - 1]) };
}

/**
 * The first `:::` at or after `from` in `src` that is not in a code span; -1 when there is none or it is shaped like an
 * opener (`typeRun`). A search that starts past what the memo has read reads on from its end when that end lies in
 * `src` (past its first character, which `typeRun` reads before), so the memo stays one range: the `start()` scan asks
 * again at openers the setext scan passed (CCC #1750). A colon run is read once: each `:::` in it after the first
 * follows a `:`, so none is shaped like an opener.
 */
function closerFrom(src: string, from: number, key: object | undefined): number {
  const n = src.length;
  let memo = key === undefined ? undefined : calloutClosers.get(key);
  let at = from;
  if (memo !== undefined && n - from <= memo.from && memo.to < n) {
    const found = memo.found;
    let lo = 0;
    let hi = found.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (found[mid] <= n - from) hi = mid;
      else lo = mid + 1;
    }
    if (lo < found.length) return memo.opener[lo] ? -1 : n - found[lo];
    if (memo.to === 0) return -1;
    at = n - memo.to;
  } else {
    memo = { from: n - from, to: n - from, found: [], opener: [] };
    if (key !== undefined) calloutClosers.set(key, memo);
  }
  for (;;) {
    const next = src.indexOf(':::', at);
    if (next === -1) {
      calloutCloserRead += Math.max(0, n - at);
      memo.to = 0;
      return -1;
    }
    calloutCloserRead += next + 3 - at;
    at = outsideCode(key, src, next);
    if (at !== next) {
      // every `:::` that starts before `at` is in the same code span
      memo.to = n - at;
      continue;
    }
    const { end, opener } = typeRun(src, at);
    const close = at;
    memo.found.push(n - close);
    memo.opener.push(opener);
    at = end;
    if (end === close + 3) while (at < n && src.charCodeAt(at) === COLON) at++;
    const last = end === close + 3 ? at - 3 : close; // the last `:::` of the colon run from `close`
    for (let p = close + 1; p <= last; p++) {
      memo.found.push(n - p);
      memo.opener.push(false);
    }
    calloutCloserRead += at - close - 3;
    memo.to = n - at;
    if (close >= from) return opener ? -1 : close;
    if (from <= last) return from; // `from` is in the colon run
  }
}

/**
 * Where the callout whose type ends at `typeEnd` in `src` closes: the index of its closing `:::`, or -1. The closer is
 * the first `:::` outside a code span that starts at least two characters after the type (one whitespace, one
 * character of body), unless that `:::` is shaped like an opener (`typeRun`): then the callout has none.
 */
export function closeAfter(src: string, typeEnd: number, key: object | undefined): number {
  return closerFrom(src, typeEnd + 2, key);
}

/**
 * The callout tokenizer's closer (markdown/utils/callout.marked.ts): for `src` starting with `:::type` and a
 * whitespace, `typeEnd` the index after the type, the index of its closing `:::`, or -1 (also for an opener in a code
 * span). Memoized per lexed string with the `start()` scans, so a cut and the tokenizer agree.
 */
export function calloutClose(lexer: object, src: string, typeEnd: number): number {
  const key = spanKey(lexer, src);
  return outsideCode(key, src, 0) === 0 ? closeAfter(src, typeEnd, key) : -1;
}
