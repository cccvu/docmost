/**
 * CCC #1781 — where a callout may open and where it closes, read by one forward line walk per lexed string that
 * follows marked's block structure, so a `:::` in fenced or indented code, at any container depth, closes nothing.
 * Fork-owned; callout-close.ts asks it for block-starts.ts's cuts and for the callout tokenizer, so the two agree.
 *
 * The walk (`Walk`) reads the lines in order, as far as a question needs: blockquotes and list items (an item's
 * content column relative to its container's, `10. ` is 4; tabs to stops of 4), paragraphs, fenced and indented code,
 * HTML blocks of types 1 to 7, headings, thematic breaks and tables (rules: block-rules.ts). A callout's body is read
 * as the document marked renders: from the first non-space character after the type, the rest of the opener's line
 * as paragraph text. Its closer is the first `:::` outside a code span, at least two characters after the type, on a
 * line that is not code (`colonFrom`, callout-close.ts), unless that `:::` is shaped like an opener: then it has none,
 * and that `:::` may open a callout itself (#1750). The rest of the closer's line starts a fresh line. An opener counts
 * only where it is asked about (block-starts.ts's scans and the tokenizer ask about every candidate marked reaches, in
 * order, before marked lexes past it), and only on a paragraph line outside every container of the lexed string
 * (marked lexes a list item's or a blockquote's body as its own string, so a callout there still opens).
 *
 * Fail safe: where marked and this walk could read a line differently (a lazy line in a container, a tab after a quote
 * or list marker, a line after a block that marked's list and quote rules end differently, a paragraph line that starts
 * a list or HTML block once a table's delimiter row after it ends the paragraph), the walk is undetermined:
 * no `:::` on a line there opens or closes a callout, until a line at column 0 after a blank line, with no line since
 * that could open a fence or a raw HTML block. A callout whose real closer is on such a line closes at the next `:::`
 * the walk can place, or stays text if there is none. A callout with no `:::` to close it leaves every later opener in
 * its string text (`dead`). One whose first `:::` is shaped like an opener is text, and so is every opener before that
 * `:::` (`textUntil`): the walk reads on from the opener's line as it was before the body. The bodies it reads never
 * overlap and the outer lines are read once, so it reads each line of a string a bounded number of times.
 */
import {
  FENCE_OPEN,
  HEADING,
  HR,
  htmlEnd,
  HTML_INTERRUPT_6,
  HTML_OPEN,
  LIST_INTERRUPT_MARKER,
  LIST_MARKER,
  LIST_TEXT_INTERRUPT,
  SETEXT,
  TABLE_DELIMITER_ROW,
} from './block-rules';

const SPACE = 32;
const TAB = 9;
const DASH = 45;
const STAR = 42;
const UNDERSCORE = 95;
const GT = 62;
const LT = 60;
const PIPE = 124;
const COLON = 58;
const NEWLINE = 10;
/** A container that is a blockquote; an item is its content width in columns. */
const QUOTE = -1;

// The open leaf block of the innermost container.
const NONE = 0;
const PARA = 1;
const FENCE = 2;
const ICODE = 3;
const HTML = 4;
const TABLE = 5;

// What the last line ended, for a line that no longer reaches the innermost container.
const K_BLANK = 0;
const K_PARA = 1;
const K_FENCE = 2;
const K_FENCE_CLOSE = 3;
const K_HEADING = 4;
const K_HR = 5;
const K_HTML_START = 6;
const K_OTHER = 7;

// What the walk knows.
const DETERMINED = 0;
/** After a lazy line: only that a paragraph is open somewhere. */
const LAZY = 1;
const UNDETERMINED = 2;

// A line read: code or undetermined (no opener or closer on it), or text.
const HIDDEN = 0;
const TEXT = 1;

/**
 * A line that may open a fence or an HTML block that a blank line does not end (types 1 to 5), whatever its
 * containers.
 */
