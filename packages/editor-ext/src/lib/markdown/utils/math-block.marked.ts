import { Token } from 'marked';
// CCC #1445: the formula is its source text, not Markdown, so it reads back as written.
import { mathSourceHtml } from '../../ccc/markdown/math-source';

interface MathBlockToken {
  type: 'mathBlock';
  text: string;
  raw: string;
}

export const mathBlockExtension = {
  name: 'mathBlock',
  level: 'block',
  start(src: string) {
    // CCC #1445: a `$$` whose first `$` is backslash-escaped opens nothing (an inline formula ending in `\$` is written
    // `\\\$$`), so it must not cut the paragraph. Linear: a backslash run is matched once, from its first backslash.
    const match = /(?:^|[^\\])(?:\\\\)*\$\$/.exec(src);
    return match ? match.index + match[0].length - 2 : -1;
  },
  tokenizer(src: string): MathBlockToken | undefined {
    const rule = /^\$\$(?!(\$))([\s\S]+?)\$\$/;
    const match = rule.exec(src);

    if (match) {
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
