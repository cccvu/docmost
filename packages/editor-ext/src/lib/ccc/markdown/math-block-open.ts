/**
 * CCC #1781 — whether the block-math tokenizer (markdown/utils/math-block.marked.ts) may open at `src`, which starts
 * with its `$$`: not inside an inline code span (code-spans.ts), read under the key the `start()` scan in
 * block-starts.ts reads it under, so a cut and the tokenizer agree. Fork-owned. Only the opener is checked: a formula's
 * body is LaTeX, where a backtick is literal, so its closer is the first `$$` after it, code span or not.
 */
import { outsideCode } from './code-spans';
import { spanKey } from './pass-keys';

export function mathBlockOpens(lexer: object, src: string): boolean {
  const key = spanKey(lexer, src);
  // with no key `src` is read as a whole string, and a string that starts with `$` does not start in a code span
  return key === undefined || outsideCode(key, src, 0) === 0;
}
