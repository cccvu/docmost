/**
 * The keys the import parser's block memos are kept under, shared by block-starts.ts, callout-close.ts,
 * lheading-blocked.ts and math-block-open.ts. Fork-owned; `blockPass` is written by `blockStartBounds`'s own block
 * extension (block-starts.ts).
 */
import type { Token } from 'marked';
import { noteWalkText } from './code-fences';
import { noteLexedText } from './code-spans';
import { blockCallKey, blockCallSrc } from './lexer-calls';

/**
 * Per lexer: the block text and token array of its current pass, written by `blockStartBounds`'s own block extension.
 * marked runs every block extension tokenizer on a pass (until one returns a token) before its own tokenizers and
 * the `start()`s; this one never returns a token, so a pass that reaches them has written it, whatever the order.
 */
export const blockPass = new WeakMap<object, { src: string; tokens: Token[] }>();

/**
 * A key for the one string the current pass is a suffix of: its `blockTokens` call (`lexer-calls.ts`), or without
 * one, the pass's token array if marked lexes one string with it: the document's (`lexer.tokens`) or a list item's (a
 * fresh array, keyed while `state.top` is false, so not after a nested list ends). A blockquote reuses its array
 * across its chunks, so without a call key it gets none.
 */
export function memoKey(lexer: object, src: string): object | undefined {
  const call = blockCallKey(lexer);
  if (call !== undefined) return call;
  const pass = blockPass.get(lexer);
  if (pass === undefined || pass.src !== src) return undefined;
  const { tokens, state } = lexer as { tokens?: unknown; state?: { top?: boolean } };
  return pass.tokens === tokens || state?.top === false ? pass.tokens : undefined;
}

/**
 * The key the code-span reader, the callout closer search and the callout line walk (code-fences.ts) keep their memos
 * under for `src`, the text of the current pass, with the longest text known for it noted (`noteLexedText`,
 * `noteWalkText`): the lexed string's `memoKey` and, from
 * `lexWithCallKeys`, the whole string; without one, the pass record, as a key for that pass's text alone, so a
 * `start()` scan, which gets the pass minus its first character, still reads that character.
 */
export function spanKey(lexer: object, src: string): object | undefined {
  const key = memoKey(lexer, src);
  if (key !== undefined) {
    const text = blockCallSrc(lexer) ?? src;
    noteLexedText(key, text);
    noteWalkText(key, text);
    return key;
  }
  const pass = blockPass.get(lexer);
  if (pass === undefined || pass.src !== src) return undefined;
  noteLexedText(pass, src);
  noteWalkText(pass, src);
  return pass;
}
