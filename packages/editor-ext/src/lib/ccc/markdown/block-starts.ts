/**
 * CCC #1551 — where block math (`$$`) or a callout (`:::type`) may cut a paragraph, read in linear time. Fork-owned;
 * used by the `start()`s of markdown/utils/{math-block,callout}.marked.ts, which read state only `blockStartBounds`
 * writes: it is registered with them in markdown/utils/marked.utils.ts.
 *
 * marked clips a paragraph at the first block `start()` index and reads the rest again from the cut, so every bound
 * here keeps a cut from rescanning the text ahead of it:
 *  - one scan finds the next candidate of either kind, shared by both `start()`s, and stops where the paragraph ends
 *    (only a candidate's search for its closer reads past it, below);
 *  - where marked uses no cut (`state.top` false: a list item's lines, until a nested list ends), the `start()`s scan
 *    nothing;
 *  - marked's setext-heading tokenizer reads only up to the line holding the next candidate, and its table tokenizer
 *    does not start in the middle of a line (after a block formula or callout).
 * A block cuts only where its tokenizer then matches, as a refused cut would merge back into the paragraph with a line
 * break: block math at the first `$$` that is not backslash-escaped, not part of a run of three or more `$`, and
 * followed by a closing `$$` (#1445, #1602); a callout at a `:::type` opener followed by whitespace and a closing `:::`
 * at least two characters after the type (#1712), so a bare `:::` cuts nothing. Per kind, the closer found is
 * remembered (`closes`), and so, outside a blockquote, is finding none, so text that several passes reach is not
 * searched again.
 */
import { Tokenizer } from 'marked';
import type { MarkedExtension, Token } from 'marked';

const BACKSLASH = 92;
const NEWLINE = 10;
const DOLLAR = 36;

/** @internal marked 17's own block tag list for an HTML block that ends a paragraph (its `paragraph` rule); a spec
 * pins it to the installed marked. */
export const HTML_TAGS =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|' +
  'fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|' +
  'menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|' +
  'tr|track|ul';
/**
 * Lines that end every marked paragraph and setext heading and are then read as something else: a blank line, a
 * thematic break, an ATX heading, a blockquote, a list item with text on its first line, an HTML block opener, or a
 * fence line holding no `$` or `:` (a cut on the fence line itself would clip it into plain text). Each is marked's
 * own paragraph interrupt or a narrower one, so stopping there never hides a cut marked would make.
 */
const PARAGRAPH_END = [
  String.raw` *\n`,
  String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n|$)`,
  String.raw` {0,3}(?:#{1,6}(?:\s|$)|>|(?:[*+-]|1[.)]) +\S)`,
  // `~{3,}(?!~)`: the run is matched whole, as `[^\n$:]*` could also take its tail and backtrack quadratically.
  String.raw` {0,3}(?:\x60{3,}(?=[^\x60\n]*\n)|~{3,}(?!~))[^\n$:]*\n`,
  String.raw`<\/?(?:${HTML_TAGS})(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)`,
].join('|');
/** A `$` run, or a callout opener with its type captured (the only group in the scans). */
const CANDIDATE = String.raw`\$\$+|:::(?=([a-zA-Z0-9]+)\s)`;
/** A candidate, or a line break before a paragraph end. */
const SCAN = new RegExp(String.raw`${CANDIDATE}|\n(?=${PARAGRAPH_END})`, 'g');
/** As `SCAN`, and also a line break before a setext underline, which ends a setext heading's text. */
const SETEXT_SCAN = new RegExp(
  String.raw`${CANDIDATE}|\n(?=${PARAGRAPH_END}| {0,3}(?:=+|-+) *(?:\n|$))`,
  'g',
);

type Kind = 'math' | 'callout';
interface Candidate {
  at: number;
  kind: Kind;
}

/**
 * @internal Test-only: how far the scan's position has moved since load, including the `$` runs it skips. It counts
 * the characters passed over, not the regex's own lookahead work, so a spec bounds that with timed rows.
 */
let scanned = 0;
export const scannedChars = (): number => scanned;
/** @internal Test-only: the math cuts the `start()`s have returned since load. */
let mathCuts = 0;
export const mathCutsReturned = (): number => mathCuts;
/** @internal Test-only: the callout cuts the `start()`s have returned since load. */
let calloutCuts = 0;
export const calloutCutsReturned = (): number => calloutCuts;

