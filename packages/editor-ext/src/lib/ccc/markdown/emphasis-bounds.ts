/**
 * marked's emphasis (`*`, `_`) and strikethrough (`~`) tokenizers return no token without scanning when marked's own
 * would find no closer; otherwise marked's own decides. Fork-owned; carried by `blockStartBounds` (block-starts.ts).
 *
 * For each opener, marked runs its closer regex over the rest of the masked text, so many openers with no closer read
 * the text once per opener. That regex matches a delimiter run with only the character before it and looks ahead only
 * from the run's end, so a run's kind (closes, opens, both, neither) and length are the same from every opener before
 * it, and marked's loop only sums run lengths. Per masked string, the runs are read once with marked's own regex; per
 * variant (for emphasis, the length of the opener's whole run mod 3; for strikethrough, the opener's exact length)
 * prefix sums and suffix minima then decide.
 * The emphasis regex's first branch is the one exception: right after the opener, `__…*…__` (or `**…_…**`) hides
 * its single run, checked per opener. A match that reads otherwise leaves every opener of that string to marked.
 * marked decides a string's first few openers itself, and the tables of nested calls are held so that they total at
 * most twice the longest string (`hold`), so the bound adds at most a constant factor to marked's time and memory.
 * marked's opener regex reads the rest of the opener's run, so within an inline call one match serves the whole run
 * (`openerAt`).
 */
import type { TokenizerObject } from 'marked';
import { inlineCallFrames } from './lexer-calls';

const NONE = 0;
const CLOSES = 1;
const OPENS = 2;
const BOTH = 3;
const INF = 0x7fffffff;

/** The delimiter, and for emphasis the other one, whose pairs hide a single run (`__…*…__`, `**…_…**`). */
const STAR = { char: '*', partner: '_', slot: 0 } as const;
const UNDERSCORE = { char: '_', partner: '*', slot: 1 } as const;
const TILDE = { char: '~', partner: undefined, slot: 2 } as const;
type Delimiter = typeof STAR | typeof UNDERSCORE | typeof TILDE;

/** The delimiter runs of one masked string, in order. */
interface Runs {
  start: Int32Array;
  /** Where the code point before the run starts: marked's match of the run starts there (-1: none). */
  before: Int32Array;
  kind: Uint8Array;
  length: Int32Array;
  count: number;
  /** A match did not read as one whole run with the character before it: this string is left to marked. */
  unknown: boolean;
  /** Per variant: `prefix[j]` sums runs `< j`; `min[j]` is the least `prefix[k + 1]` over runs `k >= j` that close. */
  sums: { prefix: Int32Array; min: Int32Array }[];
}

/** What one masked string holds once its runs are read. */
interface Tables {
  runs: (Runs | undefined)[];
  /** Positions of every `*` and `_`, for the hidden-run check. */
  specials?: Int32Array;
  /** Typed-array cells held. */
  cells: number;
}

/** One masked string: the one an inline call reads (or, with no call frames, the one a run of calls reads). */
interface Entry {
  masked: string;
  /** Openers of this string left to marked so far; its runs are read only past `MARKED_DECIDES_FIRST`. */
  deferred: number;
  tables?: Tables;
  /** Live while `chain[depth] === key`, for the chain `entryOf` returns with it. */
  key: object;
  depth: number;
}

/** Per lexer. */
interface LexerState {
  /** With no call frames: the masked strings of the inline calls in progress, longest first. */
  sorted: Entry[];
  /** The entries holding tables, outermost first, each at most half as long as the one before it. */
  held: Entry[];
  cells: number;
}

/**
 * @internal The openers of each masked string marked decides before its runs are read: a string with a few openers
 * never builds tables, and building them costs no more than marked's own scans from those openers did.
 */
export const MARKED_DECIDES_FIRST = 4;

/** @internal Test-only: the masked characters read to build runs, and the openers refused, since load. */
let readChars = 0;
let refused = 0;
export const emphasisReadChars = (): number => readChars;
export const emphasisRefusals = (): number => refused;
/** @internal Test-only: the most table cells one lexer held at once since `resetEmphasisPeakCells()`. */
let peakCells = 0;
export const emphasisPeakCells = (): number => peakCells;
export const resetEmphasisPeakCells = (): void => {
  peakCells = 0;
};

function addCells(state: LexerState, tables: Tables, cells: number) {
  tables.cells += cells;
  state.cells += cells;
  if (state.cells > peakCells) peakCells = state.cells;
}

function release(state: LexerState, entry: Entry) {
  state.cells -= entry.tables?.cells ?? 0;
  entry.tables = undefined;
}

