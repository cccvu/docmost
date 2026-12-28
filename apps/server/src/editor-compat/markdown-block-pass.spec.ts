/**
 * CCC #1606 — the block `start()`s and the bounded table tokenizer (editor-ext `ccc/markdown/block-starts.ts`) read
 * each block pass from `blockStartBounds`'s own extension, not from the math-block tokenizer: the reading holds with
 * either extension missing and in either registration order, and a parser without `blockStartBounds` throws.
 * Fork-owned; it loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';

const { Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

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
    expect(read('p\nq :::info x::: b | c\n|---|---|')).toBe(`<p>p<br>q </p>\n${CALLOUT('x')}<p> b | c<br>|---|---|</p>\n`);
  });

  it('no table starts right after a block formula on the same line, with no callout extension registered', () => {
    const read = parser([mathBlockExtension], 'first');
    expect(read('p\nq $$x$$ b | c\n|---|---|')).toBe(`<p>p<br>q </p>\n${BLOCK('x')}<p> b | c<br>|---|---|</p>\n`);
  });

  // Without blockStartBounds the `start()`s see no pass: a parser missing it fails loudly instead of misreading.
  it('a parser without blockStartBounds throws at its first paragraph, for either block extension', () => {
    expect(() => parser(ALL, 'none')(String.raw`\$$x$$ y`)).toThrow(/blockStartBounds is not registered/);
    expect(() => parser([calloutExtension], 'none')('p :::info x::: b')).toThrow(/blockStartBounds is not registered/);
    expect(() => parser([mathBlockExtension], 'none')('a b')).toThrow(/blockStartBounds is not registered/);
  });
});
