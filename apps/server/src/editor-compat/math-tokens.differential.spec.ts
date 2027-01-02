import { createRequire } from 'node:module';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { naiveInCode } from './markdown-code-spans.testkit';

/**
 * CCC editor-compat test — NOT upstream Docmost code (#1445, #1601, #1602).
 *
 * The linear `start()`s read Markdown exactly as the plain rules they replace:
 *  - inline math's `start()` (editor-ext `ccc/markdown/math-tokens.ts`) returns the first `$` at the start or after a
 *    space, as a plain scan of the text it is given, though it keeps its answer for the inline run (the tokenizer
 *    decides whether a formula opens there: `markdown-inline-math-runs.spec.ts`);
 *  - block math's `start()` (`ccc/markdown/block-starts.ts`) shares one scan with the callout `start()` and stops at
 *    the paragraph end; the plain reader searches up to where marked's own paragraph rule ends the paragraph (a cut
 *    past it could change that end: a list marker the cut leaves with nothing after it no longer interrupts, as in
 *    `)\n- $$x$$`). Block math starts at the first `$$` that is not escaped, not part of a run of three
 *    or more `$` (an escaped `$` is text, so `\$$$` opens at its last two), not in an inline code span of the pass
 *    (#1781), and followed by a closing `$$`;
 *  - the `==highlight==` `start()` returns `src.indexOf("==")`.
 * Pinned by seeded sweeps against those plain readers, and controls showing the sweep sees a one-character change, the
 * old `$$` rule, a `$$` cut with no closer and one in a code span, and that the old rule cuts a run of `$` at almost
 * every `$`.
 */

const { Lexer, Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');
const PARAGRAPH: RegExp = Lexer.rules.block.gfm.paragraph;

type Ext = Record<string, unknown>;
const parser = (block: Ext, inline: Ext, highlight: Ext = highlightExtension) => {
  const m = new Marked();
  m.use({ extensions: [calloutExtension, block, inline, highlight] });
  m.use(blockStartBounds); // as marked.utils.ts: the block `start()`s read the pass it records
  m.setOptions({ breaks: true });
  return (s: string): string => String(m.parse(s));
};

/** The real tokenizer with a plain inline `start()`, `shift` characters late. */
const plainInline = (shift: number): Ext => ({
  ...mathInlineExtension,
  start(src: string) {
    for (let i = src.indexOf('$'); i !== -1; i = src.indexOf('$', i + 1)) {
      if (i === 0 || src[i - 1] === ' ') return i + shift;
    }
    return undefined;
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
/**
 * A plain block-math reader: `opens` decides whether the `$$` at `i` opens (`first` is the character before `src`);
 * with `code`, not in a code span of the pass (`naiveInCode`).
 */
const plainBlockWith = (opens: (src: string, i: number, first: string | undefined) => boolean, code = false): Ext => ({
  ...mathBlockExtension,
  start(this: { lexer: object }, src: string) {
    const whole = seen.get(this.lexer);
    const pass = whole !== undefined && whole.length === src.length + 1 ? whole : undefined;
    const first = pass?.[0];
    // Where marked's paragraph ends in the uncut text, as an index into `src`.
    const end = pass === undefined ? src.length : (PARAGRAPH.exec(pass)?.[0].length ?? 1) - 1;
    const inCode = code ? (pass === undefined ? naiveInCode(src) : naiveInCode(pass).slice(1)) : [];
    for (let i = src.indexOf('$$'); i !== -1 && i < end; i = src.indexOf('$$', i + 1)) {
      if (opens(src, i, first) && !inCode[i]) return i;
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
// ...and a closing `$$` at least one character later, outside a code span.
const plainBlock = plainBlockWith((src, i, first) => exactPair(src, i, first) && src.indexOf('$$', i + 3) !== -1, true);
// Controls: the rule before #1602 (every `$$` whose first `$` is not escaped), and the exact pair with no closer.
const oldPlainBlock = plainBlockWith((src, i, first) => !escapedAt(src, i, first));
const noCloserBlock = plainBlockWith(exactPair);
/** The plain highlight `start()`, `shift` characters late. */
const plainHighlightAt = (shift: number): Ext => ({
  ...highlightExtension,
  start(src: string) {
    const index = src.indexOf('==');
    return index === -1 ? undefined : index + shift;
  },
});
/** `block` with a count of the cuts its `start()` returns. */
const counting = (block: Ext) => {
  let cuts = 0;
  const start = block.start as (this: { lexer: object }, src: string) => number;
  const ext: Ext = {
    ...block,
    start(this: { lexer: object }, src: string) {
      const at = start.call(this, src);
      if (at >= 0) cuts++;
      return at;
    },
  };
  return { ext, cuts: () => cuts };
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

  it('inline start(): 20,000 seeded inputs read as with a plain scan', () => {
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

  it('control: the sweep sees a `$$` in a code span cut (#1781)', () => {
    const blind = plainBlockWith((src, i, first) => exactPair(src, i, first) && src.indexOf('$$', i + 3) !== -1);
    expect(differences(real, parser(blind, mathInlineExtension)).length).toBeGreaterThan(5);
  });

  it('control: the sweep sees a `$$` cut with no closer', () => {
    expect(differences(real, parser(noCloserBlock, mathInlineExtension)).length).toBeGreaterThan(100);
  });

  // The real rule makes no cut here (markdown-block-starts.spec.ts); each refused cut merged back with a line break.
  it('control: on a run of `$` the old rule cuts at almost every `$` and the tokenizer takes none (#1602)', () => {
    const { ext, cuts } = counting(oldPlainBlock);
    const html = parser(ext, mathInlineExtension)('$'.repeat(2_000));
    expect(cuts()).toBeGreaterThan(1_000);
    expect(html).not.toContain('data-type="mathBlock"');
  });
});

describe('the `==highlight==` start() reads as a plain indexOf (#1601)', () => {
  it('20,000 seeded inputs read the same', () => {
    const real = parser(mathBlockExtension, mathInlineExtension);
    const plain = parser(mathBlockExtension, mathInlineExtension, plainHighlightAt(0));
    expect(differences(real, plain).slice(0, 5)).toEqual([]);
  });

  it('control: the sweep sees a highlight start() one character late', () => {
    const real = parser(mathBlockExtension, mathInlineExtension);
    const late = parser(mathBlockExtension, mathInlineExtension, plainHighlightAt(1));
    expect(differences(real, late).length).toBeGreaterThan(50);
  });
});
