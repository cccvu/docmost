/**
 * CCC #1712, #1746, #1750, #1781 — the callout tokenizer's closer (markdown/utils/callout.marked.ts), which the
 * callout `start()` scan in block-starts.ts also asks before it cuts, so a cut and the tokenizer agree. Fork-owned.
 * The closer is the first `:::` outside an inline code span (code-spans.ts) at least two characters after the type,
 * on a line that is not code, unless that `:::` is shaped like an opener (`typeRun`): then the callout has none.
 * Where an opener may stand and which lines are code, at any container depth, is code-fences.ts's line walk. Per
 * lexed string, the `:::`s found are remembered (`colonFrom`), so text that several passes reach is not searched
 * again.
 */
import { calloutCloseAt } from './code-fences';
import { outsideCode } from './code-spans';
import { spanKey } from './pass-keys';

/** The characters the callout closer search has read since load (`colonFrom`, `openerAt`). */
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
 * Block math is not skipped, so an opener-shaped line in it leaves the callout holding it unclosed: its wrapper is
 * lost, its content kept (a known limit).
 */
function typeRun(src: string, at: number): { end: number; opener: boolean } {
  let end = at + 3;
  while (end < src.length && isTypeChar(src.charCodeAt(end))) end++;
  const typed = end > at + 3 && end < src.length && WHITESPACE.test(src[end]);
  return { end, opener: typed && WHITESPACE.test(src[at - 1]) };
}

/** Whether the `:::` `colonFrom` returned last is shaped like an opener. */
let shaped = false;

/**
 * The first `:::` at or after `from` in `src` that is not in a code span, or -1, with `shaped` set for it (`typeRun`).
 * A search that starts past what the memo has read reads on from its end when that end lies at or after `start` (past
 * the character there, which `typeRun` reads before), so the memo stays one range: the `start()` scan asks again at
 * openers the setext scan passed (CCC #1750). A colon run is read once: each `:::` in it after the first follows a
 * `:`, so none is shaped like an opener.
 */
function colonFrom(src: string, from: number, key: object | undefined, start = 0): number {
  const n = src.length;
  let memo = key === undefined ? undefined : calloutClosers.get(key);
  let at = from;
  if (memo !== undefined && n - from <= memo.from && memo.to < n - start) {
    const found = memo.found;
    let lo = 0;
    let hi = found.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (found[mid] <= n - from) hi = mid;
      else lo = mid + 1;
    }
    if (lo < found.length) {
      shaped = memo.opener[lo];
      return n - found[lo];
    }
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
    shaped = close >= from && opener;
    if (close >= from) return close;
    if (from <= last) return from; // `from` is in the colon run
  }
}

/** Whether the `:::` at `at` in `src`, one `colonFrom` found under `key`, is shaped like an opener. */
function openerAt(src: string, at: number, key: object | undefined): boolean {
  const memo = key === undefined ? undefined : calloutClosers.get(key);
  const n = src.length;
  if (memo !== undefined) {
    const found = memo.found;
    let lo = 0;
    let hi = found.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (found[mid] <= n - at) hi = mid;
      else lo = mid + 1;
    }
    if (lo < found.length && found[lo] === n - at) return memo.opener[lo];
  }
  const { end, opener } = typeRun(src, at);
  calloutCloserRead += end - at - 3;
  return opener;
}

/**
 * Where the callout opener at `open` in `src`, its type ending at `typeEnd`, closes: the index of its closing `:::`,
 * or -1 (code-fences.ts's `calloutCloseAt`, searching with `colonFrom` under `key`).
 */
export function closeAt(key: object | undefined, src: string, open: number, typeEnd: number): number {
  return calloutCloseAt(
    key,
    src,
    open,
    typeEnd,
    (text, from, start) => colonFrom(text, from, key, start),
    (text, at) => openerAt(text, at, key),
  );
}

/**
 * @internal Test-only: the closer by the code-span rule alone, with no line walk: the first `:::` outside a code span
 * that starts at least two characters after the type, or -1 when there is none or it is shaped like an opener. A spec
 * pins the memo `closeAt` searches with against a fresh one through it.
 */
export function closeAfter(src: string, typeEnd: number, key: object | undefined): number {
  const close = colonFrom(src, typeEnd + 2, key);
  return close === -1 || shaped ? -1 : close;
}

/**
 * The callout tokenizer's closer (markdown/utils/callout.marked.ts): for `src` starting with `:::type` and a
 * whitespace, `typeEnd` the index after the type, the index of its closing `:::`, or -1 (also for an opener in a code
 * span, or where the walk does not read an opener). Memoized per lexed string with the `start()` scans, so a cut and
 * the tokenizer agree.
 */
export function calloutClose(lexer: object, src: string, typeEnd: number): number {
  const key = spanKey(lexer, src);
  return outsideCode(key, src, 0) === 0 ? closeAt(key, src, 0, typeEnd) : -1;
}
