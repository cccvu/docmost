/**
 * A key per `blockTokens` call, for memos about the one string a call lexes (`block-starts.ts`), and a frame per
 * `inlineTokens` call, for what the emphasis bounds keep about the one masked string a call reads
 * (`emphasis-bounds.ts`). Fork-owned.
 *
 * Every text a block tokenizer or `start()` sees is a suffix of the string its `blockTokens` call lexes, so a memo kept
 * as a distance from that string's end holds for every later pass of the call. Neither the token array nor
 * `state.top` tells those strings apart: a blockquote lexes each lazy chunk into the same array, and every nested
 * `blockTokens` call sets `state.top` back to true when it returns.
 *
 * Installed by `blockStartBounds` through `hooks.provideLexer` (marked keeps only the last one registered).
 * `marked.lexer()` and the static `Lexer.lex` skip hooks, so a reader with no key here falls back to one of its own.
 */
import { Lexer } from 'marked';
import type { HooksObject, MarkedOptions, Token, TokensList } from 'marked';

/** @internal Test-only: the `blockTokens` calls that got a key since load. */
let keyed = 0;
export const keyedCalls = (): number => keyed;

class CallKeyedLexer extends Lexer {
  /** One key per active `blockTokens` call, innermost last, holding the string it lexes (`blockCallSrc`). */
  readonly calls: { src?: string }[] = [];
  /** One frame per active `inlineTokens` call, innermost last. */
  readonly inlineCalls: object[] = [];

  blockTokens(src: string, tokens?: Token[], lastParagraphClipped?: boolean): Token[];
  blockTokens(src: string, tokens?: TokensList, lastParagraphClipped?: boolean): TokensList;
  blockTokens(src: string, tokens?: Token[] | TokensList, lastParagraphClipped?: boolean): Token[] | TokensList {
    // Pedantic mode rewrites the string inside marked's blockTokens, so then the key holds none.
    this.calls.push({ src: this.options.pedantic ? undefined : src });
    keyed++;
    try {
      return super.blockTokens(src, tokens as Token[], lastParagraphClipped);
    } finally {
      this.calls.pop();
    }
  }

  inlineTokens(src: string, tokens?: Token[]): Token[] {
    this.inlineCalls.push({});
    try {
      return super.inlineTokens(src, tokens);
    } finally {
      this.inlineCalls.pop();
    }
  }
}

/** @internal The block lexer `provideLexer` installs; a spec checks it is the one the production parser uses. */
export const lexWithCallKeys = (src: string, options?: MarkedOptions): TokensList =>
  new CallKeyedLexer(options).lex(src);

/** `hooks` for `marked.use`: block parsing lexes with call keys, inline parsing as stock. */
export const callKeyHooks: HooksObject = {
  provideLexer() {
    return this.block ? (lexWithCallKeys as typeof Lexer.lexInline) : Lexer.lexInline;
  },
};

/** The key of the `blockTokens` call now lexing on `lexer`, or undefined when it was not made by `lexWithCallKeys`. */
export function blockCallKey(lexer: object): object | undefined {
  if (!(lexer instanceof CallKeyedLexer)) return undefined;
  return lexer.calls[lexer.calls.length - 1];
}

/**
 * The frames of the `inlineTokens` calls now running on `lexer`, innermost last, or undefined when it was not made by
 * `lexWithCallKeys`. Each frame lives exactly as long as its call.
 */
export function inlineCallFrames(lexer: object): readonly object[] | undefined {
  return lexer instanceof CallKeyedLexer ? lexer.inlineCalls : undefined;
}

/**
 * The string the `blockTokens` call now lexing on `lexer` was given, of which every text its block tokenizers see is a
 * suffix; undefined with no key (a lexer `lexWithCallKeys` did not make) or in pedantic mode.
 */
export function blockCallSrc(lexer: object): string | undefined {
  if (!(lexer instanceof CallKeyedLexer)) return undefined;
  return lexer.calls[lexer.calls.length - 1]?.src;
}
