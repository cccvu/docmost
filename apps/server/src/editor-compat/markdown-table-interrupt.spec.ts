/**
 * A paragraph that a table ends reads only the table's header and delimiter row, with stock marked's tokens.
 * Fork-owned; the bound is the `paragraph` override in editor-ext `ccc/markdown/table-bounds.ts` (`boundedParagraph`).
 *
 * marked's paragraph rule ends a paragraph at a GFM table through a negative lookahead holding the whole table rule,
 * rows included, so each paragraph's end check reads every line after a table that ends it (refused tables in a row
 * are quadratic). Pinned:
 *  - the installed rule's table interrupt ends with a rows group that may match nothing, and the bound removes exactly
 *    that group;
 *  - a seeded sweep of block shapes lexes to the same tokens with marked's own paragraph tokenizer, and, with no GFM
 *    or pedantic, as stock marked, the bound leaving every paragraph to marked;
 *  - the paragraph rule's own matches plus what its table interrupt reads stay a constant per input character at n and
 *    4n on the production import path, while stock marked's grow with n.
 * Its own file, so its large inputs add to no other spec file's worker heap.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import {
  TABLE_DELIMITER,
  TABLE_HEADER,
  boundedParagraph,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/table-bounds';
import { highlightExtension } from '@docmost/editor-ext/dist/lib/ccc/markdown/highlight.marked';
import { lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';
import { calloutExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/callout.marked';
import { mathBlockExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-block.marked';
import { mathInlineExtension } from '@docmost/editor-ext/dist/lib/markdown/utils/math-inline.marked';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const { Lexer, Marked, Tokenizer } = fromEditorExt('marked');
const PARAGRAPH: RegExp = Lexer.rules.block.gfm.paragraph;
const TABLE: RegExp = Lexer.rules.block.gfm.table;
const HEAD = String.raw` *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})(?:`;

const md = (markdown: string): string => markdownToHtml(markdown) as string;

describe('the table interrupt the bound shortens is marked 17\'s own', () => {
  const rows = TABLE.source.slice(`^${HEAD}\\n(`.length, -String.raw`)\n*|$)`.length);

  it('the table rule is the header and delimiter row, then a line break and a rows group, or the end', () => {
    expect(TABLE.source.startsWith(`^${HEAD}\\n(`)).toBe(true);
    expect(TABLE.source.endsWith(String.raw`)\n*|$)`)).toBe(true);
    // The rows group repeats zero or more times as a whole, so it may match nothing.
    expect(rows.startsWith('(?:(?!')).toBe(true);
    expect(rows.endsWith(String.raw`.*(?:\n|$))*`)).toBe(true);
    let depth = 0;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] === '\\') i++;
      else if (rows[i] === '[') {
        while (rows[++i] !== ']') if (rows[i] === '\\') i++;
      }
      else if (rows[i] === '(') depth++;
      else if (rows[i] === ')' && --depth === 0) expect(i).toBe(rows.length - 2);
    }
    expect(depth).toBe(0);
  });

  it('the paragraph rule holds it once, inside its negative lookahead, and the bound removes only its rows group', () => {
    const at = PARAGRAPH.source.indexOf(TABLE.source.slice(1));
    expect(at).toBeGreaterThan(PARAGRAPH.source.indexOf('(?:\\n(?!'));
    expect(PARAGRAPH.source.indexOf(TABLE.source.slice(1), at + 1)).toBe(-1);
    const bounded = boundedParagraph(PARAGRAPH, TABLE);
    expect(bounded.flags).toBe(PARAGRAPH.flags);
    expect(bounded.source).toBe(PARAGRAPH.source.replace(TABLE.source.slice(1), `${HEAD}\\n|$)`));
    expect(bounded.source).not.toContain(rows);
    // Group 1, the paragraph's text, comes before the interrupt.
    expect(PARAGRAPH.source.startsWith('^([^\\n]+(?:\\n(?!')).toBe(true);
  });

  it('a rule of another shape leaves the paragraph to marked', () => {
    // With no GFM table (no GFM, or pedantic), marked's table rule is a no-op object, not a regex.
    expect(boundedParagraph(Lexer.rules.block.normal.paragraph, Lexer.rules.block.normal.table)).toBeNull();
    expect(boundedParagraph(PARAGRAPH, /^ *x/)).toBeNull();
  });
});

function* inputs(seed: number, count: number, pieces: string[], maxPieces: number) {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = '';
    const len = 1 + Math.floor(next() * maxPieces);
    for (let k = 0; k < len; k++) text += pieces[Math.floor(next() * pieces.length)];
    yield text;
  }
}

/** Table, list, HTML, fence, blockquote and setext lines, block formulas and callouts. */
const PIECES = ['\n', '\n', '\n\n', 'p\n', 'a b', ' ', '    ', '\t', '|a|b|\n', 'a|b\n', '|a|\n', '\\|a|b\n', '|-|-|\n',
  '|-|\n', '-|-\n', ':-:|-:\n', '   |:-|\n', '|-|-|-|\n', '- ', '* ', '1. ', '  - ', '> ', '>', '```\n', '~~~\n', '<div>\n',
  '<!-- x\n', '<b>', '# ', '===\n', '---\n', '-\n', '***\n', '$$', '$$x$$', '$$\nx\n$$\n', ':::info ', ':::\n', 'x :::',
  '\u2028', '`|`'];

