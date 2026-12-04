/**
 * CCC #756 — convert a `<details>` toggle's children once. Fork-owned; used by the `preserveDetail` rule in
 * markdown/utils/turndown.utils.ts.
 *
 * Turndown converts an element's children before it calls the element's rule, so the rule's `content` argument
 * already holds them. Upstream's rule ignored it and converted every child again, a nested toggle included, whose rule
 * did the same: the work doubled with each nesting level. The rule now uses `content`. The summary is still written by
 * the rule itself (as `<summary>…</summary>`), so the summary rule below leaves it out of `content`.
 */

interface TurndownRule {
  filter(node: Element): boolean;
  replacement(content: string, node: Element): string;
}

/** A `<summary>` that is a direct child of a `<details>` adds nothing to its parent's converted content. */
export const detailsSummaryRule: TurndownRule = {
  filter: (node) => node.nodeName === "SUMMARY" && node.parentNode?.nodeName === "DETAILS",
  replacement: () => "",
};

/**
 * The toggle's body Markdown from Turndown's converted content (the summary left out by the rule above), trimmed the
 * way Turndown trims a whole conversion. For the editor's shape (one `detailsContent` child) this is byte-identical to
 * converting that child on its own, as upstream did. Several direct children are now joined with Turndown's own block
 * separators rather than glued together.
 */
export function detailsContentMarkdown(content: string): string {
  return content.replace(/^[\t\r\n]+/, "").replace(/[\t\r\n\s]+$/, "");
}
