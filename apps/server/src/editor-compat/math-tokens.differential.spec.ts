import { createRequire } from 'node:module';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { inlineMathRegex } from '@docmost/editor-ext/dist/lib/ccc/markdown/math-tokens';

/**
 * CCC editor-compat test — NOT upstream Docmost code (#1445, #1601, #1602).
 *
 * The linear `start()`s and tokenizers read Markdown exactly as the plain rules they replace:
 *  - inline math (editor-ext `ccc/markdown/math-tokens.ts`) opens at a `$` at the start or after a space where
 *    `inlineMathRegex` matches (upstream's rule, at its true index);
 *  - block math's `start()` (`ccc/markdown/block-starts.ts`) shares one scan with the callout `start()` and stops at
 *    the paragraph end; the plain reader searches to the end of the text, which cuts in the same place because marked's
 *    paragraph ends there anyway. Block math starts at the first `$$` that is not escaped, not part of a run of three
 *    or more `$` (an escaped `$` is text, so `\$$$` opens at its last two), and followed by a closing `$$`;
 *  - the `==highlight==` `start()` returns `src.indexOf("==")`.
 * Pinned by seeded sweeps against those plain readers, and controls showing the sweep sees a one-character change, the
 * old `$$` rule and a `$$` cut with no closer.
 */

const { Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

type Ext = Record<string, unknown>;
const parser = (block: Ext, inline: Ext, highlight: Ext = highlightExtension) => {
  const m = new Marked();
  m.use({ extensions: [calloutExtension, block, inline, highlight] });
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
/** Whether `src[i]` is escaped: an odd number of backslashes before it, counting `first` when they reach index 0. */
const escapedAt = (src: string, i: number, first: string | undefined) => {
  let run = 0;
  while (run < i && src[i - run - 1] === '\\') run++;
  if (run === i && first === '\\') run++;
  return run % 2 === 1;
};
/** A plain block-math reader: `opens` decides whether the `$$` at `i` opens (`first` is the character before `src`). */
const plainBlockWith = (opens: (src: string, i: number, first: string | undefined) => boolean): Ext => ({
  ...mathBlockExtension,
  start(this: { lexer: object }, src: string) {
    const whole = seen.get(this.lexer);
    const first = whole !== undefined && whole.length === src.length + 1 ? whole[0] : undefined;
    for (let i = src.indexOf('$$'); i !== -1; i = src.indexOf('$$', i + 1)) {
      if (opens(src, i, first)) return i;
    }
    return -1;
  },
  tokenizer(this: { lexer: object }, src: string) {
    seen.set(this.lexer, src);
    const m = /^\$\$(?!(\$))([\s\S]+?)\$\$/.exec(src);
    return m ? { type: 'mathBlock', raw: m[0], text: m[2]?.trim() } : undefined;
  },
});
// Not escaped, no `$` after it, and no unescaped `$` before it (at 0 that is `first`, whose own escape is unknown).
const exactPair = (src: string, i: number, first: string | undefined) => {
  if (escapedAt(src, i, first) || src[i + 2] === '$') return false;
  if (i === 0) return first !== '$';
  return src[i - 1] !== '$' || escapedAt(src, i - 1, first);
};
// ...and a closing `$$` at least one character later.
const plainBlock = plainBlockWith((src, i, first) => exactPair(src, i, first) && src.indexOf('$$', i + 3) !== -1);
// Controls: the rule before #1602 (every `$$` whose first `$` is not escaped), and the exact pair with no closer.
const oldPlainBlock = plainBlockWith((src, i, first) => !escapedAt(src, i, first));
const noCloserBlock = plainBlockWith(exactPair);
const plainHighlight: Ext = {
  ...highlightExtension,
  start(src: string) {
    const index = src.indexOf('==');
    return index === -1 ? undefined : index;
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

  it('control: the sweep sees the old `$$` rule, which cut at a run of three or more `$` and with no closer', () => {
    expect(differences(real, parser(oldPlainBlock, mathInlineExtension)).length).toBeGreaterThan(100);
  });

  it('control: the sweep sees a `$$` cut with no closer', () => {
    expect(differences(real, parser(noCloserBlock, mathInlineExtension)).length).toBeGreaterThan(100);
  });
});

describe('the `==highlight==` start() reads as a plain indexOf (#1601)', () => {
  it('20,000 seeded inputs read the same', () => {
    const real = parser(mathBlockExtension, mathInlineExtension);
    const plain = parser(mathBlockExtension, mathInlineExtension, plainHighlight);
    expect(differences(real, plain).slice(0, 5)).toEqual([]);
  });
});
