/**
 * CCC #1554 — an inline formula's Markdown: `$…$`, with an empty HTML comment `<!---->` beside a `$` the reader would
 * not take as a delimiter. Fork-owned; used by the `mathInline` rule in markdown/utils/turndown.utils.ts.
 *
 * The reader (math-tokens.ts) opens a formula only at the start of an inline token or after an ASCII space, never at a
 * `$` right after an unescaped `$`, and closes one only before a character that is neither a digit nor a `$`, so a
 * hand-written `$` in prose (a price) stays text. `<!---->` is an inline token of its
 * own that the import drops, so it gives the `$` a token boundary and adds no text. It is written before the opener
 * unless the formula starts its block or follows a space, a hard break or another formula (the formula's own leading
 * whitespace decides instead, below), so it never starts a line (where it would open an HTML block); and after the
 * closer when a digit follows, or another formula whose text does not start with whitespace (that whitespace is written
 * between them, CCC #1714), unless the formula ends a mark or a link whose closing delimiter (`*`, `~~`, `==`,
 * `</sup>`, `](…)`) comes first (#1606). A formula holding only whitespace writes that whitespace, so it counts as
 * text. Text `$` needs none: Turndown writes it `\$`. Code is written as it is.
 *
 * CCC #1654 — whitespace at the edge of the formula's own text is written outside its `$` by Turndown (the node's
 * `flankingWhitespace`), so that whitespace, not the leaf beside it, decides: leading whitespace that ends in an ASCII
 * space needs no separator and any other (a no-break space) needs one; trailing whitespace needs none. At the block's
 * start, only in a paragraph or a heading: their rules write that whitespace as a character reference (`&#xA0;`,
 * CCC #1713), which keeps the separator off the line start. In any other block (direct HTML: a bare `<div>` or `<td>`)
 * the reader may trim the whitespace there or keep it, so the separator is an empty `<span></span>` instead, which
 * opens no HTML block at a line start. The same holds for whitespace written by leaves of their own before the formula
 * (text, a blank formula, or a hard break) back to the block start.
 */
import { escapeLabel, stockHref } from './literal-escape';
import { WRITES_LEADING_REFERENCE } from './paragraph-markdown';
import { type TurndownDomNode, adjacentLeaf, isMathInline } from './turndown-node';

const SEPARATOR = '<!---->';
/** The separator where it may start a line: an open tag followed by more than whitespace opens no HTML block. */
const LINE_START_SEPARATOR = '<span></span>';
const TEXT_NODE = 3;
const WRITES_CLOSER = new Set(['EM', 'I', 'STRONG', 'B', 'DEL', 'S', 'STRIKE', 'MARK', 'SUP', 'SUB']);
/** A parent that writes a closing delimiter right after its content: a mark, or a link Turndown keeps the href of. */
const writesCloser = (node: TurndownDomNode): boolean =>
  WRITES_CLOSER.has(node.nodeName) ||
  (node.nodeName === 'A' && stockHref(node.getAttribute?.('href') ?? '') !== '');

/** The text a leaf writes (a blank formula writes its whitespace), or null for a formula, a break or a parent. */
function textOf(leaf: TurndownDomNode): string | null {
  if (leaf.nodeType === TEXT_NODE) return leaf.nodeValue ?? '';
  if (isMathInline(leaf) && !/\S/.test(leaf.textContent ?? '')) return leaf.textContent ?? '';
  return null;
}

/** Whether `node`'s block is written by the paragraph or heading rule, which writes a leading space as a reference. */
function writesLeadingReference(node: TurndownDomNode): boolean {
  let at = node.parentNode;
  while (at !== null && at.isBlock === false) at = at.parentNode;
  return at !== null && WRITES_LEADING_REFERENCE.has(at.nodeName);
}

/** Whether `leaf` and every leaf before it in its block write only whitespace (text, a blank formula, a hard break). */
function blankFromBlockStart(leaf: TurndownDomNode): boolean {
  for (let at: TurndownDomNode | null = leaf; at !== null; at = adjacentLeaf(at, false, { blankFormulas: true })) {
    if (at.nodeName === 'BR') continue;
    const text = textOf(at);
    if (text === null || /\S/.test(text)) return false;
  }
  return true;
}

function separatorBefore(node: TurndownDomNode): string {
  const leading = node.flankingWhitespace?.leading;
  const leaf = adjacentLeaf(node, false, { blankFormulas: true });
  if (leading) {
    if (leading.endsWith(' ')) return '';
  } else {
    const text = leaf && textOf(leaf);
    if (text == null || text.endsWith(' ')) return '';
  }
  if (leaf !== null && !blankFromBlockStart(leaf)) return SEPARATOR;
  return writesLeadingReference(node) ? SEPARATOR : LINE_START_SEPARATOR;
}

function needsSeparatorAfter(node: TurndownDomNode): boolean {
  if (node.flankingWhitespace?.trailing) return false;
  const leaf = adjacentLeaf(node, true, { stopAt: writesCloser, blankFormulas: true });
  if (!leaf || writesCloser(leaf)) return false;
  const text = textOf(leaf);
  return text === null ? isMathInline(leaf) && !/^\s/.test(leaf.textContent ?? '') : /^[0-9]/.test(text);
}

/** `content` is the formula's raw text (its rule escapes none): code keeps it as it is, anything else gets `escapeLabel`. */
export function mathInlineMarkdown(
  content: string,
  node: TurndownDomNode,
): string {
  if (node.isCode) return `$${content}$`;
  const formula = `$${escapeLabel(content)}$`;
  return (
    separatorBefore(node) +
    formula +
    (needsSeparatorAfter(node) ? SEPARATOR : '')
  );
}