const stickies = new WeakMap<RegExp, RegExp>();
function sticky(closer: RegExp): RegExp {
  let re = stickies.get(closer);
  if (re === undefined) {
    re = new RegExp(closer.source, closer.flags.replace('g', '') + 'y');
    stickies.set(closer, re);
  }
  return re;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

function readRuns(masked: string, d: Delimiter, closer: RegExp): Runs {
  const re = sticky(closer);
  const start: number[] = [];
  const before: number[] = [];
  const kind: number[] = [];
  const length: number[] = [];
  let unknown = false;
  readChars += masked.length;
  for (let i = masked.indexOf(d.char); i !== -1; ) {
    let end = i + 1;
    while (end < masked.length && masked[end] === d.char) end++;
    let at = -1;
    if (i > 0) at = i >= 2 && isLow(masked.charCodeAt(i - 1)) && isHigh(masked.charCodeAt(i - 2)) ? i - 2 : i - 1;
    let k = NONE;
    if (at >= 0) {
      re.lastIndex = at;
      const m = re.exec(masked);
      if (m !== null) {
        let g = 1;
        while (g < m.length && m[g] === undefined) g++;
        if (g >= m.length || m[0].length !== end - at || m[g].length !== end - i) unknown = true;
        else k = g <= 2 ? CLOSES : g <= 4 ? OPENS : BOTH;
      }
    }
    start.push(i);
    before.push(at);
    kind.push(k);
    length.push(end - i);
    i = masked.indexOf(d.char, end);
  }
  return {
    start: Int32Array.from(start),
    before: Int32Array.from(before),
    kind: Uint8Array.from(kind),
    length: Int32Array.from(length),
    count: start.length,
    unknown,
    sums: [],
  };
}

/**
 * marked's closer loop as sums, for one variant: emphasis by the length of the opener's whole run mod 3 (a run that
 * both opens and closes is skipped when that length is not a multiple of 3 but the two lengths add up to one);
 * strikethrough by exact opener length (runs of any other length are ignored).
 *
 * Sound against marked's loop over the same closer matches: both add a run that only opens, and both skip a run that
 * opens and closes under rules 9-10 alike. Everywhere else the sums subtract the run, while marked subtracts it, skips
 * it (rules 9-10 for a closer when the opener can close, a closer of an inner span) or stops. So the sums are never
 * above marked's total, and an opener they find no closer for is one marked returns no token for.
 */
function sumsOf(runs: Runs, d: Delimiter, variant: number) {
  const n = runs.count;
  const prefix = new Int32Array(n + 1);
  const closes = new Uint8Array(n);
  for (let j = 0; j < n; j++) {
    const len = runs.length[j];
    const k = runs.kind[j];
    let delta = 0;
    if (d === TILDE ? len === variant && k !== NONE : k !== NONE) {
      if (k === OPENS) delta = len;
      else if (!(d !== TILDE && k === BOTH && variant !== 0 && (variant + len) % 3 === 0)) {
        delta = -len;
        closes[j] = 1;
      }
    }
    prefix[j + 1] = prefix[j] + delta;
  }
  const min = new Int32Array(n + 1);
  min[n] = INF;
  for (let j = n - 1; j >= 0; j--) min[j] = closes[j] ? Math.min(prefix[j + 1], min[j + 1]) : min[j + 1];
  return { prefix, min };
}

/** The first index in sorted `a[0..n)` whose value is at least `v`. */
function lowerBound(a: Int32Array, n: number, v: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const states = new WeakMap<object, LexerState>();
type Found = { entry: Entry; chain: readonly object[] };
/** Per `inlineTokens` frame (`lexer-calls.ts`): its masked string's entry. */
const byFrame = new WeakMap<object, Entry>();

/**
 * The entry for `masked` and the chain its liveness is read from, or undefined when `masked` is not the current call's
 * (left to marked). With call frames, one entry per inline call, live exactly as long as the call. Without them, the
 * masked strings in progress, longest first: a nested call's text is shorter than its caller's, so returning to the
 * caller finds its entry again instead of reading its runs anew.
 */
function entryOf(state: LexerState, lexer: object, masked: string): Found | undefined {
  const frames = inlineCallFrames(lexer);
  if (frames !== undefined) {
    const depth = frames.length - 1;
    if (depth < 0) return undefined;
    let entry = byFrame.get(frames[depth]);
    if (entry === undefined) {
      entry = { masked, deferred: 0, key: frames[depth], depth };
      byFrame.set(frames[depth], entry);
    } else if (entry.masked !== masked) {
      return undefined;
    }
    return { entry, chain: frames };
  }
  const stack = state.sorted;
  const top = stack[stack.length - 1];
  if (top !== undefined && top.masked === masked) return { entry: top, chain: stack };
  let lo = 0;
  let hi = stack.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (stack[mid].masked.length > masked.length) lo = mid + 1;
    else hi = mid;
  }
  const same = stack[lo];
  if (same !== undefined && same.masked === masked) {
    // An equal string from another call: keep this one, so the next lookups compare by identity, not by characters.
    same.masked = masked;
    stack.length = lo + 1;
    return { entry: same, chain: stack };
  }
  stack.length = lo;
  const entry: Entry = { masked, deferred: 0, key: {}, depth: lo };
  entry.key = entry;
  stack.push(entry);
  return { entry, chain: stack };
}

/**
 * Gives `entry` tables to fill. Entries of calls that have ended are released first. Then, if the nearest entry still
 * holding tables (an enclosing call's) is less than twice as long, it is released: what the held tables cover halves
 * from one to the next, so they total at most twice the longest string, at any nesting depth. A released entry reads
 * its runs again if marked asks it about another opener; that costs at most twice the nested call that released it.
 */
function hold(state: LexerState, entry: Entry, chain: readonly object[]): Tables {
  const held = state.held;
  for (let top = held.at(-1); top !== undefined; top = held.at(-1)) {
    if (top.depth < entry.depth && chain[top.depth] === top.key) break;
    release(state, top);
    held.pop();
  }
  const outer = held.at(-1);
  if (outer !== undefined && outer.masked.length < 2 * entry.masked.length) {
    release(state, outer);
    held.pop();
  }
  held.push(entry);
  return (entry.tables = { runs: [], cells: 0 });
}

/**
 * The single run marked's closer regex hides from `at` with its first branch, `PP…D…PP` (P the partner, D the
 * delimiter), or -1.
 */
function hidesFirstRun(state: LexerState, entry: Entry, tables: Tables, d: Delimiter, at: number): number {
  const m = entry.masked;
  if (tables.specials === undefined) {
    const found: number[] = [];
    for (let i = 0; i < m.length; i++) {
      const c = m.charCodeAt(i);
      if (c === 42 || c === 95) found.push(i);
    }
    readChars += m.length;
    tables.specials = Int32Array.from(found);
    addCells(state, tables, found.length);
  }
  const sp = tables.specials;
  const k = lowerBound(sp, sp.length, at);
  if (k + 4 >= sp.length) return -1;
  const p = d.partner;
  return m[sp[k]] === p && sp[k + 1] === sp[k] + 1 && m[sp[k + 1]] === p && m[sp[k + 2]] === d.char &&
    m[sp[k + 3]] === p && sp[k + 4] === sp[k + 3] + 1 && m[sp[k + 4]] === p
    ? sp[k + 2]
    : -1;
}

/**
 * Whether marked's closer loop for an opener of `size` delimiters at the start of `src` finds no closer. marked scans
 * `maskedSrc.slice(size - src.length)` with `closer`; false when that cannot be decided here.
 */
function findsNoCloser(
  pedantic: boolean,
  lexer: object,
  src: string,
  maskedSrc: string,
  size: number,
  d: Delimiter,
  closer: unknown,
): boolean {
  if (!(closer instanceof RegExp)) return false;
  if (d === TILDE && size !== 1 && size !== 2) return false;
  let state = states.get(lexer);
  if (state === undefined) states.set(lexer, (state = { sorted: [], held: [], cells: 0 }));
  const found = entryOf(state, lexer, maskedSrc);
  if (found === undefined) return false;
  const { entry, chain } = found;
  let tables = entry.tables;
  if (tables === undefined) {
    if (entry.deferred < MARKED_DECIDES_FIRST) {
      entry.deferred++;
      return false;
    }
    tables = hold(state, entry, chain);
  }
  let runs = tables.runs[d.slot];
  if (runs === undefined) {
    tables.runs[d.slot] = runs = readRuns(maskedSrc, d, closer);
    addCells(state, tables, 4 * runs.count);
  }
  if (runs.unknown) return false;
  const from = Math.max(0, maskedSrc.length + size - src.length);
  let variant = size;
  if (d !== TILDE) {
    // Rules 9-10 read the whole run: marked walks back from the opener over the masked delimiters before it (none
    // when pedantic), which is the run in the table holding the character before the opener.
    const at = maskedSrc.length - src.length;
    let runStart = at;
    if (!pedantic && at > 0 && maskedSrc[at - 1] === d.char) {
      runStart = runs.start[lowerBound(runs.start, runs.count, at) - 1];
    }
    variant = (at - runStart + size) % 3;
  }
  let j = lowerBound(runs.start, runs.count, from);
  // A run at the start of the scanned text has no character before it there, so marked matches none of it.
  if (j < runs.count && runs.start[j] === from) j++;
  else if (j < runs.count && runs.before[j] < from) return false;
  if (d !== TILDE && j < runs.count) {
    const hidden = hidesFirstRun(state, entry, tables, d, from);
    if (hidden !== -1) {
      if (runs.start[j] !== hidden) return false;
      j++;
    }
  }
  let sums = runs.sums[variant];
  if (sums === undefined) {
    runs.sums[variant] = sums = sumsOf(runs, d, variant);
    addCells(state, tables, 2 * (runs.count + 1));
  }
  return sums.min[j] > sums.prefix[j] - size;
}

/** Per `inlineTokens` frame: marked's opener match at the start of a delimiter run, with its run's extent. */
interface RunMatch {
  m: RegExpExecArray;
  /** `src.length` where the match was read, and at the run's end: an opener between them is in the same run. */
  from: number;
  to: number;
  /** Code points the match takes after the run (0 or 1). */
  tail: number;
}
const runMatches = new WeakMap<object, RunMatch>();

/**
 * marked's opener regex `re` from the start of `src`, and the opener's size (code points matched, less one). The regex
 * takes the whole delimiter run, then at most one code point after it, which alone sets its groups; so from a later
 * delimiter of the same run it takes the rest of the run and the same code point, with the same groups. Within an
 * inline call (`src` is a suffix of its string), a match that reads so is kept for the rest of its run, which is read
 * once rather than once per delimiter. With no call frame, every opener runs the regex.
 */
function openerAt(lexer: object, re: RegExp, src: string): { m: RegExpExecArray; size: number } | null {
  const frames = inlineCallFrames(lexer);
  const frame = frames === undefined ? undefined : frames[frames.length - 1];
  if (frame !== undefined) {
    const kept = runMatches.get(frame);
    if (kept !== undefined && src.length < kept.from && src.length > kept.to) {
      return { m: kept.m, size: src.length - kept.to + kept.tail - 1 };
    }
  }
  const m = re.exec(src);
  if (m === null) return null;
  const size = [...m[0]].length - 1;
  if (frame !== undefined && m.index === 0) {
    const c = src[0];
    const text = m[0];
    let run = 0;
    while (run < text.length && text[run] === c) run++;
    const tail = size + 1 - run;
    if (run >= 2 && src[run] !== c && (tail === 0 ? text.length === run : tail === 1)) {
      runMatches.set(frame, { m, from: src.length, to: src.length - run, tail });
    }
  }
  return { m, size };
}

/**
 * `tokenizer` overrides for `marked.use`: undefined refuses the opener as marked would, false leaves it to marked (also
 * when a rule they read is missing or not a regex).
 */
export const emphasisBounds: TokenizerObject = {
  emStrong(src, maskedSrc, prevChar = '') {
    const { inline, other } = this.rules;
    const { emStrongLDelim, punctuation } = inline;
    const alnum = other.unicodeAlphaNumeric;
    if (!(emStrongLDelim instanceof RegExp && punctuation instanceof RegExp && alnum instanceof RegExp)) return false;
    const opener = openerAt(this.lexer, emStrongLDelim, src);
    if (opener === null) return false;
    const { m, size } = opener;
    if (!(m[1] || m[2] || m[3] || m[4]) || (m[4] && prevChar.match(alnum))) return false;
    if ((m[1] || m[3]) && prevChar && !punctuation.exec(prevChar)) return false;
    const star = m[0][0] === '*';
    const closer = star ? inline.emStrongRDelimAst : inline.emStrongRDelimUnd;
    const d = star ? STAR : UNDERSCORE;
    if (!findsNoCloser(!!this.options.pedantic, this.lexer, src, maskedSrc, size, d, closer)) return false;
    refused++;
    return undefined;
  },
  del(src, maskedSrc, prevChar = '') {
    const { inline } = this.rules;
    const { delLDelim, punctuation } = inline;
    if (!(delLDelim instanceof RegExp && punctuation instanceof RegExp)) return false;
    const m = delLDelim.exec(src);
    if (!m) return false;
    if (m[1] && prevChar && !punctuation.exec(prevChar)) return false;
    const size = [...m[0]].length - 1;
    const pedantic = !!this.options.pedantic;
    if (!findsNoCloser(pedantic, this.lexer, src, maskedSrc, size, TILDE, inline.delRDelim)) return false;
    refused++;
    return undefined;
  },
};
