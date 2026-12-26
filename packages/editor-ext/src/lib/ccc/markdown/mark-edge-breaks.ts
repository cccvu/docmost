/**
 * CCC #1502, #1573, #1581 — a hard break at the edge of an italic, bold, strike or highlight run, of a link label
 * (`outsideEdgeBreaks`, used by `linkRule` in literal-escape.ts) or of a paragraph, and every hard break in a heading,
 * is written as inline `<br>`. Fork-owned; installed in markdown/utils/turndown.utils.ts. Tag-like text a break splits
 * is escaped afterwards, per paragraph and heading (paragraph-markdown.ts, CCC #1582).
 *
 * Turndown writes a `<br>` as two spaces and a newline and wraps a mark's content as it is, so a run that starts with a
 * break leaves its opening delimiter alone at the end of a line (`*  \nb*`), and one that ends with a break puts its
 * closing delimiter at the start of the next line. CommonMark reads a line `*` as an empty bullet item, a line `***`
 * (bold italic) as a thematic break and a line `==` as a heading underline, and a strike's `~~` cannot close across the
 * line, so a Markdown read-back changes the block structure or the marks. These rules write the run's leading and
 * trailing breaks outside its delimiters as inline `<br>`, which adds no newline: no delimiter starts or ends a line,
 * and no break meets a sibling's break as a blank line. In a GFM table row `collapseTableCellBreaks` turns that `<br>`
 * into a space, as it does every cell break. The break itself reads back without the mark (a break shows no mark). A
 * run that holds only breaks is written as those `<br>`, so the text on either side stays apart.
 *
 * A paragraph's leading and trailing breaks are written the same way (`blockEdgeBreaks`): as two spaces and a newline
 * the read-back trims them away. A line `<br>b` or `a<br>` is inline HTML, not an HTML block, since text shares the
 * line with the tag. A paragraph that holds only breaks is dropped, as an empty one is. An ATX heading is one line, so
 * a break anywhere in it would end the heading: every break in a heading (outside code) is written as `<br>`, and a
 * heading that holds only breaks keeps them.
 *
 * The mark rules are Turndown's `emphasis`, `strong` and `highlight` (@joplin/turndown 4.0.82) and the GFM plugin's
 * `strikethrough` with that one change, and the break rule is its `lineBreak` with the heading case added; installed
 * after the plugins so the strike rule wins. Linear.
 */

interface MarkNode {
  isCode?: boolean;
  nodeName?: string;
  parentNode?: MarkNode | null;
  /** Set by Turndown on each node it has entered. */
  isBlock?: boolean;
}

interface MarkOptions {
  br: string;
  emDelimiter: string;
  strongDelimiter: string;
}

interface MarkRuleTurndown {
  addRule(
    key: string,
    rule: {
      filter: string[];
      replacement(content: string, node: MarkNode, options: MarkOptions, previousNode?: MarkNode | null): string;
    },
  ): unknown;
}

/**
 * The breaks at either edge of `content` and the text between them. A break in Turndown's output is `br + "\n"`, or
 * `<br/>` for a break right after another one; a nested mark's moved break is `<br>` (Turndown writes text `<` as
 * `&lt;`, so no text matches).
 */
function edgeBreaks(content: string, br: string): { lead: number; inner: string; trail: number } {
  const breaks = [`${br}\n`, "<br/>", "<br>"];
  let start = 0;
  let end = content.length;
  let lead = 0;
  let trail = 0;
  for (let b = breaks.find((x) => content.startsWith(x, start)); b; b = breaks.find((x) => content.startsWith(x, start))) {
    start += b.length;
    lead++;
  }
  const endsWith = (x: string) => end - x.length >= start && content.endsWith(x, end);
  for (let b = breaks.find(endsWith); b; b = breaks.find(endsWith)) {
    end -= b.length;
    trail++;
  }
  return { lead, inner: content.slice(start, end), trail };
}

/**
 * `write(inner)` with the breaks at either edge of `content` written outside it as `<br>`; only breaks: the breaks.
 * Content with no edge break is passed to `write` as it is, blank or not (an empty link label stays `[](…)`).
 */
export function outsideEdgeBreaks(content: string, br: string, write: (inner: string) => string): string {
  const { lead, inner, trail } = edgeBreaks(content, br);
  if (lead + trail === 0) return write(content);
  if (!inner.trim()) return "<br>".repeat(lead + trail);
  return "<br>".repeat(lead) + write(inner) + "<br>".repeat(trail);
}

/** `delimiter + content + delimiter`, with the breaks at either edge written outside as `<br>`; only breaks: the breaks. */
export function wrapMarkContent(content: string, delimiter: string, br: string): string {
  return outsideEdgeBreaks(content, br, (inner) => (inner.trim() ? delimiter + inner + delimiter : ""));
}

/** A paragraph's content with its edge breaks written as `<br>`; empty when it holds only breaks. */
export function blockEdgeBreaks(content: string, br: string): string {
  const { lead, inner, trail } = edgeBreaks(content, br);
  return inner.trim() ? "<br>".repeat(lead) + inner + "<br>".repeat(trail) : "";
}

const HEADING = /^H[1-6]$/;

/** Whether the break sits in a heading: its ancestors up to the first block Turndown has entered. */
function inHeading(node: MarkNode): boolean {
  for (let at = node.parentNode; at; at = at.parentNode) {
    if (at.nodeName && HEADING.test(at.nodeName)) return true;
    if (at.isBlock) return false;
  }
  return false;
}

export function installMarkEdgeBreakRules(service: MarkRuleTurndown): void {
  service.addRule("cccEmphasis", {
    filter: ["em", "i"],
    replacement: (content, node, options) =>
      node.isCode ? (content.trim() ? content : "") : wrapMarkContent(content, options.emDelimiter, options.br),
  });
  service.addRule("cccStrong", {
    filter: ["strong", "b"],
    replacement: (content, node, options) =>
      node.isCode ? (content.trim() ? content : "") : wrapMarkContent(content, options.strongDelimiter, options.br),
  });
  service.addRule("cccStrike", {
    filter: ["del", "s", "strike"],
    replacement: (content, node, options) => (node.isCode ? `~~${content}~~` : wrapMarkContent(content, "~~", options.br)),
  });
  service.addRule("cccHighlight", {
    filter: ["mark"],
    replacement: (content, node, options) => (node.isCode ? `==${content}==` : wrapMarkContent(content, "==", options.br)),
  });
  service.addRule("cccLineBreak", {
    filter: ["br"],
    replacement: (_content, node, options, previousNode) => {
      if (node.isCode) return "\n";
      if (inHeading(node)) return "<br>";
      return previousNode?.nodeName === "BR" ? "<br/>" : `${options.br}\n`;
    },
  });
}
