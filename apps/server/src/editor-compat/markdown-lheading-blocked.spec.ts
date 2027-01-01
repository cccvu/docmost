/**
 * The import parser's copy of marked 18's `lheadingBlocked` (editor-ext `ccc/markdown/lheading-blocked.ts`) clears it
 * where marked does. Fork-owned; it loads only the built editor-ext. Counted, never timed.
 *
 * In a list item, after a text line that could start a setext heading and did not, no later line of that text starts
 * one, until something ends the text. Pinned, each against stock marked:
 *  - the continuation reset: a definition appended to the text whose lines hold a line that ends it (here a heading
 *    line in the label);
 *  - the table-stop reset: a table marked's `lheading` found in the heading's text, once the text has passed it (here
 *    inside a definition's title);
 *  - the line-interrupt reset: no text line reaches it, because marked's own tokenizers take every line-interrupt
 *    shape first. A block sweep and a list-item generator never fire it while the generator fires the other two, and
 *    marked's `Lexer.blockTokens` still holds the lines the copy keeps, so a marked bump that drops them fails here.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const { Marked, marked } = fromEditorExt('marked');

const md = (markdown: string): string => markdownToHtml(markdown) as string;
const stock = new Marked();
stock.setOptions({ breaks: true });

/** A token list's block structure: each block's type and raw text, and the blocks inside a list or blockquote. */
type Shape = Array<[string, string, Shape | Shape[] | 0]>;
const shape = (tokens: Array<Record<string, any>>): Shape =>
  tokens.map((t) => [
    t.type,
    t.raw,
    t.type === 'list' ? t.items.map((i) => shape(i.tokens)) : t.type === 'blockquote' ? shape(t.tokens) : 0,
  ]);
const sameAsStock = (t: string) =>
  JSON.stringify(shape(lexWithCallKeys(t, marked.defaults))) === JSON.stringify(shape(stock.lexer(t)));

type Resets = 'contInterruptResets' | 'lineInterruptResets' | 'tableStopResets';
/** How often each reset fired while the import parser lexed `texts`, and the texts that lex unlike stock marked. */
function lexed(texts: Iterable<string>) {
  const before = blockStartCounts();
  const off: string[] = [];
  for (const t of texts) if (!sameAsStock(t)) off.push(t);
  const after = blockStartCounts();
  const fired = (k: Resets) => after[k] - before[k];
  return {
    off: off.slice(0, 5),
    cont: fired('contInterruptResets'),
    line: fired('lineInterruptResets'),
    table: fired('tableStopResets'),
  };
}

describe('a reset the copy makes where marked does', () => {
  it('continuation: a definition with a heading line in its label ends the text, so the next line is a heading', () => {
    const input = '- a\n  b\n  [l\n  # h]: u\n  x\n  =\n';
    expect(lexed([input])).toEqual({ off: [], cont: 1, line: 0, table: 0 });
    expect(md(input)).toBe('<ul>\n<li>a<br>b<br>[l<br># h]: u<h1>x</h1>\n</li>\n</ul>\n');
  });

  it('table stop: past a table in a definition\'s title, which marked\'s lheading found, the next line is a heading', () => {
    const input = "- a\n  [l]: u 'x\n  |a|b|\n  |-|-|\n  '\n  c\n  =\n";
    expect(lexed([input])).toEqual({ off: [], cont: 0, line: 0, table: 1 });
    expect(md(input)).toBe("<ul>\n<li>a<br>[l]: u &#39;x<br>|a|b|<br>|-|-|<br>&#39;<h1>c</h1>\n</li>\n</ul>\n");
  });
});

function* inputs(seed: number, count: number, pieces: string[], maxPieces: number, prefix = () => '') {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = prefix();
    const len = 1 + Math.floor(next() * maxPieces);
    for (let k = 0; k < len; k++) text += pieces[Math.floor(next() * pieces.length)];
    yield text;
  }
}
/** markdown-paragraph-ends.spec.ts's block sweep: lines of every block kind. */
const PIECES = ['\n', '\n', '\n', '\n\n', ' ', '    ', '\t', 'a', 'b c', '=', '===', '-', '---', '***', '___', '_ _ _',
  '* ', '*\t', '- ', '+ ', '1. ', '1)\t', '2. ', '  - ', '#', '# ', '>', '> ', '```', '~~~', '<div a', '<div>', '<!--',
  '<x>', '|', '|a|b|', '|-|', '|-|-|', ':-', ' | ', '\u2028', '\n|a|b|\n|-|\n'];
/** List-item lines: text, every line-interrupt shape (HTML in both cases), definition pieces and table rows. */
const ITEM_LINES = ['a', 'b c', '=', '-', '---', '# h', '#', '> q', '- x', '1. x', '2. x', '* ', '```', '~~~', '<div>',
  '<DIV>', '<x>', '<!--', '<?', '<![CDATA[', '[l]: u', "[l]: u 't", '[l', 'l]: u', '"', "'", '|a|b|', '|-|-|', '|-|',
  ':-', '    c', '\u2028', ' ', '\t', '***', '<pre>', '</div>', '<script'].flatMap((line) =>
  ['\n  ', '\n  ', '\n  ', '\n\n  ', '\n   ', '\n      ', '\n\t'].map((start) => start + line),
);

describe('the line-interrupt reset: marked\'s own tokenizers take every line-interrupt shape first', () => {
  it('20,000 block texts and 60,000 list items lex as in stock marked and never fire it; controls fire the others', () => {
    const sweep = lexed(inputs(1718, 20_000, PIECES, 30));
    let s = 7;
    const marker = () => ['- ', '1. ', '* ', '- - '][(s = (s * 31 + 7) % 1009) % 4] + 'a';
    const items = lexed(inputs(7, 60_000, ITEM_LINES, 14, marker));
    expect([sweep.off, items.off]).toEqual([[], []]);
    expect([sweep.line, items.line]).toEqual([0, 0]);
    expect(items.cont).toBeGreaterThan(20);
    expect(items.table).toBeGreaterThan(0);
  });

  // The copy keeps this reset line for line so that it stays marked's; this pins marked's own to the installed build.
  it('the installed marked\'s Lexer.blockTokens still clears lheadingBlocked at a line interrupt', () => {
    const map = JSON.parse(readFileSync(`${fromEditorExt.resolve('marked')}.map`, 'utf8'));
    const lexer: string = map.sourcesContent[map.sources.findIndex((s: string) => s.endsWith('src/Lexer.ts'))];
    const flat = (code: string) => code.replace(/\s+/g, ' ');
    expect(flat(lexer)).toContain(flat(`
      if (lheadingBlocked) {
        if (other.lheadingLineInterrupt.test(token.raw)) {
          lheadingBlocked = false;
        }
      } else if (!other.lheadingStartBlocker.test(token.raw)
        && !other.lheadingLineInterrupt.test(token.raw)) {
        lheadingBlocked = true;
      }`));
  });
});
