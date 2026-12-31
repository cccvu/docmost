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
 * at least two characters after the type (#1712), so a bare `:::` cuts nothing. Per kind, the closer found is
 * remembered (`closes`), and so, per lexed string, is finding none, so text that several passes reach is not searched
 * again.
 */
import type { MarkedExtension, Rules, Token } from 'marked';
import { emphasisBounds } from './emphasis-bounds';
import { blockCallKey, callKeyHooks } from './lexer-calls';

const BACKSLASH = 92;
const NEWLINE = 10;
const DOLLAR = 36;
const BACKTICK = '`';

/** @internal marked 17's own block tag list for an HTML block that ends a paragraph (its `paragraph` rule); a spec
 * pins it to the installed marked. */
export const HTML_TAGS =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|' +
  'fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|' +
  'menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|' +
  'tr|track|ul';
/** @internal marked 17's list item start that ends a paragraph, a bare marker included; a spec pins it. */
export const LIST_INTERRUPT = String.raw` {0,3}(?:[*+-]|1[.)])[ \t]`;
/** @internal marked 17's GFM table header line and delimiter row, which together end a paragraph; a spec pins them. */
export const TABLE_HEADER = String.raw`[^\n ].*`;
export const TABLE_DELIMITER = String.raw`(?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?`;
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
  String.raw` *\n`,
  String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n|$)`,
  String.raw` {0,3}(?:#{1,6}(?:\s|$)|>)`,
  LIST_INTERRUPT,
  // `~{3,}(?!~)`: the run is matched whole, as `[^\n$:]*` could also take its tail and backtrack quadratically.
  String.raw` {0,3}(?:\x60{3,}(?=[^\x60\n]*\n)|~{3,}(?!~))[^\n$:]*\n`,
  String.raw`<\/?(?:${HTML_TAGS})(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)`,
].join('|');
/**
 * @internal marked 17's lines that end a setext heading's text (its `lheading` rule's lookaheads), on its first line
 * or any other; a blank line also ends it after the first. A spec pins them.
 */
export const SETEXT_TEXT_ENDS = [
  String.raw` {0,3}(?:[*+-]|\d{1,9}[.)]) `,
  String.raw`(?: {4}| {0,3}\t)`,
  String.raw` {0,3}(?:${BACKTICK}{3,}|~{3,})`,
  String.raw` {0,3}>`,
  String.raw` {0,3}#{1,6}`,
  String.raw` {0,3}<[^\n>]+>\n`,
  String.raw` {0,3}\|?(?:[:\- ]*\|)+[\:\- ]*\n`,
].join('|');
const UNDERLINE = String.raw` {0,3}(?:=+|-+) *(?:\n|$)`;
/** A `$` run, or a callout opener with its type captured (the only numbered group in the scans). */
const CANDIDATE = String.raw`\$\$+|:::(?=([a-zA-Z0-9]+)\s)`;
/** A candidate, or a line break before a paragraph end (`p`) or a table (`t`). */
const SCAN = new RegExp(String.raw`${CANDIDATE}|\n(?=(?:${PARAGRAPH_END})(?<p>)|${TABLE}(?<t>))`, 'g');
/** A table's header line and delimiter row as marked's table rule reads them, without its rows. */
const TABLE_HEAD = new RegExp(String.raw`^ *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})(?:\n|$)`);
/** Whether marked's table tokenizer refuses the table with this header line and delimiter row (its `splitCells`). */
function tableRefused(header: string, delimiter: string, other: Rules['other']): boolean {
  if (!other.tableDelimiter.test(delimiter)) return true;
  const cells = header
    .replace(other.findPipe, (_pipe: string, at: number, line: string) => {
      let escaped = false;
      for (let i = at - 1; i >= 0 && line[i] === '\\'; i--) escaped = !escaped;
      return escaped ? '|' : ' |';
    })
    .split(other.splitPipe);
  if (!cells[0].trim()) cells.shift();
  if (cells.length > 0 && !cells.at(-1)?.trim()) cells.pop();
  return cells.length !== delimiter.replace(other.tableAlignChars, '').split('|').length;
}
/**
 * @internal marked's paragraph rule with its table interrupt's rows group removed, or null when the installed rule
 * does not read as expected. The interrupt sits in a negative lookahead and its rows may match none, so after a
 * delimiter row `\n(rows)\n*|$` and `\n|$` match at the same places and the rule matches the same text; with the
 * rows, each paragraph's end check reads every line after a table that ends it. A spec pins the installed source.
 */
