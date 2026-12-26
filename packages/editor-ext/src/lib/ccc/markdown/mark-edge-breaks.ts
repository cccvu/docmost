/**
 * CCC #1502 — a hard break at the edge of an italic or bold run is written outside the run's delimiters. Fork-owned;
 * installed in markdown/utils/turndown.utils.ts.
 *
 * Turndown writes a `<br>` as two spaces and a newline and wraps a mark's content as it is, so a run that starts with a
 * break leaves its opening delimiter alone at the end of a line (`*  \nb*`), and one that ends with a break puts its
 * closing delimiter at the start of the next line. With `*` as the delimiter, CommonMark reads a line `*` as an empty
 * bullet item and a line `***` (bold italic) as a thematic break, so a Markdown read-back changes the block structure.
 * These rules write the run's leading and trailing breaks outside its delimiters as inline `<br>`, which adds no
 * newline: no delimiter starts or ends a line, and no break meets a sibling's break as a blank line. In a GFM table row
 * `collapseTableCellBreaks` turns that `<br>` into a space, as it does every cell break. The break itself reads back
 * without the mark (a break shows no italic or bold). A run that holds only breaks is dropped, as the stock rules drop
 * one with no text: a `<br>` alone at the start of a line would open a raw HTML block that swallows the rest of it.
 *
 * The rules are Turndown's `emphasis` and `strong` (@joplin/turndown 4.0.82) with that one change. Linear.
 */

interface MarkNode {
  isCode?: boolean;
}

interface MarkOptions {
  br: string;
  emDelimiter: string;
  strongDelimiter: string;
}

interface MarkRuleTurndown {
  addRule(
    key: string,
    rule: { filter: string[]; replacement(content: string, node: MarkNode, options: MarkOptions): string },
  ): unknown;
}

/**
 * `delimiter + content + delimiter`, with the breaks at either edge of `content` written outside as `<br>`. A break in
 * Turndown's output is `br + "\n"`, or `<br/>` for a break right after another one; a nested mark's moved break is
 * `<br>` (Turndown writes text `<` as `&lt;`, so no text matches).
 */
export function wrapMarkContent(content: string, delimiter: string, br: string): string {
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
  const inner = content.slice(start, end);
  if (!inner.trim()) return "";
  return "<br>".repeat(lead) + delimiter + inner + delimiter + "<br>".repeat(trail);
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
}
