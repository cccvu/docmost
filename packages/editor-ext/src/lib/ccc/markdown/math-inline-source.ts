/**
 * CCC #1554 — an inline formula's Markdown: `$…$`, with an empty HTML comment `<!---->` beside a `$` the reader would
 * not take as a delimiter. Fork-owned; used by the `mathInline` rule in markdown/utils/turndown.utils.ts.
 *
 * The reader (math-tokens.ts) opens a formula only at the start of an inline token or after an ASCII space, and closes
 * one only before a non-digit, so a hand-written `$` in prose (a price) stays text. `<!---->` is an inline token of its
 * own that the import drops, so it gives the `$` a token boundary and adds no text. It is written before the opener
 * unless the formula starts its block or follows a space, a hard break or another formula, so it never starts a line
 * (where it would open an HTML block); and after the closer when a digit or another formula follows. Text `$` needs
 * none: Turndown writes it `\$`. Code is written as it is.
 */
import { escapeLabel } from './literal-escape';
import { type TurndownDomNode, adjacentLeaf, isMathInline } from './turndown-node';

export { BLOCK_ELEMENTS } from './turndown-node';

const SEPARATOR = '<!---->';
const TEXT_NODE = 3;

function needsSeparatorBefore(node: TurndownDomNode): boolean {
  const leaf = adjacentLeaf(node, false);
  if (!leaf || leaf.nodeName === 'BR' || isMathInline(leaf)) return false;
  return !(leaf.nodeType === TEXT_NODE && (leaf.nodeValue ?? '').endsWith(' '));
}

function needsSeparatorAfter(node: TurndownDomNode): boolean {
  const leaf = adjacentLeaf(node, true);
  if (!leaf) return false;
  return (
    isMathInline(leaf) ||
    (leaf.nodeType === TEXT_NODE && /^[0-9]/.test(leaf.nodeValue ?? ''))
  );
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
