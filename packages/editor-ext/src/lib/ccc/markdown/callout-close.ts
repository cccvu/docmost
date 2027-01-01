/**
 * CCC #1712, #1746 — the callout tokenizer's closer (markdown/utils/callout.marked.ts), which the callout `start()`
 * scan in block-starts.ts also asks before it cuts, so a cut and the tokenizer agree. Fork-owned. A `:::` inside an
 * inline code span (code-spans.ts) is text. Per lexed string, the closers found are remembered (`closerFrom`), so text
 * that several passes reach is not searched again.
 */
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

/** A callout's whitespace after its type, which upstream's closer rule's `\s+` takes whole before backtracking. */
const SPACE_RUN = /\s*/y;

/**
 * Where the callout whose type ends at `typeEnd` in `src` closes: the index of its closing `:::`, or -1. As
 * upstream's closer rule `^:::([a-zA-Z0-9]+)\s+([\s\S]+?):::` with a `:::` in a code span read as text: its `\s+` takes
 * the whole whitespace run first, so the closer is the first `:::` at least one character past the run, or else one
 * right at its end when the run is two or more long (the rule needs one whitespace and one character of body).
 */
export function closeAfter(src: string, typeEnd: number, key: object | undefined): number {
  SPACE_RUN.lastIndex = typeEnd;
  const space = SPACE_RUN.exec(src)![0].length;
  const body = typeEnd + space;
  const close = closerFrom(src, body + 1, key);
  if (close !== -1) return close;
  // Only whitespace since the opener, which is outside code, so this `:::` is too.
  return space >= 2 && src.startsWith(':::', body) ? body : -1;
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
