/**
 * CCC #1445 — where inline Markdown math starts and how far a formula reaches. Fork-owned; used by the `start()` and
 * `tokenizer()` of markdown/utils/math-inline.marked.ts (block math starts in block-starts.ts).
 *
 * marked calls an extension's `start()` on the rest of the text once per text segment, and its tokenizer at every
 * token boundary, always with a suffix of the same string, and it calls the tokenizer just before `start()` with that
 * string plus one character. The reader is linear: `start()` never runs the formula regex (it returns the next
 * candidate, kept for the run, and the tokenizer decides), and a failed formula marks the rest of its line as holding
 * no closer, so no later opener on that line scans it again (same pattern as highlight.marked.ts). It reads Markdown as
 * the plain rule it replaces (editor-compat `math-tokens.differential.spec.ts`).
 */
import type { Token } from "marked";

/** An inline formula: a backslash and the character after it are one unit, so an escaped `\$` never closes it. */
export const inlineMathRegex = /^\$(?!\s)((?:\\.|[^\\\n\r\u2028\u2029])+?)(?<!\s)\$(?!\d)/;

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

/**
 * Per inline run (marked's token array for it): the part of a line known to hold no closing `$`, as distances from the
 * end of the text (valid for every later suffix). Whether a `$` closes depends only on its own position (a unit
 * boundary, not after a space, not before a digit), so if no closer follows one opener up to the line's end, none
 * follows a later opener on that line either.
 */
const noCloser = new WeakMap<Token[], { length: number; from: number; to: number }>();
const LINE_END = /[\n\r\u2028\u2029]/;

/** `inlineMathRegex` on `src`, skipping a scan that an earlier failed opener on the same line already covers. */
export function matchInlineMath(lexer: object, src: string, tokens: Token[]): RegExpExecArray | null {
  lastInline.set(lexer, { src, tokens });
  if (src.charCodeAt(0) !== 36) return null;
  let zone = noCloser.get(tokens);
  if (zone && src.length > zone.length) zone = undefined; // a longer text is a new run
  if (zone && src.length < zone.from && src.length > zone.to) return null;
  const match = inlineMathRegex.exec(src);
  if (!match && src.length > 1 && !/\s/.test(src[1])) {
    const end = src.search(LINE_END);
    noCloser.set(tokens, { length: zone?.length ?? src.length, from: src.length, to: end === -1 ? 0 : src.length - end });
  }
  return match;
}
