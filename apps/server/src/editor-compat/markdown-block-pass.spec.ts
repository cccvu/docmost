/**
 * CCC #1606 — the block `start()`s and the bounded table tokenizer (editor-ext `ccc/markdown/block-starts.ts`) read
 * each block pass from `blockStartBounds`'s own extension, not from the math-block tokenizer: the reading holds with
 * either extension missing and in either registration order, and a parser without `blockStartBounds` throws.
 * Its memos are kept per `blockTokens` call through the `provideLexer` hook it carries (`ccc/markdown/lexer-calls.ts`):
 * the production parser lexes with it, it is the only `provideLexer`, and it changes no token.
 * Fork-owned; it loads only the built editor-ext.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { keyedCalls, lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';

const { Marked, Tokenizer, marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

type Ext = Record<string, unknown>;
const ALL: Ext[] = [calloutExtension, mathBlockExtension, mathInlineExtension, highlightExtension];
/** A marked instance like the production one (`marked.utils.ts`), with `blockStartBounds` before, after or absent. */
const parser = (extensions: Ext[], bounds: 'first' | 'last' | 'none') => {
  const m = new Marked();
  if (bounds === 'first') m.use(blockStartBounds);
  m.use({ extensions });
  if (bounds === 'last') m.use(blockStartBounds);
  m.setOptions({ breaks: true });
  return (s: string): string => String(m.parse(s));
};

const BLOCK = (x: string) => `<div data-type="mathBlock" data-katex="true">${x}</div>`;
const CALLOUT = (x: string) => `<div data-type="callout" data-callout-type="info"><p>${x}</p>\n</div>`;

/** Inputs whose reading depends on the recorded pass: an escaped `$$` at a paragraph's start, a table after a cut. */
const INPUTS = [
  String.raw`\$$x$$ y`,
  String.raw`a $$x$$ b \$$ c`,
  'p\nq $$x$$ b | c\n|---|---|',
  'p\nq :::info x::: b | c\n|---|---|',
  'a $$x$$\n| b | c |\n|---|---|\n| d | e |',
  'Title :::info x::: y\n===',
  '> a\nc | d\n> |---|---|',
];

describe('block cuts read their pass from blockStartBounds alone (#1606)', () => {
  it.each(INPUTS)('%j reads as in production with blockStartBounds registered first or last', (markdown) => {
    const html = markdownToHtml(markdown) as string;
    expect(parser(ALL, 'first')(markdown)).toBe(html);
    expect(parser(ALL, 'last')(markdown)).toBe(html);
  });

  it('an escaped `$$` starting a paragraph opens nothing without the math-block tokenizer writing state', () => {
    expect(parser(ALL, 'last')(String.raw`\$$x$$ y`)).not.toContain('data-type="mathBlock"');
  });

  it('no table starts right after a callout on the same line, with no math-block extension registered', () => {
    const read = parser([calloutExtension], 'last');
    expect(read('p\nq :::info x::: b | c\n|---|---|')).toBe(`<p>p<br>q </p>\n${CALLOUT('x')}<p>b | c<br>|---|---|</p>\n`);
  });

  it('no table starts right after a block formula on the same line, with no callout extension registered', () => {
    const read = parser([mathBlockExtension], 'first');
    expect(read('p\nq $$x$$ b | c\n|---|---|')).toBe(`<p>p<br>q </p>\n${BLOCK('x')}<p>b | c<br>|---|---|</p>\n`);
  });

  // Without blockStartBounds the `start()`s see no pass: a parser missing it fails loudly instead of misreading.
  it('a parser without blockStartBounds throws at its first paragraph, for either block extension', () => {
    expect(() => parser(ALL, 'none')(String.raw`\$$x$$ y`)).toThrow(/blockStartBounds is not registered/);
    expect(() => parser([calloutExtension], 'none')('p :::info x::: b')).toThrow(/blockStartBounds is not registered/);
    expect(() => parser([mathBlockExtension], 'none')('a b')).toThrow(/blockStartBounds is not registered/);
  });
});

