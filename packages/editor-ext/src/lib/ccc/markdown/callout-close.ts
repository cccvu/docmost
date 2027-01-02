/**
 * CCC #1712, #1746, #1781 — the callout tokenizer's closer (markdown/utils/callout.marked.ts), which the callout
 * `start()` scan in block-starts.ts also asks before it cuts, so a cut and the tokenizer agree. Fork-owned. A `:::`
 * inside an inline code span (code-spans.ts) is text, and where an opener may stand and which `:::` closes it, past
 * fenced and indented code at any container depth, is code-fences.ts's line walk. Per lexed string, the closers found
 * are remembered (`closerFrom`), so text that several passes reach is not searched again.
 */
import { calloutCloseAt } from './code-fences';
import { outsideCode } from './code-spans';
import { spanKey } from './pass-keys';

/** The characters the callout closer search has read since load (`closerFrom`). */
let calloutCloserRead = 0;
/** @internal Test-only: block-starts.ts reports it as `calloutCloserRead`. */
export const calloutCloserReadChars = (): number => calloutCloserRead;

/**
 * Per lexed string (`spanKey`): what the callout closer search has read, as distances from the end. Every `:::` outside
 * a code span that starts in `[n - from, n - to)` is in `found`, nearest the end last; `to` 0: it read to the end.
 * Passes that reach the same opener (the setext and `start()` scans, then the tokenizer) ask again without a search.
 */
interface CalloutClosers {
  from: number;
  to: number;
  found: number[];
}
const calloutClosers = new WeakMap<object, CalloutClosers>();

/** The first `:::` at or after `from` in `src` that is not in a code span, or -1. */
function closerFrom(src: string, from: number, key: object | undefined): number {
  const n = src.length;
  let memo = key === undefined ? undefined : calloutClosers.get(key);
  if (memo !== undefined && memo.to <= n - from && n - from <= memo.from) {
    const found = memo.found;
    let lo = 0;
    let hi = found.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (found[mid] <= n - from) hi = mid;
      else lo = mid + 1;
    }
    if (lo < found.length) return n - found[lo];
    if (memo.to === 0) return -1;
    from = n - memo.to;
  } else {
    memo = { from: n - from, to: n - from, found: [] };
    if (key !== undefined) calloutClosers.set(key, memo);
  }
  for (;;) {
    const at = src.indexOf(':::', from);
    if (at === -1) {
      calloutCloserRead += Math.max(0, n - from);
      memo.to = 0;
      return -1;
    }
    calloutCloserRead += at + 3 - from;
    const past = outsideCode(key, src, at);
    if (past === at) {
      memo.found.push(n - at);
      memo.to = n - at - 1;
      return at;
    }
    // every `:::` that starts before `past` is in the same code span
    memo.to = n - past;
    from = past;
  }
}

/**
 * Where the callout opener at `open` in `src`, its type ending at `typeEnd`, closes: the index of its closing `:::`,
 * or -1 (code-fences.ts's `calloutCloseAt`, searching with `closerFrom` under `key`).
 */
export function closeAt(key: object | undefined, src: string, open: number, typeEnd: number): number {
  return calloutCloseAt(key, src, open, typeEnd, (text, from) => closerFrom(text, from, key));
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
