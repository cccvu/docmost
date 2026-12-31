/**
 * CCC #1554 — an inline formula's Markdown: `$…$`, with an empty HTML comment `<!---->` beside a `$` the reader would
 * not take as a delimiter. Fork-owned; used by the `mathInline` rule in markdown/utils/turndown.utils.ts.
 *
 * The reader (math-tokens.ts) opens a formula only at the start of an inline token or after an ASCII space, and closes
 * one only before a non-digit, so a hand-written `$` in prose (a price) stays text. `<!---->` is an inline token of its
 * own that the import drops, so it gives the `$` a token boundary and adds no text. It is written before the opener
 * unless the formula starts its block or follows a space, a hard break or another formula, so it never starts a line
 * (where it would open an HTML block); and after the closer when a digit or another formula follows, unless the
 * formula ends a mark or a link whose closing delimiter (`*`, `~~`, `==`, `</sup>`, `](…)`) comes first (#1606). A
 * formula holding only whitespace writes that whitespace, so it counts as text. Text `$` needs none: Turndown writes it
 * `\$`. Code is written as it is.
 *
 * CCC #1654 — whitespace at the edge of the formula's own text is written outside its `$` by Turndown (the node's
 * `flankingWhitespace`), so that whitespace, not the leaf beside it, decides: leading whitespace that ends in an ASCII
 * space needs no separator and any other (a no-break space) needs one, at the block's start too: there the paragraph
 * and heading rules write that whitespace as a character reference (`&#xA0;`, CCC #1713), so the separator never
 * starts a line; trailing whitespace needs none.
 */
import { escapeLabel, stockHref } from './literal-escape';
import { type TurndownDomNode, adjacentLeaf, isMathInline } from './turndown-node';

const SEPARATOR = '<!---->';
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

function needsSeparatorBefore(node: TurndownDomNode): boolean {
  const leading = node.flankingWhitespace?.leading;
  if (leading) return !leading.endsWith(' ');
  const leaf = adjacentLeaf(node, false, { blankFormulas: true });
  const text = leaf && textOf(leaf);
  return text != null && !text.endsWith(' ');
}

function needsSeparatorAfter(node: TurndownDomNode): boolean {
  if (node.flankingWhitespace?.trailing) return false;
  const leaf = adjacentLeaf(node, true, { stopAt: writesCloser, blankFormulas: true });
  if (!leaf || writesCloser(leaf)) return false;
  const text = textOf(leaf);
  return text === null ? isMathInline(leaf) : /^[0-9]/.test(text);
}

/** `content` is the formula's raw text (its rule escapes none): code keeps it as it is, anything else gets `escapeLabel`. */
export function mathInlineMarkdown(
  content: string,
  node: TurndownDomNode,
): string {
  if (node.isCode) return `$${content}$`;
  const formula = `$${escapeLabel(content)}$`;
  return (
    (needsSeparatorBefore(node) ? SEPARATOR : '') +
    formula +
    (needsSeparatorAfter(node) ? SEPARATOR : '')
  );
}