describe('memos are kept per blockTokens call through the one provideLexer hook', () => {
  it('the production parser (the import path\'s markdownToHtml) lexes with call keys', () => {
    const before = keyedCalls();
    markdownToHtml('> a\nb\n\n- c\n  d');
    expect(keyedCalls() - before).toBeGreaterThanOrEqual(4);
    // marked keeps the last provideLexer registered: block parsing must still get this one.
    expect(marked.defaults.hooks.block).toBe(true);
    expect(marked.defaults.hooks.provideLexer()).toBe(lexWithCallKeys);
  });

  it('no other editor-ext, server or client source registers a provideLexer', () => {
    // The client's Markdown paste uses the same global `marked`.
    const client = join(__dirname, '../../../client/src');
    expect(existsSync(join(client, 'main.tsx'))).toBe(true);
    const roots = [join(require.resolve('@docmost/editor-ext'), '../../src'), join(__dirname, '..'), client];
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(full);
        } else if (/\.tsx?$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name)) {
          // A definition (`provideLexer(` or `provideLexer:`), not a mention in a comment.
          if (/provideLexer\s*[(:]/.test(readFileSync(full, 'utf8'))) found.push(entry.name);
        }
      }
    };
    roots.forEach(walk);
    expect(found).toEqual(['lexer-calls.ts']);
  });

  const PIECES = ['\n', '\n', '\n\n', ' ', '  ', 'a', 'b c', '> ', '>', '- ', '  - ', '1. ', '* ', '|a|b|', '|-|', '|-|-|',
    ':-', '===', '---', '$$', '$', '$$$', '\\', ':::info ', ':::', 'x', '    ', '```'];
  function* inputs(seed: number, count: number) {
    let s = seed;
    const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
    for (let n = 0; n < count; n++) {
      let text = '';
      const len = 1 + Math.floor(next() * 30);
      for (let k = 0; k < len; k++) text += PIECES[Math.floor(next() * PIECES.length)];
      yield text;
    }
  }

  // `lexer()` skips hooks: the same parser with no call keys or frames, its memos keyed by their fallbacks. The table
  // bound reads the call's string, so without a key marked decides the table; marked's own table is used on both sides.
  it('20,000 seeded inputs lex to the same tokens with and without call keys', () => {
    const m = new Marked();
    m.use({ extensions: ALL });
    m.use(blockStartBounds);
    m.use({
      tokenizer: {
        table(this: unknown, src: string) {
          return Tokenizer.prototype.table.call(this, src);
        },
      },
    });
    m.setOptions({ breaks: true });
    const texts = [...inputs(1756, 20_000)];
    const off = texts.filter((t) => JSON.stringify(lexWithCallKeys(t, m.defaults)) !== JSON.stringify(m.lexer(t)));
    expect(off.slice(0, 5)).toEqual([]);
    // Control: the sweep holds blockquotes with lazy lines, whose chunks only call keys tell apart.
    const lazy = texts.filter((t) =>
      m.lexer(t).some((b: { type: string; raw: string }) => b.type === 'blockquote' && /\n(?! {0,3}>)/.test(b.raw)),
    );
    expect(lazy.length).toBeGreaterThan(500);
  });

  // A token's `raw` grows by appending (a lazy blockquote's paragraph), and reading it back copies it each time.
  it('the table bound reads no token\'s raw', () => {
    const table = (blockStartBounds.tokenizer as { table(this: unknown, src: string): unknown }).table;
    const count = (bound: (this: { lexer: { state: { lastToken?: { raw: string } } } }, src: string) => unknown) => {
      let armed = false;
      let reads = 0;
      let calls = 0;
      const watched = new WeakSet<object>();
      const watch = (t: { raw: string } | undefined) => {
        if (t === undefined || watched.has(t)) return;
        watched.add(t);
        let value = t.raw;
        Object.defineProperty(t, 'raw', {
          get: () => (armed && reads++, value),
          set: (v: string) => (value = v),
          enumerable: true,
          configurable: true,
        });
      };
      const m = new Marked();
      m.use({ extensions: ALL });
      m.use({
        ...blockStartBounds,
        tokenizer: {
          ...blockStartBounds.tokenizer,
          table(this: { lexer: { state: { lastToken?: { raw: string } } } }, src: string) {
            calls++;
            armed = true;
            try {
              return bound.call(this, src);
            } finally {
              armed = false;
            }
          },
        },
      });
      m.use({
        extensions: [
          {
            name: 'watchRaw',
            level: 'block',
            tokenizer(_src: string, tokens: Array<{ raw: string }>) {
              watch(tokens[tokens.length - 1]);
              return undefined;
            },
          },
        ],
      });
      m.setOptions({ breaks: true });
      const html = String(m.parse('> x\nb\n'.repeat(50) + '\n> $$y$$ c\nd\n\np\nq $$x$$ a|b\n-|-\n'));
      return { reads, calls, html };
    };
    const bounded = count(table);
    expect(bounded.calls).toBeGreaterThan(40);
    expect(bounded.reads).toBe(0);
    expect(bounded.html).not.toContain('<table>');
    // Control: a bound that reads the last token's raw is counted.
    const rawReader = count(function (src) {
      void this.lexer.state.lastToken?.raw;
      return table.call(this, src);
    });
    expect(rawReader.reads).toBeGreaterThan(40);
  });

  it('without a call key the table bound leaves the table to marked, and with one it refuses it mid-line', () => {
    const input = 'p\nq $$x$$ b | c\n|---|---|';
    const types = (tokens: { type: string }[]) => tokens.map((t) => t.type).join(' ');
    expect(types(lexWithCallKeys(input, marked.defaults))).toBe('paragraph mathBlock paragraph');
    expect(types(marked.lexer(input))).toBe('paragraph mathBlock table');
  });
});
