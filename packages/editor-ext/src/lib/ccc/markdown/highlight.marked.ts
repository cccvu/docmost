/**
 * CCC #145 — read `==text==` back as a highlight. Fork-owned; registered in markdown/utils/marked.utils.ts.
 *
 * Turndown writes a highlight as `==text==` (Joplin's built-in `mark` rule), but marked has no such syntax, so every
 * Markdown write, import and paste kept the literal `==`. The highlight COLOR stays lossy by design (ADR 0012 §4): it
 * comes back as the default-color highlight.
 *
 * Kept narrow so ordinary text keeps its meaning:
 *  - the opening `==` must start the text or follow a space or punctuation, never a letter, digit, `_` or `=`
 *    (`a==b`, `if a==b and c==d`), checked by the tokenizer (see `charBefore`);
 *  - the text may not start or end with a space or `=` (`a == b`, `===`), and the closing `==` may not be followed by
 *    `=` or a word character;
 *  - a closing `==` inside a code span or after a backslash does not count, and code spans / fenced code never reach
 *    this at all (marked consumes them first);
 *  - the search for a closer stops at the next `==` that could open a highlight itself, so `==a ==b==` highlights `b`.
 * The text inside is parsed as inline Markdown, so `==**bold** [link](…)==` keeps its marks.
 *
 * Linear time (review of PR 754, #1601): this runs on every Markdown write, import and paste, inside the one shared
 * conversion worker. `start()` returns the next `==` and lets the tokenizer decide, and finds each `==` once per inline
 * run (`highlightStart`); the closer search ends at the next possible opener, so no two failed searches cover the same
 * text; and the character before an opener is read without copying the text so far (`charBefore`).
 */
import type { Token, Tokens } from "marked";

interface HighlightToken {
  type: "highlight";
  raw: string;
  text: string;
  tokens: Token[];
}

const WORD_OR_EQ_RE = /[\p{L}\p{N}_=]/u;
const WORD_RE = /[\p{L}\p{N}_]/u;
const SPACE_RE = /\s/;

/** Whether a highlight may open after `prev` (undefined = the start of the inline text). */
function opensAfter(prev: string | undefined): boolean {
  return prev === undefined || !WORD_OR_EQ_RE.test(prev);
}

/** The number of backslashes right before `text[index]`: odd means that character is escaped. */
function backslashesBefore(text: string, index: number): number {
  let n = 0;
  while (index - n - 1 >= 0 && text[index - n - 1] === "\\") n++;
  return n;
}

/**
 * The writer half of this rule (#756): escapes every `==` in a run of literal text that could open a highlight, so a
 * Markdown read-then-write never turns literal `==x==` into a highlight. Turndown calls it on each text node's
 * already-escaped value (see literal-escape.ts). A run of two or more `=` is escaped where `opensAfter` would let it
 * open, whatever follows it: the closer may sit in a later text node (`a ==**b**x== c`), and the end of this node is
 * not the end of the line. A run already escaped (an odd number of backslashes before it, as Turndown writes a
 * line-start `=`) is left alone, so nothing gains a second backslash. Linear: one pass.
 */
export function escapeHighlightOpeners(text: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "=") {
      i++;
      continue;
    }
    let end = i;
    while (text[end] === "=") end++;
    if (end - i >= 2 && backslashesBefore(text, i) % 2 === 0 && opensAfter(i === 0 ? undefined : text[i - 1])) {
      out += text.slice(from, i) + "\\";
      from = i;
    }
    i = end;
  }
  return out === "" ? text : out + text.slice(from);
}

/** Whether `src` (starting at `==`) opens a highlight: something other than a space or `=` follows. */
function opensHere(src: string): boolean {
  return src.startsWith("==") && src.length > 2 && !SPACE_RE.test(src[2]) && src[2] !== "=";
}

