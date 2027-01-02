import { Token, marked } from 'marked';
import { calloutStart } from '../../ccc/markdown/block-starts';
import { calloutClose } from '../../ccc/markdown/callout-close';

interface CalloutToken {
  type: 'callout';
  calloutType: string;
  text: string;
  raw: string;
}

export const calloutExtension = {
  name: 'callout',
  level: 'block',
  start(this: { lexer: object }, src: string) {
    return calloutStart(this.lexer, src); // CCC #1551: only an opener cuts, linear, see ccc/markdown/block-starts.ts
  },
  tokenizer(this: { lexer: object }, src: string): CalloutToken | undefined {
    const rule = /^:::([a-zA-Z0-9]+)\s/;
    const match = rule.exec(src);

    const validCalloutTypes = ['info', 'success', 'warning', 'danger'];

    if (match) {
      // CCC #1781: the closer skips code spans and code blocks, see ccc/markdown/callout-close.ts
      const typeEnd = 3 + match[1].length;
      const close = calloutClose(this.lexer, src, typeEnd);
      if (close === -1) return undefined;
      let type = match[1];
      if (!validCalloutTypes.includes(type)) {
        type = 'info';
      }
      return {
        type: 'callout',
        calloutType: type,
        raw: src.slice(0, close + 3),
        text: src.slice(typeEnd + 1, close).trim(),
      };
    }
  },
  renderer(token: Token) {
    const calloutToken = token as CalloutToken;
    const body = marked.parse(calloutToken.text);

    return `<div data-type="callout" data-callout-type="${calloutToken.calloutType}">${body}</div>`;
  },
};
