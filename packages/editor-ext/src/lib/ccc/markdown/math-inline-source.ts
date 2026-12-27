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

interface TurndownDomNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  parentNode: TurndownDomNode | null;
  previousSibling: TurndownDomNode | null;
  nextSibling: TurndownDomNode | null;
  firstChild: TurndownDomNode | null;
  lastChild: TurndownDomNode | null;
  textContent: string | null;
  getAttribute?(name: string): string | null;
  /** Set by Turndown on each node it has reached: not yet on a following sibling. */
  isBlock?: boolean;
  isCode?: boolean;
}

const SEPARATOR = '<!---->';
const TEXT_NODE = 3;

/** @internal Turndown's own block element list (its `isBlock`), for a node it has not reached yet; a spec pins it to
 * the installed Turndown. */
export const BLOCK_ELEMENTS = new Set(
  (
    'ADDRESS ARTICLE ASIDE AUDIO BLOCKQUOTE BODY CANVAS CENTER DD DIR DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER ' +
    'FORM FRAMESET H1 H2 H3 H4 H5 H6 HEADER HGROUP HR HTML ISINDEX LI MAIN MENU NAV NOFRAMES NOSCRIPT OL OUTPUT P ' +
    'PRE SECTION TABLE TBODY TD TFOOT TH THEAD TR UL'
  ).split(' '),
);
const isBlockNode = (node: TurndownDomNode): boolean =>
  node.isBlock ?? BLOCK_ELEMENTS.has(node.nodeName);

const isMathInline = (node: TurndownDomNode): boolean =>
  node.nodeName === 'SPAN' && node.getAttribute?.('data-type') === 'mathInline';
/** A formula Turndown writes: a blank one (no text but whitespace) writes nothing. */
const isWrittenFormula = (node: TurndownDomNode): boolean =>
  isMathInline(node) && /\S/.test(node.textContent ?? '');

/**
 * The leaf next to `node` in its block, in document order (a formula is one leaf), through any inline parents; null
 * at the block's edge. Only non-empty text, a hard break and a written formula count: an element that holds nothing
 * writes nothing or a whole token (an image, a link), which ends where the next token starts, so the walk goes past it
 * and a separator is never written at a line start.
 */
function adjacentLeaf(
  node: TurndownDomNode,
  forward: boolean,
): TurndownDomNode | null {
  let block = node.parentNode;
  while (block && block.isBlock === false) block = block.parentNode;
  let at = node;
  for (;;) {
    let sibling = forward ? at.nextSibling : at.previousSibling;
    while (!sibling) {
      if (!at.parentNode || at.parentNode === block) return null;
      at = at.parentNode;
      sibling = forward ? at.nextSibling : at.previousSibling;
    }
    if (isBlockNode(sibling)) return null;
    at = sibling;
    for (
      let child = forward ? at.firstChild : at.lastChild;
      child && !isMathInline(at);
      child = forward ? at.firstChild : at.lastChild
    ) {
      at = child;
    }
    if (
      (at.nodeType === TEXT_NODE && at.nodeValue) ||
      at.nodeName === 'BR' ||
      isWrittenFormula(at)
    )
      return at;
  }
}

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
