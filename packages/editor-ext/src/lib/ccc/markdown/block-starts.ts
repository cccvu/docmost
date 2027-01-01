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
 *  - marked's setext-heading tokenizer reads only up to the next candidate, underline or end of the heading's text,
 *    remembered per lexed string as the scan below is, and its table tokenizer does not start in the middle of a line
 *    (after a block formula or callout).
 * A block cuts only where its tokenizer then matches, as a refused cut would merge back into the paragraph with a line
 * break: block math at the first `$$` that is not backslash-escaped, not part of a run of three or more `$`, and
 * followed by a closing `$$` (#1445, #1602); a callout at a `:::type` opener followed by whitespace and a closing `:::`
 * at least two characters after the type (#1712), so a bare `:::` cuts nothing, where neither sits in an inline code
 * span (code-spans.ts; the tokenizer takes its closer from `calloutClose`, so the two agree). The `$$` closer found is
 * remembered (`closes`), and so, per lexed string, is finding none; per lexed string, the callout closers found are
 * (`closerFrom`); so text that several passes reach is not searched again.
 *
 * `blockStartBounds` also carries the import parser's other bounds: the table tokenizer's, which reads the string of
 * its `blockTokens` call; and the emphasis and strikethrough tokenizers', which read the inline call frames of its
 * lexer hook (emphasis-bounds.ts). Overriding `lheading` turns marked's own `lheadingBlocked` off, so its `text` and
 * `lheading` overrides carry a copy (`TextRun`). The rule copies below are marked 18's; specs pin them to the
 * installed marked.
 */
import { Tokenizer } from 'marked';
import type { MarkedExtension, Rules, Token } from 'marked';
import { emphasisBounds } from './emphasis-bounds';
import { codeSpanReadChars, noteLexedText, outsideCode } from './code-spans';
import { blockCallKey, blockCallSrc, callKeyHooks } from './lexer-calls';

const BACKSLASH = 92;
const NEWLINE = 10;
const DOLLAR = 36;
const BACKTICK = '`';

/** @internal marked's own block tag list for an HTML block that ends a paragraph (its `paragraph` rule); a spec
 * pins it to the installed marked. */
export const HTML_TAGS =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|' +
  'fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|' +
  'menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|' +
  'tr|track|ul';
/** marked's HTML block opener that ends a paragraph or a setext heading's text (`_htmlInterrupt`). */
const HTML_INTERRUPT =
  String.raw` {0,3}(?:<\/?(?:${HTML_TAGS})(?:[ \t]+|\n|\/?>)|<(?:(?:script|pre|style|textarea)(?:[\s>]|$)|!--)` +
  String.raw`|<\?|<![A-Za-z]|<!\[CDATA\[)`;
/** @internal marked's list item start that ends a paragraph: a non-empty item, `1.` or `1)` if ordered. Spec-pinned. */
export const LIST_INTERRUPT = String.raw` {0,3}(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]`;
/** @internal marked's GFM table header line and delimiter row (`gfmTableHeader`), which end a paragraph; a spec pins
 * them. */
export const TABLE_HEADER = String.raw`[^\n ].*`;
export const TABLE_DELIMITER =
  String.raw`(?!-[ \t])(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?`;
/**
 * A GFM table as marked's paragraph sees it: the shape alone, cell counts unchecked, so a table its tokenizer then
 * refuses ends the paragraph too. `.` stops at U+2028 and U+2029, as in marked.
 */
const TABLE = String.raw` *${TABLE_HEADER}\n {0,3}${TABLE_DELIMITER}(?:\n|$)`;
/**
 * Lines that end every marked paragraph: a blank line, a thematic break, an ATX heading, a blockquote, a list item, an
 * HTML block opener, a fence line holding no `$` or `:` (a cut on the fence line itself would clip it into plain
 * text), and (`TABLE`, kept apart for its header line) a GFM table. Each is marked's own paragraph interrupt or, for
 * the fence, a narrower one, so stopping there never hides a cut marked would make; stopping at every one of them is
 * what keeps a pass from rescanning the text past its paragraph.
 */
const PARAGRAPH_END = [
  String.raw`[ \t]*\n`,
  String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n|$)`,
  String.raw` {0,3}(?:#{1,6}(?:[ \t\n]|$)|>)`,
  LIST_INTERRUPT,
  // `~{3,}(?!~)`: the run is matched whole, as `[^\n$:]*` could also take its tail and backtrack quadratically.
  String.raw` {0,3}(?:\x60{3,}(?=[^\x60\n]*(?:\n|$))|~{3,}(?!~))[^\n$:]*(?:\n|$)`,
  HTML_INTERRUPT,
].join('|');
const FENCE_START = String.raw` {0,3}(?:${BACKTICK}{3,}(?=[^${BACKTICK}\n]*(?:\n|$))|~{3,})`;
const HEADING_START = String.raw` {0,3}#{1,6}(?:[ \t\n]|$)`;
/**
 * @internal marked's `lheading` rule's lookaheads: the lines that keep its first line from starting a heading, and the
 * lines that end its text after that (`lheadingCore`, `createLheading`). A spec pins them.
 */
export const SETEXT_FIRST_LINE = [
  String.raw` {0,3}(?:[*+-]|\d{1,9}[.)]) `,
  String.raw`(?: {4}| {0,3}\t)`,
  FENCE_START,
  String.raw` {0,3}>`,
  HEADING_START,
  HTML_INTERRUPT,
].join('|');
export const SETEXT_TEXT_ENDS = [
  String.raw`[ \t]*\n`,
  LIST_INTERRUPT,
  FENCE_START,
  String.raw` {0,3}>`,
  HEADING_START,
  String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)`,
  HTML_INTERRUPT,
].join('|');
const UNDERLINE = String.raw` {0,3}(?:=+|-+)[ \t]*(?:\n|$)`;
/** A `$` run, or a callout opener with its type captured (the only numbered group in the scans). */
const CANDIDATE = String.raw`\$\$+|:::(?=([a-zA-Z0-9]+)\s)`;
/** A candidate, or a line break before a paragraph end (`p`) or a table (`t`). */
const SCAN = new RegExp(String.raw`${CANDIDATE}|\n(?=(?:${PARAGRAPH_END})(?<p>)|${TABLE}(?<t>))`, 'g');
/**
 * `SCAN` for a paragraph that starts with a table header marked's table tokenizer refused (`state.rejectedTable`):
 * marked reads that paragraph with a rule that no table ends (`getParagraphRule`).
 */
const SCAN_NO_TABLE = new RegExp(String.raw`${CANDIDATE}|\n(?=(?:${PARAGRAPH_END})(?<p>))`, 'g');
/**
 * What decides a setext heading, in the order marked's `lheading` tries it at a line break: an underline (`u`), a line
 * that ends the heading's text (`x`), a paragraph end that does not (`p`) or a table (`t`); or a candidate, or a
 * character that `.` does not match, which also ends the text (`end`).
 */
const SETEXT_SCAN = new RegExp(
  String.raw`${CANDIDATE}|\n(?=${UNDERLINE}(?<u>)|(?:${SETEXT_TEXT_ENDS})(?<x>)|(?:${PARAGRAPH_END})(?<p>)|${TABLE}(?<t>))|[\r\u2028\u2029](?<end>)`,
  'g',
);
/**
 * The `lheading` rule the scans above model, with GFM's paragraph ends. Under other options marked decides: pedantic
 * has another rule, and without GFM no table ends a paragraph.
 */
const GFM_SETEXT =
  String.raw`^(?!${SETEXT_FIRST_LINE})((?:.|\n(?!${SETEXT_TEXT_ENDS}))+?)\n {0,3}(=+|-+)[ \t]*(?:\n+|$)`;
const setextRules = new WeakMap<RegExp, boolean>();
function isGfmSetext(rule: unknown): boolean {
  if (!(rule instanceof RegExp)) return false;
  let gfm = setextRules.get(rule);
  if (gfm === undefined) setextRules.set(rule, (gfm = rule.source === GFM_SETEXT));
  return gfm;
}
/** Past a paragraph end: only an underline (`u`) or the end of the heading's text decides. */
const SETEXT_TAIL = new RegExp(
  String.raw`\n(?=${UNDERLINE}(?<u>)|${SETEXT_TEXT_ENDS})|[\r\u2028\u2029]`,
  'g',
);

type Kind = 'math' | 'callout';
interface Candidate {
  at: number;
  kind: Kind;
}
/** What a scan stopped at: a candidate (cut at `at`), or a line break or character that decides by its kind. */
interface Stop {
  /** Where the match starts; the same scan from any earlier point after the start of the text stops here too. */
  index: number;
  kind: Kind | 'underline' | 'textEnd' | 'paragraphEnd';
  at?: number;
}

/** Characters a scan's position has passed over since load, including the `$` runs it skips. */
interface Tally {
  chars: number;
}
const START: Tally = { chars: 0 };
const SETEXT: Tally = { chars: 0 };
/** The cuts the `start()`s have returned since load. */
let mathCuts = 0;
let calloutCuts = 0;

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
   * Per lexed string (`memoKey`): how far from the end no closer starts, once a search found none. Passes that stop
   * short of an opener reach it again (a list item is read line by line). Unlike a closer, an absence cannot be checked
   * against the text, so it is kept only under a key for one string.
   */
  none: WeakMap<object, number>;
  /** Test-only: the characters searched since load. */
  read: number;
}
const MATH: Closer = { needle: '$$', fromEnd: 0, none: new WeakMap(), read: 0 };
/** The characters the callout closer search has read since load (`closerFrom`). */
let calloutCloserRead = 0;
/**
 * @internal Test-only: a snapshot of the counts since load.
 *  - `scanned`, `setextScanned`: how far the `start()` and setext-heading scans have moved. They count the characters
 *    passed over, not the regex's own lookahead work, so a spec bounds that with timed rows.
 *  - `mathCuts`, `calloutCuts`: the cuts the `start()`s have returned.
 *  - `mathCloserRead`, `calloutCloserRead`: the characters the `$$` and callout closer searches have read.
 *  - `codeSpanRead`: the characters the code-span reader has read (code-spans.ts).
 */
export const blockStartCounts = () => ({
  scanned: START.chars,
  setextScanned: SETEXT.chars,
  mathCuts,
  calloutCuts,
  mathCloserRead: MATH.read,
  calloutCloserRead,
  codeSpanRead: codeSpanReadChars(),
});

/**
 * A key for the one string the current pass is a suffix of: its `blockTokens` call (`lexer-calls.ts`), or without
 * one, the pass's token array if marked lexes one string with it: the document's (`lexer.tokens`) or a list item's (a
 * fresh array, keyed while `state.top` is false, so not after a nested list ends). A blockquote reuses its array
 * across its chunks, so without a call key it gets none.
 */
function memoKey(lexer: object, src: string): object | undefined {
  const call = blockCallKey(lexer);
  if (call !== undefined) return call;
  const pass = blockPass.get(lexer);
  if (pass === undefined || pass.src !== src) return undefined;
  const { tokens, state } = lexer as { tokens?: unknown; state?: { top?: boolean } };
  return pass.tokens === tokens || state?.top === false ? pass.tokens : undefined;
}

/**
 * The key the code-span reader and the callout closer search keep their memos under for `src`, the text of the current
 * pass, with the longest text known for it noted (`noteLexedText`): the lexed string's `memoKey` and, from
 * `lexWithCallKeys`, the whole string; without one, the pass record, as a key for that pass's text alone, so a
 * `start()` scan, which gets the pass minus its first character, still reads that character.
 */
function spanKey(lexer: object, src: string): object | undefined {
  const key = memoKey(lexer, src);
  if (key !== undefined) {
    noteLexedText(key, blockCallSrc(lexer) ?? src);
    return key;
  }
  const pass = blockPass.get(lexer);
  if (pass === undefined || pass.src !== src) return undefined;
  noteLexedText(pass, src);
  return pass;
}

/** Whether a `$$` closer starts at or after `from`: for a `$$` at `from - 3`, the block-math tokenizer's closer. */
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
function closeAfter(src: string, typeEnd: number, key: object | undefined): number {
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

/**
 * The candidate the scan's `$` run or `:::` match `m` opens, or undefined. A `$` run is matched whole and opens only as
 * an exact `$$`: after an odd run of backslashes its first `$` is escaped text (a `$` before an inline formula is
 * written `\$$x$`) and the rest must be exactly `$$`; a run right after a `$` (the tail of a run that starts before the
 * scan or before `src`) opens nothing. `before` is the character just before `src`, for a run that reaches its start.
 * A `$$` opens only if a closing `$$` starts at least one character after it, and a `:::type` only if it is outside a
 * code span and its tokenizer finds a closer (`closes`, `closeAfter`): `input` keys the memo of no `$$` closer, `spans`
 * the code-span reader's and the callout closer's (`spanKey`).
 */
function opens(
  m: RegExpExecArray,
  src: string,
  before: number | undefined,
  input: object | undefined,
  spans: object | undefined,
) {
  const i = m.index;
  const type = m[1];
  if (type !== undefined) {
    // an opener in a code span is text, and so is a `:::` there (`closeAfter`)
    if (outsideCode(spans, src, i) !== i) return undefined;
    return closeAfter(src, i + 3 + type.length, spans) !== -1 ? { at: i, kind: 'callout' as const } : undefined;
  }
  let slashes = 0;
  while (slashes < i && src.charCodeAt(i - slashes - 1) === BACKSLASH)
    slashes++;
  if (slashes === i && before === BACKSLASH) slashes++;
  const escaped = slashes % 2;
  const prev = i > 0 ? src.charCodeAt(i - 1) : before;
  const at = i + escaped;
  return prev !== DOLLAR && m[0].length - escaped === 2 && closes(MATH, src, at + 3, input)
    ? { at, kind: 'math' as const }
    : undefined;
}

/** Where a scan reads, and from what. */
interface CandidateSearch {
  src: string;
  from: number;
  /** The character just before `src`, if known (`opens`). */
  before?: number;
  /** Keys the memo of no closer (`closes`). */
  input?: object;
  /** Keys the code-span reader and the callout closer search (`spanKey`); `input` when absent (an explicit
   * `undefined` keeps no memo). */
  spans?: object;
}
/** A `CandidateSearch` with the scan to run and the tally it adds to. */
interface StopSearch extends CandidateSearch {
  scan: RegExp;
  tally: Tally;
}

/**
 * The first stop of `scan` in `src` from `from`: a candidate that opens, or a line break or character the scan stops
 * at; undefined at the end of the text. A candidate on a table's header line still cuts first; past that line the
 * table is a paragraph end.
 */
function firstStop(search: StopSearch): Stop | undefined {
  const { src, before, input, scan, tally } = search;
  const spans = 'spans' in search ? search.spans : input;
  let { from } = search;
  let end = src.length;
  let table = -1;
  scan.lastIndex = from;
  for (let m = scan.exec(src); m !== null && m.index < end; m = scan.exec(src)) {
    const i = m.index;
    tally.chars += i + 1 - from;
    from = i + 1;
    const g = m.groups;
    if (g.t !== undefined) {
      table = i;
      end = src.indexOf('\n', i + 1);
      continue;
    }
    if (g.u !== undefined) return { index: i, kind: 'underline' };
    if (g.x !== undefined || g.end !== undefined) return { index: i, kind: 'textEnd' };
    if (g.p !== undefined) return { index: i, kind: 'paragraphEnd' };
    const found = opens(m, src, before, input, spans);
    if (found !== undefined) return { index: i, ...found };
    tally.chars += m[0].length - 1;
    from = scan.lastIndex;
  }
  tally.chars += Math.max(0, end - from);
  return table === -1 ? undefined : { index: table, kind: 'paragraphEnd' };
}

/**
 * The first candidate in `src` from `from` before the paragraph ends, or undefined. `src` is the rest of the text being
 * lexed, as the block tokenizers see it; `scan` is `SCAN`, or `SCAN_NO_TABLE` for a paragraph no table ends.
 */
function nextCandidate(search: CandidateSearch, scan: RegExp = SCAN): Candidate | undefined {
  const stop = firstStop({ ...search, scan, tally: START });
  return stop?.kind === 'math' || stop?.kind === 'callout' ? { at: stop.at, kind: stop.kind } : undefined;
}

/**
 * @internal Test-only: the line break a `start()` scan of `src` from its start stops at as a paragraph end, or -1 when
 * it reaches the end of `src` or a candidate first.
 */
export function paragraphEndIndex(src: string): number {
  const stop = firstStop({ src, from: 0, scan: SCAN, tally: START });
  return stop?.kind === 'paragraphEnd' ? stop.index : -1;
}

/**
 * Per lexed string (`memoKey`): the last setext scans, as distances from the end of the string. The scan from a pass
 * stops at the same point as one from any earlier pass that stopped after it, so a list item read line by line scans
 * its text once, not once per line.
 */
interface SetextMemo {
  /** The scan from `from` found nothing before `at`, where it decided `outcome` (`tail`: read on from there). */
  from: number;
  at: number;
  outcome: 'stock' | 'none' | 'tail';
  /** The scan past a paragraph end from `tailFrom` found nothing before `tailAt`, where it decided `tailOutcome`. */
  tailFrom: number;
  tailAt: number;
  tailOutcome: 'stock' | 'none';
}
const setextMemos = new WeakMap<object, SetextMemo>();

/**
 * marked's setext-heading tokenizer, bounded: `false` leaves the text to marked's own, undefined reads no heading.
 * The heading's text is read up to the first of: a candidate (it is a paragraph, cut like one); an underline (marked
 * decides, reading no further); a line or character that ends the text, or the end of the input (no heading, as in
 * marked). A paragraph end that does not end the text is read past, looking only for an underline or a text end.
 */
function setextHeading(src: string, key: object | undefined, spans: object | undefined = key): false | undefined {
  const n = src.length;
  let memo = key === undefined ? undefined : setextMemos.get(key);
  if (memo === undefined) {
    memo = { from: -1, at: 0, outcome: 'none', tailFrom: -1, tailAt: 0, tailOutcome: 'none' };
    if (key !== undefined) setextMemos.set(key, memo);
  }
  if (!(memo.at < n && n <= memo.from)) {
    // Inside a tail read that found no underline: the text holds none before the tail's stop, which ends it, so
    // whatever this scan stopped at first, no heading.
    if (memo.tailOutcome === 'none' && memo.tailAt < n && n <= memo.tailFrom) return undefined;
    const stop = firstStop({ src, from: 1, input: key, spans, scan: SETEXT_SCAN, tally: SETEXT });
    memo.from = n;
    memo.at = n - (stop?.index ?? n);
    memo.outcome = stop?.kind === 'underline' ? 'stock' : stop?.kind === 'paragraphEnd' ? 'tail' : 'none';
  }
  let outcome = memo.outcome;
  if (outcome === 'tail') {
    const end = memo.at;
    if (!(memo.tailAt < end && end <= memo.tailFrom)) {
      const from = n - end + 1;
      SETEXT_TAIL.lastIndex = from;
      const m = SETEXT_TAIL.exec(src);
      const index = m === null ? n : m.index;
      SETEXT.chars += Math.max(0, (m === null ? n : index + 1) - from);
      memo.tailFrom = end;
      memo.tailAt = n - index;
      memo.tailOutcome = m?.groups?.u !== undefined ? 'stock' : 'none';
    }
    outcome = memo.tailOutcome;
  }
  return outcome === 'stock' ? false : undefined;
}

/**
 * marked's `lheadingBlocked`, which it keeps only while its own `lheading` and `table` tokenizers are in place
 * (`Lexer.blockTokens`, markedjs/marked#4334), so the bounds keep it here, per `blockTokens` call: after a text line
 * (a list item's text, read line by line) that could start a setext heading and did not, no later line of that text
 * starts one, until a line or block that ends the text. Without it a later line would start a heading mid-paragraph.
 */
interface TextRun {
  /** The text and token count of the call's last pass. */
  src: string;
  tokens: number;
  /** That pass read a text line (`textLine`). */
  text: boolean;
  blocked: boolean;
  /** Distance from the end where a table marked's `lheading` found in a heading's text starts (0: none). */
  tableStop: number;
}
const textRuns = new WeakMap<object, TextRun>();

/** At the start of a pass: what the call's last pass did to the run, as marked's loop does it. */
function passStarts(lexer: object, src: string, tokens: Token[], other: Rules['other']): void {
  const key = blockCallKey(lexer) ?? tokens;
  const run = textRuns.get(key);
  if (run === undefined) {
    textRuns.set(key, { src, tokens: tokens.length, text: false, blocked: false, tableStop: 0 });
    return;
  }
  if (!run.text && run.blocked) {
    const consumed = run.src.length - src.length;
    if (tokens.length !== run.tokens || tokens.at(-1)?.type !== 'text') run.blocked = false;
    else if (consumed > 1) {
      // Indented code or a definition appended to the text.
      const chunk = run.src.slice(0, consumed);
      if (chunk.includes('\n') && other.lheadingContInterrupt.test(chunk)) run.blocked = false;
    }
  }
  run.src = src;
  run.tokens = tokens.length;
  run.text = false;
}

/** The text tokenizer: marked's own, then the run updated as marked's loop updates `lheadingBlocked`. */
function textLine(tokenizer: Tokenizer, src: string) {
  const token = Tokenizer.prototype.text.call(tokenizer, src);
  const key = blockCallKey(tokenizer.lexer) ?? blockPass.get(tokenizer.lexer)?.tokens;
  const run = key === undefined ? undefined : textRuns.get(key);
  if (token === undefined || run === undefined || run.src !== src) return token;
  run.text = true;
  const { lheadingStartBlocker, lheadingLineInterrupt } = tokenizer.rules.other;
  if (src.indexOf('\n', token.raw.length + 1) !== -1) {
    if (run.blocked) {
      if (lheadingLineInterrupt.test(token.raw)) run.blocked = false;
    } else if (!lheadingStartBlocker.test(token.raw) && !lheadingLineInterrupt.test(token.raw)) {
      run.blocked = true;
    }
  }
  return token;
}

/**
 * Per lexer: the block text and token array of its current pass, written by `blockStartBounds`'s own block extension.
 * marked runs every block extension tokenizer on a pass (until one returns a token) before its own tokenizers and
 * the `start()`s; this one never returns a token, so a pass that reaches them has written it, whatever the order.
 */
const blockPass = new WeakMap<object, { src: string; tokens: Token[] }>();
/** Per lexer: the last `start()` scan, which marked asks once per block extension on the same text. */
const lastScan = new WeakMap<
  object,
  { src: string; before: number | undefined; scan: RegExp; found: Candidate | undefined }
>();

/**
 * `start()` for one kind: the index of the next candidate if it is of that kind, else -1. marked passes the paragraph
 * minus its first character, read here from `blockPass`. With no pass recorded, `blockStartBounds` is not registered on
 * this parser and the cut would be wrong (an escaped `$$` would open a formula), so it throws (#1606). marked uses the
 * cut only while `state.top` is true (a list item's lines are read whole), so otherwise there is nothing to scan for.
 * A paragraph that starts with a table header marked's table tokenizer refused is one no table ends, as marked's
 * paragraph tokenizer tests (`src.startsWith(rejectedTable)`; the table tokenizer read that header on this pass).
 */
function blockStart(lexer: object, src: string, kind: Kind): number {
  const pass = blockPass.get(lexer);
  if (pass === undefined) throw new Error('block-starts: blockStartBounds is not registered on this marked instance');
  const state = (lexer as { state?: { top?: boolean; rejectedTable?: string } }).state;
  if (state?.top === false) return -1;
  const whole = pass.src;
  const rejected = state?.rejectedTable;
  const table = rejected && whole.startsWith(rejected) ? SCAN_NO_TABLE : SCAN;
  const before =
    whole.length === src.length + 1 &&
    whole.charCodeAt(1) === src.charCodeAt(0)
      ? whole.charCodeAt(0)
      : undefined;
  let scan = lastScan.get(lexer);
  if (scan === undefined || scan.src !== src || scan.before !== before || scan.scan !== table) {
    const search = { src, from: 0, before, input: memoKey(lexer, whole), spans: spanKey(lexer, whole) };
    const found = nextCandidate(search, table);
    scan = { src, before, scan: table, found };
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
 * Every bound the import parser registers in one `marked.use` (returning `false` falls back to marked's own):
 *  - `lheading`: the GFM setext heading read up to its decision (`setextHeading`);
 *  - `text` and `lheading`: marked's `lheadingBlocked`, which marked drops once these are overridden (`TextRun`);
 *  - `table`: no table starts mid-line after a block formula or callout, or at a `$$`/`:::` a refused cut left;
 *  - `emStrong` and `del`: openers with no closer refused without scanning (emphasis-bounds.ts);
 *  - the `blockPass` extension, which records each pass for these and the `start()`s and matches nothing;
 *  - the `provideLexer` hook, which keys their memos by `blockTokens` and `inlineTokens` call (lexer-calls.ts).
 */
export const blockStartBounds: MarkedExtension = {
  hooks: callKeyHooks,
  extensions: [
    {
      name: 'blockPass',
      level: 'block',
      tokenizer(src, tokens) {
        blockPass.set(this.lexer, { src, tokens });
        spanKey(this.lexer, src); // notes the lexed string for the code-span reader
        if (!this.lexer.options.pedantic) passStarts(this.lexer, src, tokens, this.lexer.tokenizer.rules.other);
        return undefined;
      },
    },
  ],
  tokenizer: {
    ...emphasisBounds,
    lheading(src) {
      if (this.options.pedantic) return false;
      const pass = blockPass.get(this.lexer);
      const run = textRuns.get(blockCallKey(this.lexer) ?? pass?.tokens ?? {});
      if (run !== undefined && run.src === src) {
        if (run.blocked && src.length < run.tableStop) {
          run.blocked = false;
          run.tableStop = 0;
        }
        if (run.blocked) return undefined;
      }
      const bounded = this.options.gfm && isGfmSetext(this.rules.block.lheading);
      if (bounded && setextHeading(src, memoKey(this.lexer, src), spanKey(this.lexer, src)) === undefined) {
        if (run !== undefined) run.tableStop = 0;
        return undefined;
      }
      const token = Tokenizer.prototype.lheading.call(this, src);
      if (run !== undefined) run.tableStop = token === undefined ? (this.lexer.state.lheadingTableStop ?? 0) : 0;
      return token;
    },
    text(src) {
      return this.options.pedantic ? false : textLine(this, src);
    },
    table(src) {
      // Every pass's text is a suffix of its `blockTokens` call's string, so it starts mid-line when the character
      // before it there is not a line break. That is read from the call's string, never from a token's `raw`: marked
      // trims `raw` and appends to it, and reading a `raw` grown by appending copies it (markedjs/marked#4377).
      // Without the call's string (pedantic, or a lexer `provideLexer` did not make) marked decides.
      const call = blockCallSrc(this.lexer);
      if (call === undefined || src.length > call.length) return false;
      const at = call.length - src.length - 1;
      if (at < 0 || call.charCodeAt(at) === NEWLINE) return false;
      const last = this.lexer.state.lastToken?.type;
      const afterBlock = last === 'mathBlock' || last === 'callout';
      return afterBlock || src.startsWith('$$') || src.startsWith(':::') ? undefined : false;
    },
  },
};
