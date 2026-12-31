/**
 * marked's GFM table, read only as far as its header line and delimiter row where that decides: a table marked's
 * tokenizer refuses by its cell counts, and a paragraph that a table ends. Fork-owned; carried by `blockStartBounds`
 * (block-starts.ts), which also uses the shapes below to stop its scans at a table.
 */
import type { Rules, TokenizerObject } from 'marked';

/** @internal marked 17's GFM table header line and delimiter row, which together end a paragraph; a spec pins them. */
export const TABLE_HEADER = String.raw`[^\n ].*`;
export const TABLE_DELIMITER = String.raw`(?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?`;
/** A table's header line and delimiter row as marked's table rule reads them, without its rows. */
const TABLE_HEAD = new RegExp(String.raw`^ *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})(?:\n|$)`);

/**
 * Whether marked's table tokenizer refuses the table with this header line and delimiter row (its `splitCells`);
 * false, leaving the table to marked, when a rule it reads is missing.
 */
function tableRefused(header: string, delimiter: string, other: Rules['other']): boolean {
  const { tableDelimiter, findPipe, splitPipe, tableAlignChars } = other;
  if (![tableDelimiter, findPipe, splitPipe, tableAlignChars].every((r) => r instanceof RegExp)) return false;
  if (!tableDelimiter.test(delimiter)) return true;
  const cells = header
    .replace(findPipe, (_pipe: string, at: number, line: string) => {
      let escaped = false;
      for (let i = at - 1; i >= 0 && line[i] === '\\'; i--) escaped = !escaped;
      return escaped ? '|' : ' |';
    })
    .split(splitPipe);
  if (!cells[0].trim()) cells.shift();
  if (cells.length > 0 && !cells.at(-1)?.trim()) cells.pop();
  return cells.length !== delimiter.replace(tableAlignChars, '').split('|').length;
}

/**
 * Whether marked's table tokenizer refuses the table at the start of `src`. marked matches a table's rows before it
 * compares the header's and delimiter row's cell counts, so a refused table would read every line after it, again
 * from each one; this reads only the header line and delimiter row.
 */
export function refusesTable(src: string, other: Rules['other']): boolean {
  const head = TABLE_HEAD.exec(src);
  return head !== null && tableRefused(head[1], head[2], other);
}

/**
 * @internal marked's paragraph rule with its table interrupt's rows group removed, or null when the installed rules
 * do not read as expected (with no GFM table, `table` is not a regex). The interrupt sits in a negative lookahead and
 * its rows may match none, so after a delimiter row `\n(rows)\n*|$` and `\n|$` match at the same places and the rule
 * matches the same text; with the rows, each paragraph's end check reads every line after a table that ends it. A
 * spec pins the installed source.
 */
const paragraphs = new WeakMap<RegExp, { table: RegExp; bounded: RegExp | null }>();
const TABLE_ROWS_FROM = String.raw` *(${TABLE_HEADER})\n {0,3}(${TABLE_DELIMITER})(?:\n(`;
export function boundedParagraph(paragraph: unknown, table: unknown): RegExp | null {
  if (!(paragraph instanceof RegExp) || !(table instanceof RegExp)) return null;
  const known = paragraphs.get(paragraph);
  if (known?.table === table) return known.bounded;
  let bounded: RegExp | null = null;
  const rule = table.source;
  const tail = String.raw`)\n*|$)`;
  if (rule.startsWith(`^${TABLE_ROWS_FROM}`) && rule.endsWith(tail)) {
    const [before, ...after] = paragraph.source.split(rule.slice(1));
    if (after.length === 1) {
      const head = TABLE_ROWS_FROM.slice(0, -'\\n('.length);
      bounded = new RegExp(before + head + String.raw`\n|$)` + after[0], paragraph.flags);
    }
  }
  paragraphs.set(paragraph, { table, bounded });
  return bounded;
}

/** The `paragraph` tokenizer override: marked's own with `boundedParagraph`'s rule, or marked's (false) without one. */
export const paragraphBounds: Pick<TokenizerObject, 'paragraph'> = {
  paragraph(src) {
    const rule = boundedParagraph(this.rules.block.paragraph, this.rules.block.table);
    if (rule === null) return false;
    const m = rule.exec(src);
    if (m === null) return undefined;
    const text = m[1].charAt(m[1].length - 1) === '\n' ? m[1].slice(0, -1) : m[1];
    return { type: 'paragraph', raw: m[0], text, tokens: this.lexer.inline(text) };
  },
};
