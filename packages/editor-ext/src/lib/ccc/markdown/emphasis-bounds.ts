/**
 * marked's emphasis (`*`, `_`) and strikethrough (`~`) tokenizers return no token without scanning when marked's own
 * would find no closer; otherwise marked's own decides. Fork-owned; carried by `blockStartBounds` (block-starts.ts).
 *
 * For each opener, marked runs its closer regex over the rest of the masked text, so many openers with no closer read
 * the text once per opener. That regex matches a delimiter run with only the character before it and looks only at
 * the character after it, so a run's kind (closes, opens, both, neither) and length are the same from every opener
 * before it, and marked's loop only sums run lengths. Per masked string, the runs are read once with marked's own
 * regex; per opener length (mod 3 for emphasis, exact for strikethrough) prefix sums and suffix minima then decide.
 * The emphasis regex's first branch is the one exception: right after the opener, `__…*…__` (or `**…_…**`) hides
 * its single run, checked per opener. A match that reads otherwise leaves every opener of that string to marked.
 */
import type { TokenizerObject } from 'marked';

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

interface Entry {
  masked: string;
  runs: (Runs | undefined)[];
  /** Positions of every `*` and `_`, for the hidden-run check. */
  specials?: Int32Array;
}

/** @internal Test-only: the masked characters read to build runs, and the openers refused, since load. */
let readChars = 0;
let refused = 0;
export const emphasisReadChars = (): number => readChars;
export const emphasisRefusals = (): number => refused;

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
 * marked's closer loop as sums, for one variant: emphasis by opener length mod 3 (a run that both opens and closes is
 * skipped when the opener's length is not a multiple of 3 but the two lengths add up to one); strikethrough by exact
 * length (runs of any other length are ignored).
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

/**
 * Per lexer: the masked strings of the inline calls in progress, longest first. A nested call's text is shorter than
 * its caller's, so returning to the caller finds its entry again instead of reading its runs anew.
 */
const entries = new WeakMap<object, Entry[]>();
function entryOf(lexer: object, masked: string): Entry {
  let stack = entries.get(lexer);
  if (stack === undefined) entries.set(lexer, (stack = []));
  const top = stack[stack.length - 1];
  if (top !== undefined && top.masked === masked) return top;
  let lo = 0;
  let hi = stack.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (stack[mid].masked.length > masked.length) lo = mid + 1;
    else hi = mid;
  }
  const same = stack[lo];
  if (same !== undefined && same.masked === masked) {
    same.masked = masked;
    stack.length = lo + 1;
    return same;
  }
  stack.length = lo;
  const entry: Entry = { masked, runs: [] };
  stack.push(entry);
  return entry;
}

/**
 * The single run marked's closer regex hides from `at` with its first branch, `PP…D…PP` (P the partner, D the
 * delimiter), or -1.
 */
function hidesFirstRun(entry: Entry, d: Delimiter, at: number): number {
  const m = entry.masked;
  if (entry.specials === undefined) {
    const found: number[] = [];
    for (let i = 0; i < m.length; i++) {
      const c = m.charCodeAt(i);
      if (c === 42 || c === 95) found.push(i);
    }
    readChars += m.length;
    entry.specials = Int32Array.from(found);
  }
  const sp = entry.specials;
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
  lexer: object,
  src: string,
  maskedSrc: string,
  size: number,
  d: Delimiter,
  closer: RegExp,
): boolean {
  if (!(closer instanceof RegExp)) return false;
  const variant = d === TILDE ? size : size % 3;
  if (d === TILDE && size !== 1 && size !== 2) return false;
  const entry = entryOf(lexer, maskedSrc);
  let runs = entry.runs[d.slot];
  if (runs === undefined) entry.runs[d.slot] = runs = readRuns(maskedSrc, d, closer);
  if (runs.unknown) return false;
  const from = Math.max(0, maskedSrc.length + size - src.length);
  let j = lowerBound(runs.start, runs.count, from);
  // A run at the start of the scanned text has no character before it there, so marked matches none of it.
  if (j < runs.count && runs.start[j] === from) j++;
  else if (j < runs.count && runs.before[j] < from) return false;
  if (d !== TILDE && j < runs.count) {
    const hidden = hidesFirstRun(entry, d, from);
    if (hidden !== -1) {
      if (runs.start[j] !== hidden) return false;
      j++;
    }
  }
  const sums = (runs.sums[variant] ??= sumsOf(runs, d, variant));
  return sums.min[j] > sums.prefix[j] - size;
}

/** `tokenizer` overrides for `marked.use`: undefined refuses the opener as marked would, false leaves it to marked. */
export const emphasisBounds: TokenizerObject = {
  emStrong(src, maskedSrc, prevChar = '') {
    const { inline, other } = this.rules;
    const m = inline.emStrongLDelim.exec(src);
    if (!m || !(m[1] || m[2] || m[3] || m[4]) || (m[4] && prevChar.match(other.unicodeAlphaNumeric))) return false;
    if ((m[1] || m[3]) && prevChar && !inline.punctuation.exec(prevChar)) return false;
    const star = m[0][0] === '*';
    const closer = star ? inline.emStrongRDelimAst : inline.emStrongRDelimUnd;
    const size = [...m[0]].length - 1;
    if (!findsNoCloser(this.lexer, src, maskedSrc, size, star ? STAR : UNDERSCORE, closer)) return false;
    refused++;
    return undefined;
  },
  del(src, maskedSrc, prevChar = '') {
    const { inline } = this.rules;
    const m = inline.delLDelim.exec(src);
    if (!m) return false;
    if (m[1] && prevChar && !inline.punctuation.exec(prevChar)) return false;
    const size = [...m[0]].length - 1;
    if (!findsNoCloser(this.lexer, src, maskedSrc, size, TILDE, inline.delRDelim)) return false;
    refused++;
    return undefined;
  },
};
