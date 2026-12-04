/**
 * wiki-v2 issue 1032 — `unwrapFromParagraph` (import-formatter.ts) at a constant cost per move.
 *
 * Fork-owned; the upstream function delegates here (port upstream changes of its loop here). The import pre-pass
 * moves every attachment node (image, video, audio, attachment, PDF, diagram) out of the `<p>`/`<a>` around it. Upstream
 * decided "is the node the wrapper's only content?" by wrapping and testing EVERY child of the wrapper on every move,
 * so a paragraph holding N such nodes cost O(N²) wrapper objects (10k images in one `<p>` took about 22 s). Each move
 * also leaves the whitespace around the node behind, so the wrapper never shrinks.
 *
 * Here each wrapper's count of significant children (anything but a whitespace-only text node) is computed once and
 * kept up to date as nodes move in and out, so the decision is O(1). The output is identical:
 *   - the count is keyed on the wrapper and re-validated by its child count: any other change to the wrapper's
 *     children that changes their number (a `remove()`, an insert) makes it recompute. The import pre-pass's other
 *     edits replace an element with an element (same count, same significance) or only set attributes;
 *   - the one destructive outcome (the wrapper is replaced by the node, dropping its whitespace) is confirmed with an
 *     exact scan first. That scan runs at most once per wrapper, because the wrapper leaves the document right after.
 */
import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode, ParentNode } from 'domhandler';

interface WrapperCount {
  significant: number;
  length: number;
}

const counts = new WeakMap<ParentNode, WrapperCount>();

/** Children examined by full scans (for the linear-cost spec). */
export const unwrapScanStats = { childrenScanned: 0 };

/** Upstream's test: a whitespace-only text node (nodeType 3) is not content; every other child is. */
function isSignificant(node: AnyNode): boolean {
  return !(node.nodeType === 3 && !(node as { data: string }).data.trim());
}

function countFor(wrapper: ParentNode): WrapperCount {
  const length = wrapper.children.length;
  const cached = counts.get(wrapper);
  if (cached && cached.length === length) return cached;
  let significant = 0;
  for (const child of wrapper.children) if (isSignificant(child)) significant++;
  unwrapScanStats.childrenScanned += length;
  const fresh = { significant, length };
  counts.set(wrapper, fresh);
  return fresh;
}

/** Upstream's exact test on the raw children: nothing but whitespace text and `target` itself. */
function onlyTargetExact(wrapper: ParentNode, target: AnyNode): boolean {
  const children = wrapper.children;
  unwrapScanStats.childrenScanned += children.length;
  for (const child of children) if (child !== target && isSignificant(child)) return false;
  return true;
}

function onlyTarget(wrapper: ParentNode, target: AnyNode): boolean {
  const entry = countFor(wrapper);
  const others = entry.significant - (target.parent === wrapper && isSignificant(target) ? 1 : 0);
  if (others > 0) return false;
  const exact = onlyTargetExact(wrapper, target);
  if (!exact) counts.delete(wrapper);
  return exact;
}

/** A fresh count of `parent` (consistent with its child count right now), or null. */
function freshEntry(parent: ParentNode | null): WrapperCount | null {
  if (!parent) return null;
  const entry = counts.get(parent);
  return entry && entry.length === parent.children.length ? entry : null;
}

/** Adjust a fresh count after one child left (`delta` -1) or arrived (+1); anything else is recomputed later. */
function adjust(parent: ParentNode | null, entry: WrapperCount | null, node: AnyNode, delta: -1 | 0 | 1, replaced?: AnyNode) {
  if (!parent || !entry) return;
  if (parent.children.length !== entry.length + delta) {
    counts.delete(parent);
    return;
  }
  entry.length += delta;
  const sig = isSignificant(node) ? 1 : 0;
  if (delta === 0) entry.significant += sig - (replaced && isSignificant(replaced) ? 1 : 0);
  else entry.significant += delta * sig;
}

/** Upstream's loop (import-formatter.ts `unwrapFromParagraph`), with the O(1) decision above. */
export function unwrapNodeFromParagraphs($: CheerioAPI, $node: Cheerio<any>): void {
  if ($node.length !== 1) return unwrapLegacy($, $node);
  const node: AnyNode = $node.get(0);

  // Keep track of processed wrappers to avoid infinite loops
  const processedWrappers = new Set<any>();

  let $wrapper = $node.closest('p, a');
  while ($wrapper.length) {
    const wrapperElement = $wrapper.get(0);

    // If we've already processed this wrapper, break to avoid infinite loop
    if (processedWrappers.has(wrapperElement)) {
      break;
    }

    processedWrappers.add(wrapperElement);

    if (onlyTarget(wrapperElement as ParentNode, node)) {
      // Replace the wrapper entirely with our node
      const parent = wrapperElement.parent as ParentNode | null;
      const entry = freshEntry(parent);
      $wrapper.replaceWith($node);
      adjust(parent, entry, node, 0, wrapperElement);
    } else {
      // Move the node to before the wrapper, preserving other content
      const oldParent = node.parent as ParentNode | null;
      const newParent = wrapperElement.parent as ParentNode | null;
      const oldEntry = freshEntry(oldParent);
      const newEntry = freshEntry(newParent);
      $wrapper.before($node);
      if (node.parent !== oldParent) {
        adjust(oldParent, oldEntry, node, -1);
        adjust(newParent, newEntry, node, 1);
      }
    }

    // look again for any new wrapper around $node
    $wrapper = $node.closest('p, a');
  }
}

/** Upstream's loop verbatim, for a selection of several nodes (no caller passes one). */
function unwrapLegacy($: CheerioAPI, $node: Cheerio<any>): void {
  const processedWrappers = new Set<any>();
  let $wrapper = $node.closest('p, a');
  while ($wrapper.length) {
    const wrapperElement = $wrapper.get(0);
    if (processedWrappers.has(wrapperElement)) break;
    processedWrappers.add(wrapperElement);
    const hasOnlyTargetNode =
      $wrapper.contents().filter((_, el) => {
        const $el = $(el);
        if (el.nodeType === 3 && !$el.text().trim()) return false;
        return !$el.is($node) && !$node.is($el);
      }).length === 0;
    if (hasOnlyTargetNode) {
      $wrapper.replaceWith($node);
    } else {
      $wrapper.before($node);
    }
    $wrapper = $node.closest('p, a');
  }
}