describe('a seeded sweep against marked\'s own paragraph tokenizer', () => {
  /** The production extensions, with marked's paragraph tokenizer in place of the bound when `stockParagraph`. */
  const parser = (stockParagraph: boolean) => {
    const m = new Marked({ breaks: true });
    m.use({ extensions: [calloutExtension, mathBlockExtension, mathInlineExtension, highlightExtension] });
    m.use(blockStartBounds);
    if (stockParagraph) {
      m.use({
        tokenizer: {
          paragraph(this: unknown, src: string) {
            return Tokenizer.prototype.paragraph.call(this, src);
          },
        },
      });
    }
    return (t: string) => lexWithCallKeys(t, m.defaults);
  };
  const bounded = parser(false);
  const stock = parser(true);
  const texts = [...inputs(53, 20_000, PIECES, 16)];

  it.each([
    ['no GFM', { gfm: false }],
    ['pedantic', { pedantic: true }],
  ])('with %s, 20,000 texts lex as in stock marked', (_, options) => {
    const withBounds = new Marked(options, blockStartBounds);
    const plain = new Marked(options);
    const lex = (t: string) => JSON.stringify(lexWithCallKeys(t, withBounds.defaults));
    const off = texts.filter((t) => lex(t) !== JSON.stringify(plain.lexer(t)));
    expect(off.slice(0, 5)).toEqual([]);
    expect(String(withBounds.parse('a\nb'))).toBe('<p>a\nb</p>\n');
  });

  it('20,000 texts lex to the same tokens', () => {
    const off = texts.filter((t) => JSON.stringify(bounded(t)) !== JSON.stringify(stock(t)));
    expect(off.slice(0, 5)).toEqual([]);
    // Controls: the sweep holds tables, paragraphs a table ends, and block formulas and callouts.
    const types = texts.map((t) => stock(t).map((k: { type: string }) => k.type).join(' '));
    expect(types.filter((t) => t.includes('table')).length).toBeGreaterThan(1_000);
    expect(types.filter((t) => t.includes('paragraph table')).length).toBeGreaterThan(200);
    expect(types.filter((t) => /mathBlock|callout/.test(t)).length).toBeGreaterThan(500);
  });
});

/**
 * The paragraph rule's work while `convert` runs, per input character: each match's length plus what its table
 * interrupt reads where it ends the paragraph (the table rule's match there, rows included in stock's rule).
 */
function paragraphWorkPerChar(convert: (s: string) => unknown, input: string) {
  const bounded = boundedParagraph(PARAGRAPH, TABLE);
  let work = 0;
  const watch = (re: RegExp) => {
    const exec = re.exec;
    const branch = new RegExp(re.source.includes(TABLE.source.slice(1)) ? TABLE.source.slice(1) : `${HEAD}\\n|$)`, 'y');
    re.exec = function (this: RegExp, s: string) {
      const m = exec.call(this, s);
      work += 1 + (m === null ? 0 : m[0].length);
      if (m !== null && s.charCodeAt(m[0].length) === 10) {
        branch.lastIndex = m[0].length + 1;
        work += branch.exec(s)?.[0].length ?? 0;
      }
      return m;
    };
  };
  watch(PARAGRAPH);
  watch(bounded);
  try {
    convert(input);
  } finally {
    delete (PARAGRAPH as { exec?: unknown }).exec;
    delete (bounded as { exec?: unknown }).exec;
  }
  return work / input.length;
}

describe('paragraphs ended by refused tables stay linear (counted, not timed)', () => {
  const unit = (n: number) => 'p\n|a|b|\n|-|\n'.repeat(n);
  const stock = new Marked({ breaks: true });

  it('the production import path', () => {
    for (const input of [unit(1_000), unit(4_000)]) expect(paragraphWorkPerChar(md, input)).toBeLessThanOrEqual(4);
    expect(md(unit(3))).toBe(stock.parse(unit(3)));
    // Control: stock marked's paragraph rule reads the rows after each table again.
    const small = paragraphWorkPerChar((s) => stock.lexer(s), unit(250));
    expect(small).toBeGreaterThan(30);
    expect(paragraphWorkPerChar((s) => stock.lexer(s), unit(1_000))).toBeGreaterThan(3 * small);
  }, 60_000);
});
