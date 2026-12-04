/**
 * CCC #145 — `<details>` helpers that never parse a new document. Fork-owned.
 *
 * The `<details>` rule converts its summary separately. Upstream passed it (and each child) as an HTML string, and in
 * Node Turndown parses a string with `new JSDOM(…)` and never closes it: N toggles left N × (M + 1) unreleased windows
 * inside one conversion, the accumulation #699 removed from the export. Turndown also takes a DOM node (it deep-clones
 * it within the same document), so the rule hands it the summary element. Since #756 the children are not converted
 * again at all: the rule uses the content Turndown already converted (details.ts).
 */

/**
 * The `<details>` element's own `<summary>` (a direct child), as upstream's `querySelector(':scope > summary')` found
 * it, without a selector query: in jsdom one keeps the whole document reachable until the event loop turns, even after
 * `window.close()` (the #699 release; see strip-colgroup.ts).
 */
export function summaryOf(details: Element): Element | null {
  return Array.from(details.children).find((child) => child.nodeName === "SUMMARY") ?? null;
}
