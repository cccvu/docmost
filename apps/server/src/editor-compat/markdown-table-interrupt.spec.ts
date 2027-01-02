/**
 * A paragraph that a table ends reads only the table's header and delimiter row, with stock marked's tokens.
 * Fork-owned. marked's own paragraph rule does this: its table interrupt is the header line and delimiter row, with
 * no rows, so the import parser (editor-ext `ccc/markdown/block-starts.ts`) overrides no paragraph tokenizer, and
 * keeps marked's merge of a paragraph after a refused table header into the one before it (markedjs/marked#4218).
 * Pinned:
 *  - the installed paragraph rule's table interrupt holds no rows group, and the production parser's paragraph
 *    tokenizer is marked's own;
 *  - with no GFM or pedantic, a seeded sweep of block shapes lexes as stock marked, the bounds leaving it to marked;
 *  - the paragraph rule's own matches plus what its table interrupt reads stay a constant per input character at n
 *    and 4n on the production import path; control: the same count with the table rule's rows in the interrupt (the
 *    rule before marked 18) grows with n.
 * Its own file, so its large inputs add to no other spec file's worker heap.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { TABLE_DELIMITER, TABLE_HEADER } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-rules';
import { lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const { Lexer, Marked, Tokenizer, marked } = fromEditorExt('marked');
const PARAGRAPH: RegExp = Lexer.rules.block.gfm.paragraph;
const TABLE: RegExp = Lexer.rules.block.gfm.table;
const HEAD = String.raw` *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})`;
/** The paragraph rule's table interrupt: the header line and delimiter row, then a line break or the end. */
const INTERRUPT = `${HEAD}(?:\\n|$)`;

const md = (markdown: string): string => markdownToHtml(markdown) as string;

describe('the paragraph rule\'s table interrupt reads no rows', () => {
  it('the interrupt is the header line and delimiter row, once, inside the negative lookahead', () => {
    const at = PARAGRAPH.source.indexOf(`|${INTERRUPT}|`);
    expect(at).toBeGreaterThan(PARAGRAPH.source.indexOf('(?:\\n(?!'));
    expect(PARAGRAPH.source.indexOf(`|${INTERRUPT}|`, at + 1)).toBe(-1);
    // The table rule itself reads rows after the same head; the paragraph rule holds none of them.
    expect(TABLE.source.startsWith(`^${HEAD}(?:\\n(`)).toBe(true);
    expect(PARAGRAPH.source).not.toContain(TABLE.source.slice(1));
  });

  it('the production parser reads paragraphs with marked\'s own tokenizer', () => {
    expect(blockStartBounds.tokenizer).not.toHaveProperty('paragraph');
    expect(marked.defaults.tokenizer.paragraph).toBe(Tokenizer.prototype.paragraph);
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

describe('with no GFM or pedantic, the bounds leave every block to marked', () => {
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
});

/**
 * The paragraph rules' work while `convert` runs, per input character: each match's length plus what its table
 * interrupt reads where it ends the paragraph (the table rule's match there, rows included in `ROWS`'s).
 */
function paragraphWorkPerChar(convert: (s: string) => unknown, input: string, rules: RegExp[]) {
  let work = 0;
  const watch = (re: RegExp) => {
    const exec = re.exec;
    const branch = new RegExp(re.source.includes(TABLE.source.slice(1)) ? TABLE.source.slice(1) : INTERRUPT, 'y');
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
  rules.forEach(watch);
  try {
    convert(input);
  } finally {
    for (const re of rules) delete (re as { exec?: unknown }).exec;
  }
  return work / input.length;
}

/** The paragraph rule with the table rule's rows in its interrupt, as marked's rule was before 18. */
const ROWS = new RegExp(PARAGRAPH.source.replace(`|${INTERRUPT}|`, `|${TABLE.source.slice(1)}|`), PARAGRAPH.flags);
/** marked's paragraph tokenizer reading with `ROWS`. */
const withRows = new Marked({ breaks: true });
withRows.use({
  tokenizer: {
    paragraph(this: { lexer: { inline: (s: string) => unknown } }, src: string) {
      const m = ROWS.exec(src);
      if (m === null) return undefined;
      const text = m[1].charAt(m[1].length - 1) === '\n' ? m[1].slice(0, -1) : m[1];
      return { type: 'paragraph', raw: m[0], text, tokens: this.lexer.inline(text) };
    },
  },
});

describe('paragraphs ended by tables stay linear (counted, not timed)', () => {
  const unit = (n: number) => 'p\n|a|b|\n|-|\n'.repeat(n);

  it('the production import path', () => {
    expect(ROWS.source).not.toBe(PARAGRAPH.source);
    for (const input of [unit(1_000), unit(4_000)]) {
      expect(paragraphWorkPerChar(md, input, [PARAGRAPH])).toBeLessThanOrEqual(4);
    }
    expect(md(unit(3))).toBe(new Marked({ breaks: true }).parse(unit(3)));
    // Control: with the rows in the interrupt, each paragraph's end check reads the rows after it again.
    const small = paragraphWorkPerChar((s) => withRows.lexer(s), unit(250), [ROWS]);
    expect(small).toBeGreaterThan(30);
    expect(paragraphWorkPerChar((s) => withRows.lexer(s), unit(1_000), [ROWS])).toBeGreaterThan(3 * small);
  }, 60_000);
});