/**
 * Every backtick run of one inline run's source, found by ONE forward scan shared by every `closingIndex` call on that
 * run (#756). A code span's closer is the next run of exactly the same length; searching for it with `indexOf` scanned
 * to the end of the text for every unmatched run, once per opener, so runs of distinct lengths cost O(L^1.5). Here the
 * scan only moves forward (`frontier`), each run is recorded once by length, and a lookup is a binary search.
 *
 * Positions are kept as distances from the END of the text, so they stay valid for every later call: marked hands the
 * tokenizer suffixes of the same string (see `lastSrc`). A call with a longer text than the first one starts a new
 * index (`runsFor`). Whatever the input, `next` returns an index at or after `from` and inside `src`, so the caller
 * always makes progress.
 */
export class BacktickRuns {
  /** Run starts by run length, as distances from the end, in scan order (so decreasing). */
  private readonly starts = new Map<number, number[]>();
  /** Distance from the end of the first character not scanned yet (0: all of it). */
  private frontier: number;

  constructor(readonly length: number) {
    this.frontier = length;
  }

  /** The index in `src` of the first run of exactly `n` backticks starting at or after `from`, or -1. */
  next(src: string, from: number, n: number): number {
    const want = src.length - from;
    const list = this.starts.get(n);
    if (list && list.length > 0) {
      // the first recorded start at or after `from` (distance <= want)
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid] <= want) hi = mid;
        else lo = mid + 1;
      }
      if (lo < list.length) return src.length - list[lo];
    }
    while (this.frontier > 0) {
      const before = this.frontier;
      this.scanRun(src);
      const recorded = this.starts.get(n);
      const last = recorded?.[recorded.length - 1];
      if (last !== undefined && last <= want && last <= before) return src.length - last;
    }
    return -1;
  }

  /**
   * Moves the frontier past the next backtick run (or to the end), recording that run. Returns the number of
   * characters it scanned, which over the life of the index adds up to at most the text's length.
   */
  scanRun(src: string): number {
    let j = src.length - this.frontier;
    if (j < 0) j = 0; // `src` starts after the frontier: nothing before it is ever asked for
    const begin = j;
    while (j < src.length && src[j] !== "`") j++;
    if (j === src.length) {
      this.frontier = 0;
      return j - begin;
    }
    let end = j;
    while (src[end] === "`") end++;
    const n = end - j;
    let list = this.starts.get(n);
    if (!list) this.starts.set(n, (list = []));
    list.push(src.length - j);
    this.frontier = src.length - end;
    return end - begin;
  }
}

/** The shared backtick index for this inline run (marked's token array for it); see `BacktickRuns`. */
const backtickRuns = new WeakMap<Token[], BacktickRuns>();

function runsFor(tokens: Token[], src: string): BacktickRuns {
  let runs = backtickRuns.get(tokens);
  if (!runs || src.length > runs.length) {
    runs = new BacktickRuns(src.length);
    backtickRuns.set(tokens, runs);
  }
  return runs;
}

/**
 * Index of the closing `==` for `src` (which opens at 0), or -1. Skips escapes and code spans, and gives up at the next
 * `==` that could open a highlight (which the tokenizer then tries on its own), so each character is scanned once.
 */
