import { Token } from 'marked';
// CCC #1445: the formula is its source text, not Markdown, so it reads back as written.
import { mathSourceHtml } from '../../ccc/markdown/math-source';
import { mathBlockStart } from '../../ccc/markdown/block-starts';
import { mathBlockOpens } from '../../ccc/markdown/math-block-open';

interface MathBlockToken {
  type: 'mathBlock';
  text: string;
  raw: string;
}

export const mathBlockExtension = {
  name: 'mathBlock',
  level: 'block',
  start(this: { lexer: object }, src: string) {
    return mathBlockStart(this.lexer, src); // CCC #1445, #1551: escaped `$$` opens nothing, see ccc/markdown/block-starts.ts
  },
  tokenizer(this: { lexer: object }, src: string): MathBlockToken | undefined {
    const rule = /^\$\$(?!(\$))([\s\S]+?)\$\$/;
    const match = rule.exec(src);

    if (match && mathBlockOpens(this.lexer, src)) { // CCC #1781: `$$` in code is text, see ccc/markdown/math-block-open.ts
      return {
        type: 'mathBlock',
        raw: match[0],
        text: match[2]?.trim(),
      };
    }
  },
  renderer(token: Token) {
    const mathBlockToken = token as MathBlockToken;
    const latex = mathSourceHtml(mathBlockToken.text);

    return `<div data-type="${mathBlockToken.type}" data-katex="true">${latex}</div>`;
  },
};