/** One kind's closer search and what it remembers. */
interface Closer {
  needle: string;
  /**
   * The last closer found, as a distance from the end of the text (0: none yet). Text is lexed as suffixes of one
   * string, so a later pass that reaches the same opener finds the same closer at the same distance. It is checked
   * against the text before it is used, so any text may share it: a stale entry costs one search, never a wrong answer.
   */
  fromEnd: number;
  /**
   * Per block-lexing input (its token array): how far from the end no closer starts, once a search found none. Passes
   * that stop short of an opener reach it again (a list item is read line by line). Unlike a closer, an absence cannot
   * be checked against the text, so it is kept only for an array that holds one string (`inputKey`).
   */
  none: WeakMap<object, number>;
  /** Test-only: the characters searched since load. */
  read: number;
}
const MATH: Closer = { needle: '$$', fromEnd: 0, none: new WeakMap(), read: 0 };
const CALLOUT: Closer = { needle: ':::', fromEnd: 0, none: new WeakMap(), read: 0 };
/** @internal Test-only: the characters the `$$` closer search has read since load. */
export const closerReadChars = (): number => MATH.read;
/** @internal Test-only: the characters the callout closer search has read since load. */
export const calloutCloserReadChars = (): number => CALLOUT.read;

/**
 * The pass's token array if marked lexes one string with it: the document's (`lexer.tokens`) or a list item's (a fresh
 * array, keyed while `state.top` is false, so not after a nested list ends). A blockquote reuses its array across its
 * chunks, so it gets none.
 */
function inputKey(lexer: object, src: string): object | undefined {
  const pass = blockPass.get(lexer);
  if (pass === undefined || pass.src !== src) return undefined;
  const { tokens, state } = lexer as { tokens?: unknown; state?: { top?: boolean } };
  return pass.tokens === tokens || state?.top === false ? pass.tokens : undefined;
}

/**
 * Whether `c`'s closer starts at or after `from`: for a `$$` at `from - 3`, the block-math tokenizer's closer; for a
 * `:::type` at `from - 5 - type.length`, the callout tokenizer's.
 */
function closes(c: Closer, src: string, from: number, input: object | undefined): boolean {
  if (input !== undefined && src.length - from <= (c.none.get(input) ?? -1)) return false;
  const known = src.length - c.fromEnd;
  if (c.fromEnd >= c.needle.length && known >= from && src.startsWith(c.needle, known)) return true;
  const found = src.indexOf(c.needle, from);
  c.read += found === -1 ? Math.max(0, src.length - from) : found + c.needle.length - from;
  if (found === -1) {
    if (input !== undefined) c.none.set(input, Math.max(c.none.get(input) ?? -1, src.length - from));
    return false;
  }
  c.fromEnd = src.length - found;
  return true;
}

/**
 * The first candidate in `src` from `from` before the paragraph ends, or undefined. `src` is the rest of the text being
 * lexed, as the block tokenizers see it. A `$` run is matched whole and opens only as an exact `$$`: after an odd run of
 * backslashes its first `$` is escaped text (a `$` before an inline formula is written `\$$x$`) and the rest must be
 * exactly `$$`; a run right after a `$` (the tail of a run that starts before `from` or before `src`) opens nothing.
 * `before` is the character just before `src`, for a run that reaches its start. A `$$` opens only if a closing `$$`
 * starts at least one character after it, and a `:::type` only if a `:::` starts at least two characters after the
 * type, as their tokenizers require (`closes`; `input` keys its memo of no closer).
 */
