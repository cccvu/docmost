/**
 * CCC #1551, #1781 — copies of marked 18's block rules that the import parser's bounds read (block-starts.ts,
 * code-fences.ts). Fork-owned. The sticky rules are the part of marked's rule after the indentation the line walk has
 * already measured, anchored at a line's first non-space character, with marked's `$` as the end of that line; the
 * source strings are the paragraph ends block-starts.ts's scans are built from. markdown-callout-fences.spec.ts,
 * markdown-block-starts.spec.ts, markdown-paragraph-ends.spec.ts and markdown-table-interrupt.spec.ts pin them to the
 * installed marked.
 */

/** @internal marked's own block tag list for an HTML block that ends a paragraph (its `paragraph` rule). */
export const HTML_TAGS =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|' +
  'fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|' +
  'menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|' +
  'tr|track|ul';

/** @internal marked's GFM table delimiter row (`gfmTableDelimiter`). */
export const TABLE_DELIMITER =
  String.raw`(?!-[ \t])(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?`;

/** @internal marked's HTML block opener that ends a paragraph or a setext heading's text (`_htmlInterrupt`). */
export const HTML_INTERRUPT =
  String.raw` {0,3}(?:<\/?(?:${HTML_TAGS})(?:[ \t]+|\n|\/?>)|<(?:(?:script|pre|style|textarea)(?:[\s>]|$)|!--)` +
  String.raw`|<\?|<![A-Za-z]|<!\[CDATA\[)`;
/** @internal marked's list item start that ends a paragraph: a non-empty item, `1.` or `1)` if ordered. */
export const LIST_INTERRUPT = String.raw` {0,3}(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]`;
/** @internal marked's GFM table header line (`gfmTableHeader`), which with a delimiter row ends a paragraph. */
export const TABLE_HEADER = String.raw`[^\n ].*`;

/** The end of the line a sticky rule reads. */
const EOL = String.raw`(?=\n|$)`;

/** @internal A fence opener (`fences`): a backtick run with no backtick after it on the line, or a tilde run. */
export const FENCE_OPEN = /(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})/y;
/** @internal An ATX heading opener (`heading`). */
export const HEADING = /#{1,6}(?=[ \t\n]|$)/y;
/** @internal A thematic break (`hr`). */
export const HR = new RegExp(String.raw`(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})${EOL}`, 'y');
/** @internal A setext underline (`lheading`). */
export const SETEXT = new RegExp(String.raw`(?:=+|-+)[ \t]*${EOL}`, 'y');
/** @internal A list item marker (`list`'s bullet), and one that may end a paragraph (`listInterruptsParagraph`). */
export const LIST_MARKER = /(?:[*+-]|\d{1,9}[.)])(?=[ \t\n]|$)/y;
export const LIST_INTERRUPT_MARKER = /(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]/y;
/** @internal A GFM table delimiter row that fills its line (`tableDelimiterRow`). */
export const TABLE_DELIMITER_ROW = new RegExp(String.raw`(?=[- \t]*[:|])[ \t]*${TABLE_DELIMITER}${EOL}`, 'y');
/**
 * @internal Text that may start a block other than a paragraph once its indentation is gone (`listTextInterrupt`),
 * but for its `|` anywhere on the line, which the reader tests on its own.
 */
export const LIST_TEXT_INTERRUPT = new RegExp(
  String.raw`(?:[><]|#{1,6}(?:[ \t]|${EOL})|\x60\x60\x60|~~~|(?:[*+-]|\d{1,9}[.)])(?:[ \t]|${EOL})|(?:=+|-+)[ \t]*${EOL}|(?:[-*_][ \t]*){3,}${EOL})`,
  'y',
);

/**
 * @internal The HTML block openers (`html`, numbered as its alternatives: 1 to 5 end at a marker, 6 and 7 at a blank
 * line). Types 1 to 6 may end a paragraph (`_htmlInterrupt`, whose type 6 needs a character after the tag name).
 */
export const HTML_OPEN: readonly RegExp[] = [
  /<(?:script|pre|style|textarea)(?:[\s>]|$)/iy,
  /<!--/y,
  /<\?/y,
  /<![A-Z]/iy,
  /<!\[CDATA\[/y,
  new RegExp(String.raw`<\/?(?:${HTML_TAGS})(?:[ \t]+|\n|\/?>|$)`, 'iy'),
  new RegExp(
    String.raw`(?:<(?!(?:script|pre|style|textarea)(?![a-z0-9-]))[a-z][a-z0-9-]*` +
      String.raw`(?:[ \t]+[a-zA-Z:_][\w.:-]*(?:[ \t]*=[ \t]*"[^"\n]*"|[ \t]*=[ \t]*'[^'\n]*'|[ \t]*=[ \t]*[^\s"'=<>\x60]+)?)*?` +
      String.raw`[ \t]*\/?>|<\/[a-z][a-z0-9-]*[ \t]*>)(?=[ \t]*(?:\n|$))`,
    'iy',
  ),
];
/** @internal Type 6 where it would end a paragraph: a character must follow the tag name. */
export const HTML_INTERRUPT_6 = new RegExp(String.raw`<\/?(?:${HTML_TAGS})(?:[ \t]+|\n|\/?>)`, 'iy');
const RAW_END_TAGS = ['script>', 'pre>', 'style>', 'textarea>'];
const HTML_END_MARKS = ['-->', '?>', '>', ']]>'];

/**
 * @internal Where an HTML block of type 1 to 5 ends (CommonMark 4.6): the index of the first end marker at or after
 * `from` and the index just past it, or undefined. Type 1 ends at `</script>`, `</pre>`, `</style>` or `</textarea>`,
 * any case; types 2 to 5 at `-->`, `?>`, `>` and `]]>`.
 */
export function htmlEnd(type: number, text: string, from: number): { at: number; end: number } | undefined {
  if (type !== 1) {
    const mark = HTML_END_MARKS[type - 2];
    const at = text.indexOf(mark, from);
    return at === -1 ? undefined : { at, end: at + mark.length };
  }
  for (let at = text.indexOf('</', from); at !== -1; at = text.indexOf('</', at + 2)) {
    for (const tag of RAW_END_TAGS) {
      if (text.slice(at + 2, at + 2 + tag.length).toLowerCase() === tag) return { at, end: at + 2 + tag.length };
    }
  }
  return undefined;
}