function closingIndex(src: string, runs: BacktickRuns): number {
  let i = 2;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let n = 1;
      while (src[i + n] === "`") n++;
      // a closing run must be exactly n backticks long
      const close = runs.next(src, i + n, n);
      i = close === -1 ? i + n : close + n;
      continue;
    }
    if (ch === "=" && src[i + 1] === "=") {
      let end = i;
      while (src[end] === "=") end++;
      const before = src[i - 1];
      const after = src[i + 2];
      if (end - i === 2 && i > 2 && !SPACE_RE.test(before) && before !== "=" && (after === undefined || !WORD_RE.test(after))) {
        return i;
      }
      // A run of exactly two that opens here is the tokenizer's next attempt: stop, so no text is scanned twice.
      if (end - i === 2 && opensAfter(before) && opensHere(src.slice(i, i + 3))) return -1;
      i = end;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * The source this tokenizer last saw, per inline run (marked's token array for it). marked calls the inline
 * extensions at each position of a run, always with a suffix of the same string, so the character before `src` is
 * the last one consumed since that call, read from the earlier suffix in O(1). Never read it from the previous
 * token's `raw`: marked grows a text token with `+=`, and indexing that string copies all of it on every call, which
 * made a long run quadratic.
 */
const lastSrc = new WeakMap<Token[], string>();

function charBefore(src: string, earlier: string | undefined, tokens: Token[]): string | undefined {
  if (earlier !== undefined && earlier.length > src.length) return earlier[earlier.length - src.length - 1];
  if (tokens.length === 0) return undefined; // the start of the run
  const raw = tokens[tokens.length - 1].raw; // first call on a run that already holds tokens: once per run
  return raw ? raw[raw.length - 1] : undefined;
}

/** Per lexer: the token array of the inline run its tokenizer last saw (`start()` then gets that text minus one character). */
const lastRun = new WeakMap<object, Token[]>();
/** Per inline run: the next `==` found by a scan, as a distance from the end (0: none to the end). */
const nextPair = new WeakMap<Token[], { length: number; at: number }>();

let startScanned = 0;
/** @internal Test-only: the characters `start()`'s scans have read since load (a scan reads up to the end of its `==`). */
export const startScannedChars = (): number => startScanned;

/**
 * `src.indexOf("==")`, or undefined, without rescanning. marked calls `start()` once per text segment of an inline run
 * (with `breaks`, every line break starts one), always on a suffix of the same string, right after this tokenizer saw
 * that suffix plus one character. A scan's answer is kept for the run as a distance from the end, so it stays valid
 * for every later suffix that still holds that `==`; a suffix of text holding no `==` holds none either. Without a
 * recorded run it scans plainly (same answer). Same pattern as `inlineMathStart` in math-tokens.ts.
 */
function highlightStart(lexer: object, src: string): number | undefined {
  const tokens = lastRun.get(lexer);
  const earlier = tokens && lastSrc.get(tokens);
  const run =
    earlier !== undefined && earlier.length === src.length + 1 && earlier.charCodeAt(1) === src.charCodeAt(0)
      ? tokens
      : undefined;
  let memo = run && nextPair.get(run);
  if (memo && src.length > memo.length) memo = undefined; // a longer text is a new run
  if (memo && memo.at <= src.length) return memo.at === 0 ? undefined : src.length - memo.at;
  const found = src.indexOf("==");
  startScanned += found === -1 ? src.length : found + 2;
  const at = found === -1 ? 0 : src.length - found;
  if (run) nextPair.set(run, { length: memo?.length ?? src.length, at });
  return found === -1 ? undefined : found;
}

export const highlightExtension = {
  name: "highlight",
  level: "inline" as const,
  // The next `==`, whether or not it opens: the tokenizer decides. Skipping non-openers here would rescan the rest of
  // the text on every call (marked calls this again after each code span, link, …), which is quadratic; and each `==`
  // is found once per run, not once per text segment (`highlightStart`).
  start(this: { lexer: object }, src: string): number | undefined {
    return highlightStart(this.lexer, src);
  },
  tokenizer(this: { lexer: { inlineTokens(src: string): Token[] } }, src: string, tokens: Token[]): HighlightToken | undefined {
    const earlier = lastSrc.get(tokens);
    lastSrc.set(tokens, src);
    lastRun.set(this.lexer, tokens);
    if (!opensHere(src)) return undefined;
    if (!opensAfter(charBefore(src, earlier, tokens))) return undefined;
    const close = closingIndex(src, runsFor(tokens, src));
    if (close === -1) return undefined;
    const text = src.slice(2, close);
    return {
      type: "highlight",
      raw: src.slice(0, close + 2),
      text,
      tokens: this.lexer.inlineTokens(text),
    };
  },
  renderer(this: { parser: { parseInline(tokens: Token[]): string } }, token: Tokens.Generic): string {
    return `<mark>${this.parser.parseInline((token as unknown as HighlightToken).tokens)}</mark>`;
  },
};