const paragraphs = new WeakMap<RegExp, RegExp | null>();
const TABLE_ROWS_FROM = String.raw` *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})(?:\n(`;
export function boundedParagraph(paragraph: RegExp, table: RegExp): RegExp | null {
  let bounded = paragraphs.get(paragraph);
  if (bounded !== undefined) return bounded;
  bounded = null;
  const rule = table.source;
  const tail = String.raw`)\n*|$)`;
  if (rule.startsWith(`^${TABLE_ROWS_FROM}`) && rule.endsWith(tail)) {
    const [before, ...after] = paragraph.source.split(rule.slice(1));
    if (after.length === 1) {
      const head = TABLE_ROWS_FROM.slice(0, -'\\n('.length);
      bounded = new RegExp(before + head + String.raw`\n|$)` + after[0], paragraph.flags);
    }
  }
  paragraphs.set(paragraph, bounded);
  return bounded;
}
/**
 * What decides a setext heading, in the order marked's `lheading` tries it at a line break: an underline (`u`), a line
 * that ends the heading's text (`x`), a paragraph end that does not (`p`) or a table (`t`); or a candidate, or a
 * character that `.` does not match, which also ends the text (`end`).
 */
const SETEXT_SCAN = new RegExp(
  String.raw`${CANDIDATE}|\n(?=${UNDERLINE}(?<u>)|(?:\s*?\n|${SETEXT_TEXT_ENDS})(?<x>)|(?:${PARAGRAPH_END})(?<p>)|${TABLE}(?<t>))|[\r\u2028\u2029](?<end>)`,
  'g',
);
/** Past a paragraph end: only an underline (`u`) or the end of the heading's text decides. */
const SETEXT_TAIL = new RegExp(
  String.raw`\n(?=${UNDERLINE}(?<u>)|\s*?\n|${SETEXT_TEXT_ENDS})|[\r\u2028\u2029]`,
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
/**
 * @internal Test-only: how far the `start()` scans have moved since load. It counts the characters passed over, not
 * the regex's own lookahead work, so a spec bounds that with timed rows.
 */
export const scannedChars = (): number => START.chars;
/** @internal Test-only: as `scannedChars`, for the setext-heading scans. */
export const setextScannedChars = (): number => SETEXT.chars;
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
   * Per lexed string (`memoKey`): how far from the end no closer starts, once a search found none. Passes that stop
   * short of an opener reach it again (a list item is read line by line). Unlike a closer, an absence cannot be checked
   * against the text, so it is kept only under a key for one string.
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
 * The candidate the scan's `$` run or `:::` match `m` opens, or undefined. A `$` run is matched whole and opens only as
 * an exact `$$`: after an odd run of backslashes its first `$` is escaped text (a `$` before an inline formula is
 * written `\$$x$`) and the rest must be exactly `$$`; a run right after a `$` (the tail of a run that starts before the
 * scan or before `src`) opens nothing. `before` is the character just before `src`, for a run that reaches its start.
 * A `$$` opens only if a closing `$$` starts at least one character after it, and a `:::type` only if a `:::` starts
 * at least two characters after the type, as their tokenizers require (`closes`; `input` keys its memo of no closer).
 */
function opens(m: RegExpExecArray, src: string, before: number | undefined, input: object | undefined) {
  const i = m.index;
  const type = m[1];
  if (type !== undefined) {
    return closes(CALLOUT, src, i + 5 + type.length, input) ? { at: i, kind: 'callout' as const } : undefined;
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

/**
 * The first stop of `scan` in `src` from `from`: a candidate that opens, or a line break or character the scan stops
 * at; undefined at the end of the text. A candidate on a table's header line still cuts first; past that line the
 * table is a paragraph end.
 */
function firstStop(
  src: string,
  from: number,
  before: number | undefined,
  scan: RegExp,
  input: object | undefined,
  tally: Tally,
): Stop | undefined {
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
    const found = opens(m, src, before, input);
    if (found !== undefined) return { index: i, ...found };
    tally.chars += m[0].length - 1;
    from = scan.lastIndex;
  }
  tally.chars += Math.max(0, end - from);
  return table === -1 ? undefined : { index: table, kind: 'paragraphEnd' };
}

/**
 * The first candidate in `src` from `from` before the paragraph ends, or undefined. `src` is the rest of the text being
 * lexed, as the block tokenizers see it.
 */
function nextCandidate(src: string, from: number, before: number | undefined, input?: object): Candidate | undefined {
  const stop = firstStop(src, from, before, SCAN, input, START);
  return stop?.kind === 'math' || stop?.kind === 'callout' ? { at: stop.at, kind: stop.kind } : undefined;
}

/**
 * @internal Test-only: the line break a `start()` scan of `src` from its start stops at as a paragraph end, or -1 when
 * it reaches the end of `src` or a candidate first.
 */
export function paragraphEndIndex(src: string): number {
  const stop = firstStop(src, 0, undefined, SCAN, undefined, START);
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
function setextHeading(src: string, key: object | undefined): false | undefined {
  const n = src.length;
  let memo = key === undefined ? undefined : setextMemos.get(key);
  if (memo === undefined) {
    memo = { from: -1, at: 0, outcome: 'none', tailFrom: -1, tailAt: 0, tailOutcome: 'none' };
    if (key !== undefined) setextMemos.set(key, memo);
  }
  if (!(memo.at < n && n <= memo.from)) {
    const stop = firstStop(src, 1, undefined, SETEXT_SCAN, key, SETEXT);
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
    scan = { src, before, found: nextCandidate(src, 0, before, memoKey(lexer, whole)) };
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
 * marked's setext-heading and table tokenizers, bounded (returning `false` falls back to marked's own; the setext
 * heading: `setextHeading`). No table starts mid-line, and one marked refuses by its cell counts is refused before its
 * rows are read. Its `blockPass` extension records each pass for these and the `start()`s, and matches nothing; its
 * `provideLexer` hook keys their memos by `blockTokens` call (`lexer-calls.ts`). It also carries the emphasis and
 * strikethrough bounds (`emphasis-bounds.ts`).
 */
export const blockStartBounds: MarkedExtension = {
  hooks: callKeyHooks,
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
    ...emphasisBounds,
    lheading(src) {
      return setextHeading(src, memoKey(this.lexer, src));
    },
    paragraph(src) {
      const rule = boundedParagraph(this.rules.block.paragraph, this.rules.block.table);
      if (rule === null) return false;
      const m = rule.exec(src);
      if (m === null) return undefined;
      const text = m[1].charAt(m[1].length - 1) === '\n' ? m[1].slice(0, -1) : m[1];
      return { type: 'paragraph', raw: m[0], text, tokens: this.lexer.inline(text) };
    },
    table(src) {
      // Every pass consumes its token's `raw`, and a lone line break is appended to the previous `raw`, so the text
      // starts mid-line when the previous token does not end with one and is a block formula or callout. A cut is
      // made only where its block's tokenizer then matches, so an opener here is a fail-safe for a refused one. A
      // blockquote's next lazy chunk starts a line.
      const pass = blockPass.get(this.lexer);
      if (pass !== undefined && pass.src === src && pass.tokens.length > 0) {
        const last = pass.tokens[pass.tokens.length - 1];
        const midLine = last.raw.charCodeAt(last.raw.length - 1) !== NEWLINE;
        const afterBlock = last.type === 'mathBlock' || last.type === 'callout';
        if (midLine && (afterBlock || src.startsWith('$$') || src.startsWith(':::'))) return undefined;
      }
      // marked matches a table's rows before it compares the header's and delimiter row's cell counts, so a refused
      // table would read every line after it, again from each one.
      const head = TABLE_HEAD.exec(src);
      return head !== null && tableRefused(head[1], head[2], this.rules.other) ? undefined : false;
    },
  },
};
