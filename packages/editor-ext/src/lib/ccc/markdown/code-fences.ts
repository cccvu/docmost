/**
 * CCC #1781 — where a callout may open and where it closes, read by one forward line walk per lexed string that
 * follows marked's block structure, so a `:::` in fenced or indented code, at any container depth, closes nothing.
 * Fork-owned; callout-close.ts asks it for block-starts.ts's cuts and for the callout tokenizer, so the two agree.
 *
 * The walk (`Walk`) reads each line once, in order, as far as a question needs: blockquotes and list items (an item's
 * content column relative to its container's, `10. ` is 4; tabs to stops of 4), paragraphs, fenced and indented code,
 * HTML blocks of types 1 to 7, headings, thematic breaks and tables (rules: block-rules.ts). A callout's body is read
 * as the document marked renders: from the first non-space character after the type, the rest of the opener's line
 * as paragraph text; its closer is the first `:::` outside a code span on a line that is not code (`closerFrom`,
 * callout-close.ts), and the rest of the closer's line starts a fresh line. An opener counts only where it is asked
 * about (block-starts.ts's scans and the tokenizer ask about every candidate marked reaches, in order, before marked
 * lexes past it), and only on a paragraph line outside every container.
 *
 * Fail safe: where marked and this walk could read a line differently (a lazy line in a container, a tab after a quote
 * or list marker, a line after a block that marked's list and quote rules end differently), the walk is undetermined:
 * no line there holds an opener or a closer, until a line at column 0 after a blank line, with no line since that
 * could open a fence or a raw HTML block. A callout with no closer leaves every later opener in its string text
 * (`dead`), so the walk reads a string at most once.
 */
import {
  FENCE_OPEN,
  HEADING,
  HR,
  HTML_END,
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
const GT = 62;
const LT = 60;
const PIPE = 124;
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
/** A callout's whitespace after its type, which upstream's closer rule's `\s+` takes whole before backtracking. */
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
/**
 * @internal Test-only: counts since load, reported by block-starts.ts's `blockStartCounts()`. `fenceRead`: the
 * characters of the lines the walks read; `fenceSteps`: their container steps (matched, opened, closed) and block
 * decisions; `fenceWalks`: walks made; `fenceMemoHits`: questions answered from what a walk already read;
 * `fenceUndetermined`: lines read while undetermined.
 */
export const codeFenceCounts = () => ({
  fenceRead: read,
  fenceSteps: steps,
  fenceWalks: walks,
  fenceMemoHits: hits,
  fenceUndetermined: hidden,
});

/** The first `:::` outside a code span at or after `from` in `text`, or -1. */
export type ColonFinder = (text: string, from: number) => number;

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
  /** The last `:::` the finder returned, searching from `colonFrom` (-2: none asked). */
  private colon = -2;
  private colonFrom = 0;
  private eolFrom = -1;
  private eol = -1;
  /** Per HTML type 1 to 5: the next end marker at or after `endFrom` (-1: none), searched only forward. */
  private readonly endFrom = [Infinity, Infinity, Infinity, Infinity, Infinity];
  private readonly endAt = [-1, -1, -1, -1, -1];
  /** The last paragraph line, a possible table header, and whether its paragraph already refused one. */
  private headerFrom = -1;
  private headerTo = -1;
  private tableRefused = false;

  constructor(readonly text: string) {
    walks++;
  }

  /** The closer of an opener at `open` whose type ends at `typeEnd`, or -1. */
  closeAt(open: number, typeEnd: number, find: ColonFinder): number {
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
    if (this.dead || open < this.lineStart) {
      hits++;
      return -1;
    }
    while (open > this.lineEnd) {
      if (this.next > this.text.length) return -1;
      this.readOuterLine();
    }
    if (this.openerFrom === -1 || open < this.openerFrom) return -1;
    const close = this.body(typeEnd, find);
    this.openers.push(open);
    this.closers.push(close);
    if (close === -1) {
      this.dead = true;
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

  /**
   * A callout body whose type ends at `typeEnd`, read as its own document: the index of its closing `:::`, or -1. As
   * upstream's rule `^:::([a-zA-Z0-9]+)\s+([\s\S]+?):::`, the closer is at least one character past the whitespace
   * run, or right at its end when the run is two or more long (one whitespace and one character of body).
   */
  private body(typeEnd: number, find: ColonFinder): number {
    const t = this.text;
    const n = t.length;
    SPACE_RUN.lastIndex = typeEnd;
    const run = SPACE_RUN.exec(t)![0];
    const space = run.length;
    const start = typeEnd + space;
    let openerLine = !run.includes('\n');
    this.reset();
    for (let ls = start; ; ) {
      const le = this.lineEndOf(ls);
      if (this.line(ls, le, openerLine) === TEXT) {
        const c = this.colonAt(Math.max(ls, start + 1), find);
        if (c !== -1 && c < le) return c;
      }
      openerLine = false;
      if (le >= n) break;
      ls = le + 1;
    }
    return space >= 2 && t.startsWith(':::', start) ? start : -1;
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

  private colonAt(from: number, find: ColonFinder): number {
    if (this.colon === -2 || from < this.colonFrom || (this.colon !== -1 && this.colon < from)) {
      this.colon = find(this.text, from);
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
      if (p !== ls || t.charCodeAt(p) === GT || !this.interrupts(p)) return this.undetermine(ls);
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
        (ind < 4 && this.interrupts(q));
      if (!ends) {
        if (this.leaf !== PARA || (ind < 4 && !this.plain(q, le))) return this.undetermine(ls);
        // A lazy line: paragraph text, in containers marked's list rule may read otherwise.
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
        if (!this.endsTable(q, ind)) return TEXT;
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
      if (at(HEADING, t, q) || at(HR, t, q)) {
        this.leaf = NONE;
        this.last = at(HR, t, q) ? K_HR : K_HEADING;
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
      return this.paragraph(q, le);
    }
  }

  private paragraph(q: number, le: number): number {
    this.leaf = PARA;
    this.last = K_PARA;
    this.content = q;
    this.headerFrom = q;
    this.headerTo = le;
    return TEXT;
  }

  /** A block that ends a paragraph a lazy line would continue: marked's list and quote rules end it here too. */
  private interrupts(q: number): boolean {
    const t = this.text;
    return (
      at(FENCE_OPEN, t, q) ||
      at(HEADING, t, q) ||
      at(HR, t, q) ||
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
  private endsTable(q: number, ind: number): boolean {
    const t = this.text;
    if (ind >= 4) return true;
    return (
      at(HR, t, q) ||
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
      const end = HTML_END[i];
      end.lastIndex = from;
      const found = end.exec(this.text);
      this.endAt[i] = found === null ? -1 : found.index;
      this.endFrom[i] = from;
      read += (found === null ? this.text.length : end.lastIndex) - from;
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
 * as a whole string and nothing is kept. `find` searches the whole string for the next `:::` outside a code span.
 */
export function calloutCloseAt(
  key: object | undefined,
  src: string,
  open: number,
  typeEnd: number,
  find: ColonFinder,
): number {
  let entry = key === undefined ? undefined : lexed.get(key);
  if (entry === undefined || entry.text.length < src.length) {
    entry = { text: src };
    if (key !== undefined) lexed.set(key, entry);
  }
  const walk = (entry.walk ??= new Walk(entry.text));
  const offset = entry.text.length - src.length;
  const close = walk.closeAt(offset + open, offset + typeEnd, find);
  return close === -1 ? -1 : close - offset;
}
