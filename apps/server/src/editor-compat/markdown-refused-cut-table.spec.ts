/**
 * CCC #1551 — a table never starts at a `$$` or `:::` a refused cut left mid-line (editor-ext
 * `ccc/markdown/block-starts.ts`, `blockStartBounds` table tokenizer). In the production parser a `start()` cuts only
 * where its tokenizer then matches, so no cut is refused; this injects the fault: an extension whose `start()` cuts and
 * whose tokenizer refuses. Fork-owned; it loads only the built editor-ext.
 */
import { createRequire } from 'node:module';
import {
  blockStartBounds,
  calloutStart,
  mathBlockStart,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';

const { Marked } = createRequire(require.resolve('@docmost/editor-ext'))('marked');

/** A parser whose `name` block extension cuts where production's does, and whose tokenizer matches nothing. */
const refusing = (name: string, start: (lexer: object, src: string) => number) => {
  const m = new Marked();
  m.use({
    extensions: [
      {
        name,
        level: 'block',
        start(this: { lexer: object }, src: string) {
          return start(this.lexer, src);
        },
        tokenizer: () => undefined,
      },
    ],
  });
  m.use(blockStartBounds);
  return (s: string): string => String(m.parse(s));
};

describe('a refused cut starts no table (#1551)', () => {
  it.each<[string, string, (lexer: object, src: string) => number, string]>([
    ['callout', 'p\nq :::info x::: b | c\n|---|---|', calloutStart, '<p>p\nq \n:::info x::: b | c\n|---|---|</p>\n'],
    ['mathBlock', 'p\nq $$x$$ b | c\n|---|---|', mathBlockStart, '<p>p\nq \n$$x$$ b | c\n|---|---|</p>\n'],
  ])('%s: the paragraph goes on, no table', (name, markdown, start, html) => {
    const out = refusing(name, start)(markdown);
    expect(out).not.toContain('<table>');
    expect(out).toBe(html);
  });
});
