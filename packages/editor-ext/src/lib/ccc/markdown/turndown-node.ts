/**
 * CCC #145 — `<details>` helpers that never parse a new document. Fork-owned.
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
