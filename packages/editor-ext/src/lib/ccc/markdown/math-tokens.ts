/**
 * CCC #1445 — where Markdown math starts and how far an inline formula reaches. Fork-owned; used by the `start()` and
 * `tokenizer()` of markdown/utils/math-{inline,block}.marked.ts.
 *
 * marked calls an extension's `start()` on the rest of the text once per text segment (inline) or per paragraph
 * (block), and its tokenizer at every token boundary, always with a suffix of the same string, and it calls the
 * tokenizer just before `start()` with that string plus one character. The inline reader is linear: `start()` never
 * runs the formula regex (it returns the next candidate, kept for the run, and the tokenizer decides), and a failed
 * formula marks the rest of its line as holding no closer, so no later opener on that line scans it again (same
 * pattern as highlight.marked.ts). The block search is an `indexOf` that gives up at the first `$$` past the
 * paragraph's end; with no `$$` ahead it scans to the end of the text, as upstream's did. Both read Markdown as the
 * plain rules they replace (editor-compat `math-tokens.differential.spec.ts`).
 */
import type { Token } from "marked";

const BACKSLASH = 92;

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

/** Per lexer: the block text its `mathBlock` tokenizer last saw, which is what `start()` then gets minus its first character. */
const blockSrc = new WeakMap<object, string>();
/** A blank line (or one of only spaces), which ends a marked paragraph. */
const PARAGRAPH_END = /\n *\n/;

export function noteMathBlockSrc(lexer: object, src: string): void {
  blockSrc.set(lexer, src);
}

/**
 * The next `$$` whose first `$` is not backslash-escaped, or -1. An escaped one opens nothing (a `$` followed by an
 * inline formula is written `\$$x$`, and an inline formula ending in `\$` as `\\\$$`), so it must not cut the paragraph.
 * marked passes `start()` the paragraph minus its first character, so a backslash there is read from `noteMathBlockSrc`.
 */
export function mathBlockStart(lexer: object, src: string): number {
  const whole = blockSrc.get(lexer);
  const first = whole !== undefined && whole.length === src.length + 1 && whole.charCodeAt(1) === src.charCodeAt(0) ? whole.charCodeAt(0) : undefined;
  let from = 0;
  for (let i = src.indexOf("$$"); i !== -1; i = src.indexOf("$$", i + 1)) {
    // Only the paragraph being read can be cut: past a blank line, stop (escaped `$$` in later paragraphs would make
    // every paragraph scan the rest of the text). A blank line holds no `$`, so the stretches between matches cover it.
    if (PARAGRAPH_END.test(src.slice(from, i))) return -1;
    from = i;
    let run = 0;
    while (run < i && src.charCodeAt(i - run - 1) === BACKSLASH) run++;
    if (run === i && first === BACKSLASH) run++;
    if (run % 2 === 0) return i;
  }
  return -1;
}
