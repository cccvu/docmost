/**
 * CCC #1551 — where block math (`$$`) or a callout (`:::type`) may cut a paragraph, read in linear time. Fork-owned;
 * used by the `start()` and `tokenizer()` of markdown/utils/{math-block,callout}.marked.ts, and `blockStartBounds` is
 * registered in markdown/utils/marked.utils.ts.
 *
 * marked clips a paragraph at the first block `start()` index and reads the rest again from the cut, so every bound
 * here keeps a cut from rescanning the text ahead of it:
 *  - one scan finds the next candidate of either kind, shared by both `start()`s, and stops where the paragraph ends;
 *  - a callout candidate is only an opener its tokenizer can read (`:::type` then whitespace): a bare `:::` cuts nothing;
 *  - marked's setext-heading tokenizer reads only up to the line holding the next candidate, and its table tokenizer
 *    does not start in the middle of a line (after a block formula or callout, or after a cut).
 * Block math starts where it did (#1445): at the first `$$` whose first `$` is not backslash-escaped.
 */
import { Tokenizer } from 'marked';
import type { MarkedExtension, Token } from 'marked';

const BACKSLASH = 92;
const NEWLINE = 10;

/**
 * A candidate, or a line break before a line that ends every marked paragraph and setext heading and is then read as
 * something else: a blank line, an ATX heading, a blockquote, a list item with text on its first line, or a fence line
 * holding no `$` or `:` (a cut on the fence line itself would clip it into plain text).
 */
const SCAN =
  /\$\$|:::(?=[a-zA-Z0-9]+\s)|\n(?= *\n| {0,3}(?:#{1,6}(?:\s|$)|>|(?:[*+-]|1[.)]) +\S|(?:`{3,}(?=[^`\n]*\n)|~{3,})[^\n$:]*\n))/g;

type Kind = 'math' | 'callout';
interface Candidate {
  at: number;
  kind: Kind;
}

/** Characters the scan has passed over since load (tests assert it grows linearly with the input). */
let scanned = 0;
export const scannedChars = (): number => scanned;

/**
 * The first candidate in `src` from `from` before the paragraph ends, or undefined. A `$$` whose first `$` follows an
 * odd run of backslashes is escaped (a `$` before an inline formula is written `\$$x$`) and opens nothing; `before` is
 * the character just before `src`, for a run that reaches its start.
 */
function nextCandidate(
  src: string,
  from: number,
  before: number | undefined,
): Candidate | undefined {
  SCAN.lastIndex = from;
  for (let m = SCAN.exec(src); m; m = SCAN.exec(src)) {
    const i = m.index;
    scanned += i + 1 - from;
    if (m[0] === '\n') return undefined;
    if (m[0] === ':::') return { at: i, kind: 'callout' };
    let run = 0;
    while (run < i && src.charCodeAt(i - run - 1) === BACKSLASH) run++;
    if (run === i && before === BACKSLASH) run++;
    if (run % 2 === 0) return { at: i, kind: 'math' };
    SCAN.lastIndex = from = i + 1;
  }
  scanned += src.length - from;
  return undefined;
}

/**
 * Per lexer: the block text and token array its `mathBlock` tokenizer last saw. marked runs every block extension
 * tokenizer on a pass before its own tokenizers and the `start()`s, so on a pass that reaches them this is that pass.
 */
const blockPass = new WeakMap<object, { src: string; tokens: Token[] }>();
/** Per lexer: the last `start()` scan, which marked asks once per block extension on the same text. */
const lastScan = new WeakMap<
  object,
  { src: string; before: number | undefined; found: Candidate | undefined }
>();

export function noteBlockSrc(
  lexer: object,
  src: string,
  tokens: Token[],
): void {
  blockPass.set(lexer, { src, tokens });
}

/**
 * `start()` for one kind: the index of the next candidate if it is of that kind, else -1. marked passes the paragraph
 * minus its first character, read here from `noteBlockSrc`.
 */
function blockStart(lexer: object, src: string, kind: Kind): number {
  const whole = blockPass.get(lexer)?.src;
  const before =
    whole !== undefined &&
    whole.length === src.length + 1 &&
    whole.charCodeAt(1) === src.charCodeAt(0)
      ? whole.charCodeAt(0)
      : undefined;
  let scan = lastScan.get(lexer);
  if (scan === undefined || scan.src !== src || scan.before !== before) {
    scan = { src, before, found: nextCandidate(src, 0, before) };
    lastScan.set(lexer, scan);
  }
  const found = scan.found;
  return found !== undefined && found.kind === kind ? found.at : -1;
}

export const mathBlockStart = (lexer: object, src: string): number =>
  blockStart(lexer, src, 'math');
export const calloutStart = (lexer: object, src: string): number =>
  blockStart(lexer, src, 'callout');

/**
 * marked's setext-heading and table tokenizers, bounded (returning `false` falls back to marked's own). A setext
 * heading is read only up to the start of the line holding the next candidate: a candidate on its first line makes it
 * a paragraph, cut like one. No table starts mid-line.
 */
export const blockStartBounds: MarkedExtension = {
  tokenizer: {
    lheading(src) {
      const found = nextCandidate(src, 1, undefined);
      if (found === undefined) return false;
      const lineStart = src.lastIndexOf('\n', found.at) + 1;
      return lineStart === 0
        ? undefined
        : Tokenizer.prototype.lheading.call(this, src.slice(0, lineStart));
    },
    table(src) {
      // Every pass consumes its token's `raw`, and a lone line break is appended to the previous `raw`, so the text
      // starts mid-line when the previous token does not end with one and is a block formula or callout, or is the
      // paragraph a cut ended (the text then starts at the opener). A blockquote's next lazy chunk starts a line.
      const pass = blockPass.get(this.lexer);
      if (pass === undefined || pass.src !== src || pass.tokens.length === 0)
        return false;
      const last = pass.tokens[pass.tokens.length - 1];
      if (last.raw.charCodeAt(last.raw.length - 1) === NEWLINE) return false;
      const afterBlock = last.type === 'mathBlock' || last.type === 'callout';
      return afterBlock || src.startsWith('$$') || src.startsWith(':::')
        ? undefined
        : false;
    },
  },
};
