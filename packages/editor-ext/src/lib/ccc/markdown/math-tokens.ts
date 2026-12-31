/**
 * CCC #1445 — where inline Markdown math starts and how far a formula reaches. Fork-owned; used by the `start()` and
 * `tokenizer()` of markdown/utils/math-inline.marked.ts (block math starts in block-starts.ts).
 *
 * marked calls an extension's `start()` on the rest of the text once per text segment, and its tokenizer at every
 * token boundary, always with a suffix of the same string, and it calls the tokenizer just before `start()` with that
 * string plus one character. The reader is linear: `start()` never reads a formula (it returns the next candidate, kept
 * for the run, and the tokenizer decides), and a formula's text holds no unescaped `$`, so an opener reads at most up to
 * the next `$` or the line's end. `start()` reads as a plain scan (editor-compat `math-tokens.differential.spec.ts`).
 *
 * A `$` run is a delimiter only whole: a run of one opens `$…$` (no whitespace just inside either `$`), a run of two
 * opens `$$…$$` (whitespace allowed there, as in a block formula, which the Markdown writer puts in a table cell as
 * `$$ … $$`), and the closer is a run of the same length followed by neither a digit nor a `$`. A formula's text is not
 * only whitespace. A run of three or more, the rest of a run (a `$` right after an unescaped `$`) and a lone `$$` stay
 * text, so a price or a `$$$` in prose is not a formula (editor-compat `markdown-inline-math-runs.spec.ts`).
 */
import type { Token } from "marked";

/** Per lexer: the inline text and token array its `mathInline` tokenizer last saw (`start()` then gets that text minus its first character). */
const lastInline = new WeakMap<object, { src: string; tokens: Token[] }>();
/** Per inline run: the next `$` after a space found by a scan, as a distance from the end (0: none to the end). */
const nextOpener = new WeakMap<Token[], { length: number; at: number }>();

/**
 * The next `$` that may open an inline formula: at the start of `src` or after a space (as upstream). A scan's answer
 * is kept for the run, so text segments that end before it (marked calls this once per segment) do not rescan.
 */
export function inlineMathStart(lexer: object, src: string): number | undefined {
  if (src.charCodeAt(0) === 36) return 0;
  const last = lastInline.get(lexer);
  const tokens = last && last.src.length === src.length + 1 && last.src.charCodeAt(1) === src.charCodeAt(0) ? last.tokens : undefined;
  let memo = tokens && nextOpener.get(tokens);
  if (memo && src.length > memo.length) memo = undefined; // a longer text is a new run
  if (memo && memo.at <= src.length) return memo.at === 0 ? undefined : src.length - memo.at;
  let at = 0;
  for (let i = src.indexOf("$", 1); i !== -1; i = src.indexOf("$", i + 1)) {
    if (src.charCodeAt(i - 1) === 32) {
      at = src.length - i;
      break;
    }
  }
  if (tokens) nextOpener.set(tokens, { length: memo?.length ?? src.length, at });
  return at === 0 ? undefined : src.length - at;
}

/** A formula's text: a backslash and the character after it are one unit (an escaped `\$` never closes it), no `$`, one line. */
const FORMULA_TEXT = /(?:\\.|[^\\$\n\r\u2028\u2029])*/y;
const SPACE = /\s/;
const NOT_SPACE = /\S/;
const DIGIT_OR_DOLLAR = /[\d$]/;

let read = 0;
/** @internal Test-only: the characters the tokenizer has read since load (run, formula text and closer). */
export const inlineMathReadChars = (): number => read;

/**
 * Per inline run: its whole text (the tokenizer's first `src`; later ones are suffixes of it). The character before a
 * token boundary is read from it, not from the previous token's `raw`: marked grows a text token's `raw` by
 * concatenation, and reading its end flattens it each time, which is quadratic on a long run of text tokens.
 */
const runText = new WeakMap<Token[], string>();

let boundaryChecks = 0;
let rawFallbacks = 0;
/** @internal Test-only: the `$` openers checked for a `$` before them, and the checks that read a token's `raw`. */
export const inlineMathBoundaryChecks = (): number => boundaryChecks;
export const inlineMathRawFallbacks = (): number => rawFallbacks;

/** Whether `src` starts right after a `$` that is not an `escape` token: the rest of a `$` run. */
function afterDollar(src: string, tokens: Token[]): boolean {
  const before = tokens[tokens.length - 1];
  if (before === undefined || before.type === "escape") return false;
  boundaryChecks++;
  const whole = runText.get(tokens);
  const at = whole === undefined ? -1 : whole.length - src.length - 1;
  read++;
  if (at >= 0) return whole!.charCodeAt(at) === 36;
  // Only a run lexed into an array that already holds tokens starts after one: once per run, charged in full.
  rawFallbacks++;
  read += before.raw.length;
  return before.raw.endsWith("$");
}

/** The inline formula at the start of `src` as `[raw, text]`, or null. `tokens` is the run's token array so far. */
export function matchInlineMath(lexer: object, src: string, tokens: Token[]): [string, string] | null {
  lastInline.set(lexer, { src, tokens });
  if (!runText.has(tokens)) runText.set(tokens, src);
  if (src.charCodeAt(0) !== 36) return null;
  read++;
  if (afterDollar(src, tokens)) return null;
  const run = src.charCodeAt(1) !== 36 ? 1 : src.charCodeAt(2) !== 36 ? 2 : 3;
  read += run - 1;
  if (run === 3) return null;
  FORMULA_TEXT.lastIndex = run;
  const end = run + FORMULA_TEXT.exec(src)![0].length;
  const closed = src.startsWith(run === 1 ? "$" : "$$", end);
  read += end - run + (closed ? run + 1 : 1);
  if (!closed || !NOT_SPACE.test(src.slice(run, end))) return null;
  if (run === 1 && (SPACE.test(src[1]) || SPACE.test(src[end - 1]))) return null;
  const after = src[end + run];
  if (after !== undefined && DIGIT_OR_DOLLAR.test(after)) return null;
  return [src.slice(0, end + run), src.slice(run, end)];
}
