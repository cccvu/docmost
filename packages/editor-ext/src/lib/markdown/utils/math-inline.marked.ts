import { Token } from 'marked';
// CCC #1445: the formula is its source text, not Markdown, so it reads back as written.
import { mathSourceHtml } from '../../ccc/markdown/math-source';
import { inlineMathStart, matchInlineMath } from '../../ccc/markdown/math-tokens';

interface MathInlineToken {
  type: 'mathInline';
  text: string;
  raw: string;
}

export const mathInlineExtension = {
  name: 'mathInline',
  level: 'inline',
  start(this: { lexer: object }, src: string) {
    return inlineMathStart(this.lexer, src); // CCC #1445: linear, see ccc/markdown/math-tokens.ts
  },
  tokenizer(this: { lexer: object }, src: string, tokens: Token[]): MathInlineToken | undefined {
    const match = matchInlineMath(this.lexer, src, tokens); // CCC #1445

    if (match) {
      return {
        type: 'mathInline',
        raw: match[0],
        text: match[1]?.trim(),
      };
    }
  },
  renderer(token: Token) {
    const mathInlineToken = token as MathInlineToken;
    const latex = mathSourceHtml(mathInlineToken.text);

    return `<span data-type="${mathInlineToken.type}" data-katex="true">${latex}</span>`;
  },
};