const SUSPICIOUS = /(?:[ \t>]|[*+-][ \t]|\d{1,9}[.)][ \t])*(?:```|~~~|<(?:script|pre|style|textarea)(?:[\s>]|$)|<[!?])/iy;
/** A callout's whitespace after its type: its body starts past it. */
const SPACE_RUN = /\s*/y;

const at = (rule: RegExp, text: string, i: number): boolean => {
  rule.lastIndex = i;
  return rule.test(text);
};

let read = 0;
let steps = 0;
let walks = 0;
let hits = 0;
let hidden = 0;
let ruleRead = 0;
let breakGuard = true;
/**
 * @internal Test-only: counts since load, reported by block-starts.ts's `blockStartCounts()`. `fenceRead`: the
 * characters of the lines the walks read; `fenceSteps`: their container steps (matched, opened, closed) and block
 * decisions; `fenceWalks`: walks made; `fenceMemoHits`: questions answered from what a walk already read;
 * `fenceUndetermined`: lines read while undetermined; `fenceRuleRead`: what the thematic-break tests may read, each
 * charged to its line's end, with each line's search for where such a break may start.
 */
export const codeFenceCounts = () => ({
  fenceRead: read,
  fenceSteps: steps,
  fenceWalks: walks,
  fenceMemoHits: hits,
  fenceUndetermined: hidden,
  fenceRuleRead: ruleRead,
});

/**
 * @internal Test-only: `false` tests a thematic break at every container of a line, the control of the counted rows
 * that bound `fenceRuleRead`. Only specs call it; it changes every walk in the process.
 */
export function setThematicBreakGuard(on: boolean): void {
  breakGuard = on;
}

/**
 * Where a thematic break may start on the line ending at `le`: the start of its trailing run of one of `-`, `_`, `*`
 * and spaces or tabs, ending in that character (`le`: nowhere). `HR` matches only in such a run to the line end, so
 * no test before it can match, and a test in it that fails leaves fewer than three of that character, so no more than
 * that many containers to test at.
 */
function breakFrom(t: string, le: number): number {
  let p = le;
  while (p > 0 && (t.charCodeAt(p - 1) === SPACE || t.charCodeAt(p - 1) === TAB)) p--;
  const c = p > 0 ? t.charCodeAt(p - 1) : 0;
  ruleRead += le - p + 1;
  if (c !== DASH && c !== STAR && c !== UNDERSCORE) return le;
  const s = p;
  while (p > 0 && (t.charCodeAt(p - 1) === c || t.charCodeAt(p - 1) === SPACE || t.charCodeAt(p - 1) === TAB)) p--;
  ruleRead += s - p;
  return p;
}

/**
 * The first `:::` outside a code span at or after `from` in `text`, or -1, asked about the suffix of `text` that starts
 * at `start` (a search reads on from what it read before only inside that suffix).
 */
export type ColonFinder = (text: string, from: number, start: number) => number;
/** Whether the `:::` at `at` in `text`, one a `ColonFinder` returned, is shaped like an opener (`:::type `). */
export type OpenerTest = (text: string, at: number) => boolean;

/**
 * What the walk reads on from at an opener's line: no container is open there (`restore` empties `widths`, `quotes`
 * and `emptyItem`), so the rest is scalars. The other fields are forward-only caches (`colon*`, `eol*`, `break*`,
 * `endFrom`/`endAt`) or what the walk found (`openers`, `closers`, `dead`, `textUntil`, `shaped`), which stay. A new
 * block-state field joins this list.
 */
interface OuterState {
  leaf: number;
  fenceChar: number;
  fenceLen: number;
  htmlType: number;
  last: number;
  mode: number;
  blankBefore: boolean;
  suspicious: boolean;
  content: number;
  next: number;
  lineStart: number;
  lineEnd: number;
  openerFrom: number;
  headerFrom: number;
  headerTo: number;
  tableRefused: boolean;
}

/** One lexed string's walk: the state after the last line read, and the callouts it found. */
class Walk {
  private widths: number[] = [];
  /** The indexes of the quotes in `widths`, increasing. */
  private quotes: number[] = [];
  /** The innermost container is an item whose first line was blank and which holds nothing yet. */
  private emptyItem = false;
  private leaf = NONE;
  private fenceChar = 0;
  private fenceLen = 0;
  private htmlType = 0;
  private last = K_BLANK;
  private mode = DETERMINED;
  private blankBefore = true;
  private suspicious = false;
  /** Where the paragraph text of the line just read starts. */
  private content = -1;

  /** The next line to read, and the last line read with where an opener may stand on it (-1: nowhere). */
  private next = 0;
  private lineStart = 0;
  private lineEnd = -1;
  private openerFrom = -1;
  private readonly openers: number[] = [];
  private readonly closers: number[] = [];
  private dead = false;
  /** Every opener before this index is text: it stands in the body of a callout that has no closer. */
  private textUntil = -1;
  /** The opener-shaped `:::` the last body stopped at (-1: none). */
  private shaped = -1;
  /** The last `:::` the finder returned, searching from `colonFrom` (-2: none asked). */
  private colon = -2;
  private colonFrom = 0;
  private eolFrom = -1;
  private eol = -1;
  /**
   * Per HTML type 1 to 5: the next end marker at or after `endFrom` (-1: none). Searched again only behind `endFrom` or
   * past the marker: the outer lines and the bodies each ask forward, and the outer lines resume behind a body only at
   * its opener's line.
   */
  private readonly endFrom = [Infinity, Infinity, Infinity, Infinity, Infinity];
  private readonly endAt = [-1, -1, -1, -1, -1];
  /** The last paragraph line, a possible table header, and whether its paragraph already refused one. */
  private headerFrom = -1;
  private headerTo = -1;
  private tableRefused = false;
  /** The line end `breakFrom` was last asked about, and its answer. */
  private breakLe = -1;
  private breakStart = -1;

  constructor(readonly text: string) {
    walks++;
  }

  /** The closer of an opener at `open` whose type ends at `typeEnd`, or -1. */
  closeAt(open: number, typeEnd: number, start: number, find: ColonFinder, opener: OpenerTest): number {
    let lo = 0;
    let hi = this.openers.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.openers[mid] < open) lo = mid + 1;
      else hi = mid;
    }
    if (lo < this.openers.length && this.openers[lo] === open) {
      hits++;
      return this.closers[lo];
    }
    if (this.dead || open < this.lineStart || open < this.textUntil) {
      hits++;
      return -1;
    }
    while (open > this.lineEnd) {
      if (this.next > this.text.length) return -1;
      this.readOuterLine();
    }
    if (this.openerFrom === -1 || open < this.openerFrom) return -1;
    const outer = this.save();
    const close = this.body(typeEnd, start, find, opener);
    this.openers.push(open);
    this.closers.push(close);
    if (close === -1) {
      if (this.shaped === -1) this.dead = true;
      else {
        this.restore(outer);
        this.textUntil = this.shaped;
      }
      return -1;
    }
    this.reset();
    this.next = this.lineStart = close + 3;
    this.lineEnd = close + 2;
    this.openerFrom = -1;
    return close;
  }

  private readOuterLine(): void {
    const ls = this.next;
    const le = this.lineEndOf(ls);
    const line = this.line(ls, le, false);
    this.lineStart = ls;
    this.lineEnd = le;
    this.next = le + 1;
    const top = line === TEXT && this.mode === DETERMINED && this.widths.length === 0 && this.leaf === PARA;
    this.openerFrom = top ? this.content : -1;
  }

  /** The outer lines' state at an opener's line, where no container is open. */
  private save(): OuterState {
    const { leaf, fenceChar, fenceLen, htmlType, last, mode, blankBefore, suspicious, content } = this;
    const { next, lineStart, lineEnd, openerFrom, headerFrom, headerTo, tableRefused } = this;
    return { leaf, fenceChar, fenceLen, htmlType, last, mode, blankBefore, suspicious, content, next, lineStart,
      lineEnd, openerFrom, headerFrom, headerTo, tableRefused };
  }

  private restore(s: OuterState): void {
    steps += this.widths.length;
    this.widths = [];
    this.quotes = [];
    this.emptyItem = false;
    Object.assign(this, s);
  }

  /**
   * A callout body whose type ends at `typeEnd`, read as its own document: the index of its closing `:::`, or -1, with
   * `shaped` the `:::` it stopped at when that one is shaped like an opener. The first `:::` at least two characters
   * after the type (one whitespace, one character of body) on a line that is not code decides.
   */
  private body(typeEnd: number, start: number, find: ColonFinder, opener: OpenerTest): number {
    const t = this.text;
    const n = t.length;
    SPACE_RUN.lastIndex = typeEnd;
    const run = SPACE_RUN.exec(t)![0];
    let openerLine = !run.includes('\n');
    this.shaped = -1;
    this.reset();
    for (let ls = typeEnd + run.length; ; ) {
      const le = this.lineEndOf(ls);
      if (this.line(ls, le, openerLine) === TEXT) {
        const c = this.colonAt(Math.max(ls, typeEnd + 2), find, start);
        if (c !== -1 && c < le) {
          if (!opener(t, c)) return c;
          this.shaped = c;
          return -1;
        }
      }
      openerLine = false;
      if (le >= n) break;
      ls = le + 1;
    }
    return -1;
  }

  /** The end of the line holding `ls`: found once per line, as the rest of a closer's line is read again. */
  private lineEndOf(ls: number): number {
    if (ls < this.eolFrom || ls > this.eol) {
      let le = this.text.indexOf('\n', ls);
      if (le === -1) le = this.text.length;
      read += le - ls;
      this.eolFrom = ls;
      this.eol = le;
    }
    return this.eol;
  }

  private colonAt(from: number, find: ColonFinder, start: number): number {
    if (this.colon === -2 || from < this.colonFrom || (this.colon !== -1 && this.colon < from)) {
      this.colon = find(this.text, from, start);
      this.colonFrom = from;
    }
    return this.colon;
  }

  private reset(): void {
    steps += this.widths.length;
    this.widths = [];
    this.quotes = [];
    this.emptyItem = false;
    this.leaf = NONE;
    this.last = K_BLANK;
    this.mode = DETERMINED;
    this.blankBefore = true;
    this.suspicious = false;
  }

  private truncate(depth: number): void {
    steps += this.widths.length - depth;
    this.widths.length = depth;
    while (this.quotes.length > 0 && this.quotes[this.quotes.length - 1] >= depth) this.quotes.pop();
    this.emptyItem = false;
  }

  private push(width: number): void {
    steps++;
    if (width === QUOTE) this.quotes.push(this.widths.length);
    this.widths.push(width);
    this.emptyItem = false;
  }

  /** From here on no line holds an opener or a closer, until `line` resyncs. */
  private undetermine(ls: number): number {
    this.suspicious =
      this.leaf === FENCE || (this.leaf === HTML && this.htmlType <= 5) || at(SUSPICIOUS, this.text, ls);
    this.mode = UNDETERMINED;
    this.blankBefore = false;
    hidden++;
    return HIDDEN;
  }

  /** Reads the line `[ls, le)`; `openerLine`: the rest of a callout opener's line, paragraph text. */
  private line(ls: number, le: number, openerLine: boolean): number {
    const t = this.text;
    let p = ls;
    while (p < le && (t.charCodeAt(p) === SPACE || t.charCodeAt(p) === TAB)) p++;
    read += p - ls + 1;
    const blank = p === le;
    if (this.mode === UNDETERMINED) {
      if (blank) {
        this.blankBefore = true;
        return HIDDEN;
      }
      if (!this.blankBefore || p !== ls || this.suspicious) {
        this.suspicious ||= at(SUSPICIOUS, t, ls);
        this.blankBefore = false;
        hidden++;
        return HIDDEN;
      }
      // A line at column 0 after a blank line: every quote ended at the blank line and every item before this line.
      this.reset();
    }
    if (this.mode === LAZY) {
      if (blank) {
        this.mode = UNDETERMINED;
        this.suspicious = false;
        this.blankBefore = true;
        hidden++;
        return HIDDEN;
      }
      if (this.plain(p, le)) return TEXT;
      // At column 0, a block that ends a paragraph and that no quote marker continues ends every container.
      if (p !== ls || t.charCodeAt(p) === GT || !this.interrupts(p, le)) return this.undetermine(ls);
      this.reset();
    }
    if (blank) return this.blankLine(0, ls, le);
    if (openerLine) {
      this.blankBefore = false;
      this.tableRefused = false;
      return this.paragraph(p, le);
    }

    // The containers the line continues.
    let q = ls;
    let col = 0;
    let tab = false;
    let ind = 0;
    for (; q < le; q++) {
      const c = t.charCodeAt(q);
      if (c === SPACE) col++;
      else if (c === TAB) {
        col += 4 - (col % 4);
        tab = true;
      } else break;
    }
    ind = col;
    const depth = this.widths.length;
    let matched = 0;
    let quoted = false;
    for (; matched < depth && q < le; matched++) {
      const w = this.widths[matched];
      if (w === QUOTE) {
        if (ind > 3 || t.charCodeAt(q) !== GT) break;
        quoted = true;
        q++;
        if (t.charCodeAt(q) === SPACE) q++;
        const s = q;
        while (q < le && (t.charCodeAt(q) === SPACE || t.charCodeAt(q) === TAB)) {
          if (t.charCodeAt(q) === TAB) tab = true;
          q++;
        }
        ind = q - s;
      } else {
        if (ind < w) break;
        ind -= w;
      }
      steps++;
    }
    if (q >= le) return this.blankLine(matched, ls, le);
    if (tab && quoted) return this.undetermine(ls);

    if (matched < depth) {
      // The line ends the containers it does not reach where marked's list and quote rules both end them: after a
      // blank line, where no paragraph is open to continue, or at a block a paragraph cannot hold lazily. A quote it
      // does not reach continues only a paragraph (marked: `quoteEnd`, `endsInParagraph`).
      const ends =
        this.blankBefore ||
        (this.leaf !== PARA && this.widths[matched] === QUOTE) ||
        this.leaf === FENCE ||
        this.leaf === ICODE ||
        this.last === K_HTML_START ||
        (this.leaf === NONE &&
          (this.last === K_BLANK || this.last === K_FENCE_CLOSE || this.last === K_HEADING || this.last === K_HR)) ||
        (ind < 4 && this.interrupts(q, le));
      if (!ends) {
        // a table row continues as a paragraph does (marked's table rows end only at a blank line or a block start)
        if ((this.leaf !== PARA && this.leaf !== TABLE) || (ind < 4 && !this.plain(q, le))) return this.undetermine(ls);
        // A lazy line: paragraph or table text, in containers marked's list rule may read otherwise.
        this.mode = LAZY;
        this.blankBefore = false;
        return TEXT;
      }
      this.truncate(matched);
      this.leaf = NONE;
    }
    return this.blocks(q, le, ind, tab, quoted, ls);
  }

  /** A line blank from the container at `from` on: it ends every quote from there, and a paragraph or table. */
  private blankLine(from: number, ls: number, le: number): number {
    let quote = this.quotes.length;
    while (quote > 0 && this.quotes[quote - 1] >= from) quote--;
    if (quote < this.quotes.length) {
      this.truncate(this.quotes[quote]);
      this.leaf = NONE;
    } else if (this.emptyItem) {
      // marked: an item begins with at most one blank line
      this.truncate(this.widths.length - 1);
      this.leaf = NONE;
    } else if (this.leaf === PARA || (this.leaf === HTML && this.htmlType >= 6)) {
      this.leaf = NONE;
    } else if (this.leaf === TABLE) {
      // marked's table rows end only at a line of spaces
      if (this.text.slice(ls, le).includes('\t')) return this.undetermine(ls);
      this.leaf = NONE;
    }
    if (this.leaf === NONE) this.last = K_BLANK;
    this.blankBefore = from === 0;
    steps++;
    return this.leaf === FENCE || this.leaf === ICODE ? HIDDEN : TEXT;
  }

  /** The rest of a line from `q`, `ind` columns in from its innermost container, all its containers matched. */
  private blocks(q: number, le: number, ind: number, tab: boolean, quoted: boolean, ls: number): number {
    const t = this.text;
    this.blankBefore = false;
    this.emptyItem = false;
    for (;;) {
      steps++;
      if (this.leaf === FENCE) {
        if (ind <= 3 && this.closesFence(q, le)) {
          this.leaf = NONE;
          this.last = K_FENCE_CLOSE;
        } else this.last = K_FENCE;
        return HIDDEN;
      }
      if (this.leaf === ICODE) {
        if (ind >= 4) return HIDDEN;
        this.leaf = NONE;
      } else if (this.leaf === HTML) {
        if (this.htmlType <= 5 && this.htmlEnds(this.htmlType, q, le)) this.leaf = NONE;
        this.last = K_OTHER;
        return TEXT;
      } else if (this.leaf === TABLE) {
        if (!this.endsTable(q, le, ind)) return TEXT;
        // a list marker ends a table row but not a paragraph, and marked may have refused the table
        if (ind < 4 && at(LIST_MARKER, t, q)) return this.undetermine(ls);
        this.leaf = NONE;
      }
      const para = this.leaf === PARA;
      if (ind >= 4) {
        if (para) return this.paragraph(q, le);
        this.leaf = ICODE;
        this.last = K_OTHER;
        return HIDDEN;
      }
      FENCE_OPEN.lastIndex = q;
      const fence = FENCE_OPEN.exec(t);
      if (fence !== null) {
        this.leaf = FENCE;
        this.fenceChar = t.charCodeAt(q);
        this.fenceLen = fence[0].length;
        this.last = K_FENCE;
        return HIDDEN;
      }
      if (para && at(SETEXT, t, q)) {
        this.leaf = NONE;
        this.last = K_OTHER;
        return TEXT;
      }
      const heading = at(HEADING, t, q);
      if (heading || this.isBreak(q, le)) {
        this.leaf = NONE;
        this.last = heading ? K_HEADING : K_HR;
        return TEXT;
      }
      const c = t.charCodeAt(q);
      if (c === GT) {
        if (tab) return this.undetermine(ls);
        quoted = true;
        this.push(QUOTE);
        this.leaf = NONE;
        q++;
        if (t.charCodeAt(q) === SPACE) q++;
        const s = q;
        while (q < le && (t.charCodeAt(q) === SPACE || t.charCodeAt(q) === TAB)) {
          if (t.charCodeAt(q) === TAB) tab = true;
          q++;
        }
        if (q >= le) {
          this.last = K_BLANK;
          return TEXT;
        }
        if (tab) return this.undetermine(ls);
        ind = q - s;
        continue;
      }
      LIST_MARKER.lastIndex = q;
      const marker = LIST_MARKER.exec(t);
      // a line a paragraph holds that would start a block of its own once a table interrupt ends the paragraph
      let block = marker !== null;
      if (marker !== null && (!para || at(LIST_INTERRUPT_MARKER, t, q))) {
        // marked expands a tab after the marker from the marker's column in the text its container is lexed as
        const width = ind + marker[0].length;
        let r = q + marker[0].length;
        let cols = width;
        for (; r < le; r++) {
          const d = t.charCodeAt(r);
          if (d === SPACE) cols++;
          else if (d === TAB && !quoted) cols += 4 - (cols % 4);
          else if (d === TAB) return this.undetermine(ls);
          else break;
        }
        this.leaf = NONE;
        if (r >= le) {
          this.push(width + 1);
          this.emptyItem = true;
          this.last = K_BLANK;
          return TEXT;
        }
        // marked: past four columns, the item's content is indented code one column after the marker
        const pad = cols - width > 4 ? 1 : cols - width;
        this.push(width + pad);
        ind = cols - width - pad;
        tab ||= cols - width !== r - q - marker[0].length;
        q = r;
        continue;
      }
      if (c === LT) {
        const type = this.htmlOpen(q, para);
        block ||= para && type === 0 && this.htmlOpen(q, false) !== 0;
        if (type !== 0) {
          this.htmlType = type;
          this.last = type <= 6 ? K_HTML_START : K_OTHER;
          // the end marker may not reuse the opener's own characters (`<!-->` and `<?>` end at once)
          const from = type === 1 ? HTML_OPEN[0].lastIndex : q + [0, 2, 1, 3, 9][type - 1];
          this.leaf = type <= 5 && this.htmlEnds(type, from, le) ? NONE : HTML;
          return TEXT;
        }
      }
      if (para && at(TABLE_DELIMITER_ROW, t, q)) {
        // marked's table tokenizer: as many header cells as delimiter cells, and a paragraph that starts at a refused
        // header holds no table (`rejectedTable`); a list item's lines are read without that rule
        const table = this.cells(this.headerFrom, this.headerTo) === this.cells(q, le);
        if (table && !this.tableRefused) {
          this.leaf = TABLE;
          this.last = K_OTHER;
          return TEXT;
        }
        if (table && this.widths.some((w) => w !== QUOTE)) return this.undetermine(ls);
        this.tableRefused ||= !table;
      }
      if (!para) this.tableRefused = false;
      // marked ends a paragraph before a table's header line, which then starts whatever block it starts
      else if (block && this.delimiterNext(le)) return this.undetermine(ls);
      return this.paragraph(q, le);
    }
  }

  /**
   * Whether the line after the one ending at `le` may be a table delimiter row in any containers: only spaces, tabs,
   * quote markers, `-`, `:` and `|`, with a `-` and a `:` or `|`.
   */
  private delimiterNext(le: number): boolean {
    const t = this.text;
    let dash = false;
    let bar = false;
    let i = le + 1;
    for (; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c === DASH) dash = true;
      else if (c === PIPE || c === COLON) bar = true;
      else if (c !== SPACE && c !== TAB && c !== GT) break;
    }
    read += i - le;
    return dash && bar && (i === t.length || t.charCodeAt(i) === NEWLINE);
  }

  private paragraph(q: number, le: number): number {
    this.leaf = PARA;
    this.last = K_PARA;
    this.content = q;
    this.headerFrom = q;
    this.headerTo = le;
    return TEXT;
  }

  /** Whether a thematic break starts at `q` on the line ending at `le`: `HR`, tested only where it may match. */
  private isBreak(q: number, le: number): boolean {
    if (this.breakLe !== le) {
      this.breakLe = le;
      this.breakStart = breakFrom(this.text, le);
    }
    if (breakGuard && q < this.breakStart) return false;
    ruleRead += le - q;
    return at(HR, this.text, q);
  }

  /** A block that ends a paragraph a lazy line would continue: marked's list and quote rules end it here too. */
  private interrupts(q: number, le: number): boolean {
    const t = this.text;
    return (
      at(FENCE_OPEN, t, q) ||
      at(HEADING, t, q) ||
      this.isBreak(q, le) ||
      at(LIST_MARKER, t, q) ||
      t.charCodeAt(q) === GT ||
      (t.charCodeAt(q) === LT && this.htmlOpen(q, true) !== 0)
    );
  }

  /** Paragraph text whatever its containers: no block starts on it and no table delimiter row (`listTextInterrupt`). */
  private plain(q: number, le: number): boolean {
    const t = this.text;
    if (at(LIST_TEXT_INTERRUPT, t, q) || at(TABLE_DELIMITER_ROW, t, q)) return false;
    for (let i = q; i < le; i++) if (t.charCodeAt(i) === PIPE) return false;
    return true;
  }

  private closesFence(q: number, le: number): boolean {
    const t = this.text;
    let r = q;
    while (r < le && t.charCodeAt(r) === this.fenceChar) r++;
    if (r - q < this.fenceLen) return false;
    while (r < le && (t.charCodeAt(r) === SPACE || t.charCodeAt(r) === TAB)) r++;
    return r === le;
  }

  /** marked's table rows end at a thematic break, a heading, a quote, code, a fence, a list item or an HTML block. */
  private endsTable(q: number, le: number, ind: number): boolean {
    const t = this.text;
    if (ind >= 4) return true;
    return (
      this.isBreak(q, le) ||
      at(HEADING, t, q) ||
      t.charCodeAt(q) === GT ||
      at(FENCE_OPEN, t, q) ||
      at(LIST_MARKER, t, q) ||
      (t.charCodeAt(q) === LT && this.htmlOpen(q, true) !== 0)
    );
  }

  /** The HTML block type (1 to 7) opening at `q`, or 0; `interrupt`: as it would end a paragraph (1 to 6). */
  private htmlOpen(q: number, interrupt: boolean): number {
    const t = this.text;
    for (let type = 1; type <= (interrupt ? 6 : 7); type++) {
      if (at(interrupt && type === 6 ? HTML_INTERRUPT_6 : HTML_OPEN[type - 1], t, q)) return type;
    }
    return 0;
  }

  /** Whether `[from, le)` holds the end marker of an HTML block of type 1 to 5. */
  private htmlEnds(type: number, from: number, le: number): boolean {
    const i = type - 1;
    if (from < this.endFrom[i] || (this.endAt[i] !== -1 && this.endAt[i] < from)) {
      const found = htmlEnd(type, this.text, from);
      this.endAt[i] = found === undefined ? -1 : found.at;
      this.endFrom[i] = from;
      read += (found === undefined ? this.text.length : found.end) - from;
    }
    return this.endAt[i] !== -1 && this.endAt[i] < le;
  }

  /** The cells of a table row as marked's `splitCells` counts them: unescaped pipes, less an empty first or last. */
  private cells(from: number, to: number): number {
    const t = this.text;
    read += to - from;
    let cells = 1;
    let first = -1;
    let last = -1;
    let content = false;
    for (let i = from; i < to; i++) {
      const c = t.charCodeAt(i);
      if (c === PIPE) {
        let slashes = 0;
        while (i - slashes - 1 >= from && t.charCodeAt(i - slashes - 1) === 92) slashes++;
        if (slashes % 2 === 0) {
          if (first === -1) first = content ? 1 : 0;
          cells++;
          content = false;
          last = i;
          continue;
        }
      }
      if (c !== SPACE && c !== TAB && c !== 13) content = true;
    }
    if (first === -1) return content ? 1 : 0;
    if (first === 0) cells--;
    if (!content && last !== -1) cells--;
    return cells;
  }
}

/** Per lexed string (a key its reader keeps for it): the whole string, and its walk once a question needs it. */
const lexed = new WeakMap<object, { text: string; walk?: Walk }>();

/**
 * Records `text` as the string lexed under `key`, unless a string at least as long is recorded (as code-spans.ts's
 * `noteLexedText`, from the same place: pass-keys.ts's `spanKey`).
 */
export function noteWalkText(key: object, text: string): void {
  const known = lexed.get(key);
  if (known === undefined || known.text.length < text.length) lexed.set(key, { text });
}

/**
 * The index in `src` of the closing `:::` of a callout opener at `open` whose type ends at `typeEnd`, or -1 where no
 * opener may stand or it has no closer. `src` is a suffix of the string lexed under `key`; without a key, `src` is read
 * as a whole string and nothing is kept. `find` searches the whole string for the next `:::` outside a code span, and
 * `opener` tells whether one it found is shaped like an opener.
 */
export function calloutCloseAt(
  key: object | undefined,
  src: string,
  open: number,
  typeEnd: number,
  find: ColonFinder,
  opener: OpenerTest,
): number {
  let entry = key === undefined ? undefined : lexed.get(key);
  if (entry === undefined || entry.text.length < src.length) {
    entry = { text: src };
    if (key !== undefined) lexed.set(key, entry);
  }
  const walk = (entry.walk ??= new Walk(entry.text));
  const offset = entry.text.length - src.length;
  const close = walk.closeAt(offset + open, offset + typeEnd, offset, find, opener);
  return close === -1 ? -1 : close - offset;
}
