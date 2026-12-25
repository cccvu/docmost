import { Token } from 'marked';
// CCC #1445: the formula is its source text, not Markdown, so it reads back as written.
import { mathSourceHtml } from '../../ccc/markdown/math-source';

interface MathInlineToken {
  type: 'mathInline';
  text: string;
  raw: string;
}

// CCC #1445: a backslash and the character after it are one unit, so an escaped `\$` never closes the formula.
const inlineMathRegex = /^\$(?!\s)((?:\\.|[^\\\n\r\u2028\u2029])+?)(?<!\s)\$(?!\d)/;

export const mathInlineExtension = {
  name: 'mathInline',
  level: 'inline',
  start(src: string) {
    let index: number;
    let indexSrc = src;

    while (indexSrc) {
      index = indexSrc.indexOf('$');
      if (index === -1) {
        return;
      }
      const f = index === 0 || indexSrc.charAt(index - 1) === ' ';
      if (f) {
        const possibleKatex = indexSrc.substring(index);
        if (possibleKatex.match(inlineMathRegex)) {
          return index;
        }
      }

      indexSrc = indexSrc.substring(index + 1).replace(/^\$+/, '');
    }
  },
  tokenizer(src: string): MathInlineToken | undefined {
    const match = inlineMathRegex.exec(src);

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
