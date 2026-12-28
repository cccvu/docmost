import { createRequire } from 'node:module';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { inlineMathRegex } from '@docmost/editor-ext/dist/lib/ccc/markdown/math-tokens';

/**
 * CCC editor-compat test — NOT upstream Docmost code (#1445).
 *
 * The linear math `start()` / tokenizers (editor-ext `ccc/markdown/math-tokens.ts`) read Markdown exactly as the plain
 * rules they replace: an inline formula opens at a `$` at the start or after a space where `inlineMathRegex` matches
 * (upstream's rule, at its true index), and block math starts at the first `$$` whose first `$` is not escaped,
 * searched to the end of the text. Pinned by a seeded sweep against those plain readers, and a control showing the
 * sweep sees a one-character change.
 */

const { Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

type Ext = Record<string, unknown>;
const parser = (block: Ext, inline: Ext) => {
  const m = new Marked();
  m.use({ extensions: [calloutExtension, block, inline, highlightExtension] });
  m.use(blockStartBounds); // as marked.utils.ts: the block `start()`s read the pass it records
  m.setOptions({ breaks: true });
  return (s: string): string => String(m.parse(s));
};

const plainInline = (shift: number): Ext => ({
  ...mathInlineExtension,
  start(src: string) {
    for (let i = src.indexOf('$'); i !== -1; i = src.indexOf('$', i + 1)) {
      if ((i === 0 || src[i - 1] === ' ') && inlineMathRegex.test(src.slice(i))) return i + shift;
    }
    return undefined;
  },
  tokenizer(src: string) {
    const m = inlineMathRegex.exec(src);
    return m ? { type: 'mathInline', raw: m[0], text: m[1]?.trim() } : undefined;
  },
});
const seen = new WeakMap<object, string>();
const plainBlock: Ext = {
  ...mathBlockExtension,
  start(this: { lexer: object }, src: string) {
    const whole = seen.get(this.lexer);
    const first = whole !== undefined && whole.length === src.length + 1 ? whole[0] : undefined;
    for (let i = src.indexOf('$$'); i !== -1; i = src.indexOf('$$', i + 1)) {
      let run = 0;
      while (run < i && src[i - run - 1] === '\\') run++;
      if (run === i && first === '\\') run++;
      if (run % 2 === 0) return i;
    }
    return -1;
  },
  tokenizer(this: { lexer: object }, src: string) {
    seen.set(this.lexer, src);
    const m = /^\$\$(?!(\$))([\s\S]+?)\$\$/.exec(src);
    return m ? { type: 'mathBlock', raw: m[0], text: m[2]?.trim() } : undefined;
  },
};

const PIECES = ['$', '$', '$$', '\\', ' ', '  ', 'a', '5', '\n', '\n\n', '*', '`', '~', '_', '==', '<', '&', '- ', '> ',
  '[', ']', '(', ')', 'www.x.io', 'http://y.io'];
function* inputs(seed: number, count: number) {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = '';
    const len = 1 + Math.floor(next() * 16);
    for (let k = 0; k < len; k++) text += PIECES[Math.floor(next() * PIECES.length)];
    yield text;
  }
}
const differences = (a: (s: string) => string, b: (s: string) => string) => {
  const out: string[] = [];
  for (const text of inputs(1445, 20_000)) if (a(text) !== b(text)) out.push(text);
  return out;
};

describe('math Markdown readers match the plain rules they replace (#1445)', () => {
  const real = parser(mathBlockExtension, mathInlineExtension);

  it('inline: 20,000 seeded inputs read the same', () => {
    expect(differences(real, parser(mathBlockExtension, plainInline(0))).slice(0, 5)).toEqual([]);
  });

  it('block: 20,000 seeded inputs read the same', () => {
    expect(differences(real, parser(plainBlock, mathInlineExtension)).slice(0, 5)).toEqual([]);
  });

  it('control: the sweep sees a reader that cuts one character late', () => {
    expect(differences(real, parser(mathBlockExtension, plainInline(1))).length).toBeGreaterThan(100);
  });
});
