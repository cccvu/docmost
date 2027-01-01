/**
 * A copy of marked 18's `lheadingBlocked` bookkeeping (`Lexer.blockTokens`) for the import parser, whose `lheading`,
 * `text` and `table` overrides (block-starts.ts) turn marked's own off (markedjs/marked#4334). Fork-owned; those
 * overrides and `blockStartBounds`'s block extension call it.
 */
import { Tokenizer } from 'marked';
import type { Rules, Token } from 'marked';
import { blockCallKey } from './lexer-calls';
import { blockPass } from './pass-keys';

/**
 * marked's `lheadingBlocked`, which it keeps only while its own `lheading` and `table` tokenizers are in place
 * (`Lexer.blockTokens`, markedjs/marked#4334), so the bounds keep it here, per `blockTokens` call: after a text line
 * (a list item's text, read line by line) that could start a setext heading and did not, no later line of that text
 * starts one, until a line or block that ends the text. Without it a later line would start a heading mid-paragraph.
 */
export interface TextRun {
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

/** Test-only: how often each of the copy's resets below cleared `blocked` since load. */
let contInterruptResets = 0;
let lineInterruptResets = 0;
let tableStopResets = 0;
/** @internal Test-only: the reset counts, reported in block-starts.ts's `blockStartCounts()`. */
export const lheadingResetCounts = () => ({ contInterruptResets, lineInterruptResets, tableStopResets });

/** At the start of a pass: what the call's last pass did to the run, as marked's loop does it. */
export function passStarts(lexer: object, src: string, tokens: Token[], other: Rules['other']): void {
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
      // A definition appended to the text (or, without GFM, indented code).
      const chunk = run.src.slice(0, consumed);
      if (chunk.includes('\n') && other.lheadingContInterrupt.test(chunk)) {
        run.blocked = false;
        contInterruptResets++;
      }
    }
  }
  run.src = src;
  run.tokens = tokens.length;
  run.text = false;
}

/** The text tokenizer: marked's own, then the run updated as marked's loop updates `lheadingBlocked`. */
export function textLine(tokenizer: Tokenizer, src: string) {
  const token = Tokenizer.prototype.text.call(tokenizer, src);
  const key = blockCallKey(tokenizer.lexer) ?? blockPass.get(tokenizer.lexer)?.tokens;
  const run = key === undefined ? undefined : textRuns.get(key);
  if (token === undefined || run === undefined || run.src !== src) return token;
  run.text = true;
  const { lheadingStartBlocker, lheadingLineInterrupt } = tokenizer.rules.other;
  if (src.indexOf('\n', token.raw.length + 1) !== -1) {
    if (run.blocked) {
      // marked's own reset (Lexer.blockTokens, 18.4.4 src/Lexer.ts:405-408), kept line for line. No text line reaches
      // it while marked's own tokenizers take every line-interrupt shape first; markdown-lheading-blocked.spec.ts pins
      // both that and marked's source.
      if (lheadingLineInterrupt.test(token.raw)) {
        run.blocked = false;
        lineInterruptResets++;
      }
    } else if (!lheadingStartBlocker.test(token.raw) && !lheadingLineInterrupt.test(token.raw)) {
      run.blocked = true;
    }
  }
  return token;
}

/** The `lheading` override's run: the current `blockTokens` call's, or undefined. */
export function lheadingRun(lexer: object): TextRun | undefined {
  return textRuns.get(blockCallKey(lexer) ?? blockPass.get(lexer)?.tokens ?? {});
}

/** Before the setext tokenizer on `src`: whether the run blocks a heading here, past a table it found unblocking it. */
export function lheadingBlocked(run: TextRun | undefined, src: string): boolean {
  if (run !== undefined && run.src === src) {
    if (run.blocked && src.length < run.tableStop) {
      run.blocked = false;
      run.tableStop = 0;
      tableStopResets++;
    }
    if (run.blocked) return true;
  }
  return false;
}

/** After the setext tokenizer tried: where a table it found in the heading's text starts (0: none, or a heading). */
export function lheadingTried(run: TextRun | undefined, tableStop: number): void {
  if (run !== undefined) run.tableStop = tableStop;
}