function nextCandidate(
  src: string,
  from: number,
  before: number | undefined,
  scan: RegExp = SCAN,
  input?: object,
): Candidate | undefined {
  scan.lastIndex = from;
  for (let m = scan.exec(src); m; m = scan.exec(src)) {
    const i = m.index;
    scanned += i + 1 - from;
    if (m[0] === '\n') return undefined;
    const type = m[1];
    if (type !== undefined) {
      if (closes(CALLOUT, src, i + 5 + type.length, input)) return { at: i, kind: 'callout' };
    } else {
      let slashes = 0;
      while (slashes < i && src.charCodeAt(i - slashes - 1) === BACKSLASH)
        slashes++;
      if (slashes === i && before === BACKSLASH) slashes++;
      const escaped = slashes % 2;
      const prev = i > 0 ? src.charCodeAt(i - 1) : before;
      const at = i + escaped;
      if (prev !== DOLLAR && m[0].length - escaped === 2 && closes(MATH, src, at + 3, input))
        return { at, kind: 'math' };
    }
    scanned += m[0].length - 1;
    from = scan.lastIndex;
  }
  scanned += src.length - from;
  return undefined;
}

/**
 * Per lexer: the block text and token array of its current pass, written by `blockStartBounds`'s own block extension.
 * marked 17 runs every block extension tokenizer on a pass (until one returns a token) before its own tokenizers and
 * the `start()`s; this one never returns a token, so a pass that reaches them has written it, whatever the order.
 */
const blockPass = new WeakMap<object, { src: string; tokens: Token[] }>();
/** Per lexer: the last `start()` scan, which marked asks once per block extension on the same text. */
const lastScan = new WeakMap<
  object,
  { src: string; before: number | undefined; found: Candidate | undefined }
>();

/**
 * `start()` for one kind: the index of the next candidate if it is of that kind, else -1. marked passes the paragraph
 * minus its first character, read here from `blockPass`. With no pass recorded, `blockStartBounds` is not registered on
 * this parser and the cut would be wrong (an escaped `$$` would open a formula), so it throws (#1606). marked uses the
 * cut only while `state.top` is true (a list item's lines are read whole), so otherwise there is nothing to scan for.
 */
function blockStart(lexer: object, src: string, kind: Kind): number {
  const pass = blockPass.get(lexer);
  if (pass === undefined) throw new Error('block-starts: blockStartBounds is not registered on this marked instance');
  if ((lexer as { state?: { top?: boolean } }).state?.top === false) return -1;
  const whole = pass.src;
  const before =
    whole.length === src.length + 1 &&
    whole.charCodeAt(1) === src.charCodeAt(0)
      ? whole.charCodeAt(0)
      : undefined;
  let scan = lastScan.get(lexer);
  if (scan === undefined || scan.src !== src || scan.before !== before) {
    scan = { src, before, found: nextCandidate(src, 0, before, SCAN, inputKey(lexer, whole)) };
    lastScan.set(lexer, scan);
  }
  const found = scan.found;
  if (found === undefined || found.kind !== kind) return -1;
  if (kind === 'math') mathCuts++;
  else calloutCuts++;
  return found.at;
}

export const mathBlockStart = (lexer: object, src: string): number =>
  blockStart(lexer, src, 'math');
export const calloutStart = (lexer: object, src: string): number =>
  blockStart(lexer, src, 'callout');

/**
 * marked's setext-heading and table tokenizers, bounded (returning `false` falls back to marked's own). A setext
 * heading is read only up to the start of the line holding the next candidate: a candidate on its first line makes it
 * a paragraph, cut like one; an underline or a paragraph end first leaves it to marked. No table starts mid-line.
 * Its `blockPass` extension records each pass for these and the `start()`s, and matches nothing.
 */
export const blockStartBounds: MarkedExtension = {
  extensions: [
    {
      name: 'blockPass',
      level: 'block',
      tokenizer(src, tokens) {
        blockPass.set(this.lexer, { src, tokens });
        return undefined;
      },
    },
  ],
  tokenizer: {
    lheading(src) {
      const found = nextCandidate(src, 1, undefined, SETEXT_SCAN, inputKey(this.lexer, src));
      if (found === undefined) return false;
      const lineStart = src.lastIndexOf('\n', found.at) + 1;
      return lineStart === 0
        ? undefined
        : Tokenizer.prototype.lheading.call(this, src.slice(0, lineStart));
    },
    table(src) {
      // Every pass consumes its token's `raw`, and a lone line break is appended to the previous `raw`, so the text
      // starts mid-line when the previous token does not end with one and is a block formula or callout. A cut is
      // made only where its block's tokenizer then matches, so an opener here is a fail-safe for a refused one. A
      // blockquote's next lazy chunk starts a line.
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
