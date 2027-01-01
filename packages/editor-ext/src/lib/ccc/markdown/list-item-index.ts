/**
 * CCC #1747 — a list item's position among its list's element children, read once per list. Fork-owned; used by the
 * `orderedListItem` rule in markdown/utils/turndown.utils.ts, one indexer per conversion.
 *
 * Reading the index per item (`indexOf` over `list.children`) rescans the list each time, quadratic in its length. The
 * first lookup in a list walks it once and records every element child; later lookups are map reads. Rules never
 * change the DOM (only the passes before `turndown()` do), so a recorded index stays right for the whole conversion.
 */
export function listItemIndexer(): (list: Element, item: Element) => number {
  const indexes = new Map<Element, number>();
  return (list, item) => {
    const known = indexes.get(item);
    if (known !== undefined) return known;
    let index = 0;
    for (let child = list.firstElementChild; child !== null; child = child.nextElementSibling) {
      indexes.set(child, index++);
    }
    return indexes.get(item) ?? -1;
  };
}
