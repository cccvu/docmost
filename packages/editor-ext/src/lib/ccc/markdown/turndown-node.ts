/**
 * CCC #145, #1554, #1600, #1603, #1654 — Turndown DOM helpers: `<details>` helpers that never parse a new document,
 * the leaf walker (`adjacentLeaf`) and the flags Turndown sets on a node. Fork-owned.
 *
 * Upstream's `<details>` rule passed its summary (and each child) to Turndown as an HTML string, and in Node Turndown
 * parses a string with `new JSDOM(…)` and never closes it: N toggles left N × (M + 1) unreleased windows inside one
 * conversion, the accumulation #699 removed from the export. The rule now hands Turndown no string: it writes the
 * summary element itself (`summaryHtml`, #1415) and uses the content Turndown already converted (#756; details.ts).
 */

/**
 * The `<details>` element's own `<summary>` (a direct child), as upstream's `querySelector(':scope > summary')` found
 * it, without a selector query: in jsdom one keeps the whole document reachable until the event loop turns, even after
 * `window.close()` (the #699 release; see strip-colgroup.ts).
 */
export function summaryOf(details: Element): Element | null {
  return Array.from(details.children).find((child) => child.nodeName === "SUMMARY") ?? null;
}

/** A DOM node as Turndown's rules see it. */
export interface TurndownDomNode {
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
  /** Set by Turndown, like `isBlock`: only whitespace, no void or meaningful-when-blank element; it writes nothing. */
  isBlank?: boolean;
  /** Set by Turndown, like `isBlock`: the whitespace it writes outside the node's replacement (none for a block). */
  flankingWhitespace?: { leading: string; trailing: string };
}

const TEXT_NODE = 3;

/** @internal Turndown's own block element list (its `isBlock`), for a node it has not reached yet; a spec pins it to
 * the installed Turndown. */
export const BLOCK_ELEMENTS = new Set(
  (
    "ADDRESS ARTICLE ASIDE AUDIO BLOCKQUOTE BODY CANVAS CENTER DD DIR DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER " +
    "FORM FRAMESET H1 H2 H3 H4 H5 H6 HEADER HGROUP HR HTML ISINDEX LI MAIN MENU NAV NOFRAMES NOSCRIPT OL OUTPUT P " +
    "PRE SECTION TABLE TBODY TD TFOOT TH THEAD TR UL"
  ).split(" "),
);
/** Whether Turndown takes `node` as a block, whether or not it has reached it. */
export const isBlockNode = (node: TurndownDomNode): boolean =>
  node.isBlock ?? BLOCK_ELEMENTS.has(node.nodeName);

export const isMathInline = (node: TurndownDomNode): boolean =>
  node.nodeName === "SPAN" && node.getAttribute?.("data-type") === "mathInline";
/** A formula Turndown writes as `$…$`: a blank one (no text but whitespace) writes at most that whitespace. */
const isWrittenFormula = (node: TurndownDomNode): boolean =>
  isMathInline(node) && /\S/.test(node.textContent ?? "");

/**
 * The leaf next to `node` in its block, in document order (a formula is one leaf), through any inline parents; null
 * at the block's edge. Only non-empty text, a hard break and a written formula count: an element that holds nothing
 * writes nothing or a whole token (an image, a link), which ends where the next token starts, so the walk goes past it
 * and a separator is never written at a line start.
 * The walk climbs through the ancestors Turndown has marked inline; before Turndown runs (a DOM pre-pass) none is
 * marked, so pass `isBlock: isBlockNode`. With `stopAt`, climbing out of a parent it accepts returns that parent: what
 * the parent writes at its own edge, not a leaf, lies next to `node`.
 * With `blankFormulas`, a formula holding only whitespace is a leaf too: Turndown writes that whitespace in its place
 * (its whitespace collapse, which runs before any rule, has already emptied one that follows a space).
 */
export function adjacentLeaf(
  node: TurndownDomNode,
  forward: boolean,
  {
    isBlock = (n: TurndownDomNode) => n.isBlock !== false,
    stopAt,
    blankFormulas = false,
  }: {
    isBlock?: (node: TurndownDomNode) => boolean;
    stopAt?: (node: TurndownDomNode) => boolean;
    blankFormulas?: boolean;
  } = {},
): TurndownDomNode | null {
  let block = node.parentNode;
  while (block && !isBlock(block)) block = block.parentNode;
  let at = node;
  for (;;) {
    let sibling = forward ? at.nextSibling : at.previousSibling;
    while (!sibling) {
      if (!at.parentNode || at.parentNode === block) return null;
      at = at.parentNode;
      if (stopAt?.(at)) return at;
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
      at.nodeName === "BR" ||
      (blankFormulas ? isMathInline(at) && !!at.textContent : isWrittenFormula(at))
    )
      return at;
  }
}
