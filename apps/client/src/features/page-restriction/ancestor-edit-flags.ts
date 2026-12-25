import type { SpaceTreeNode } from "@/features/page/tree/types.ts";

// The tree treats a node whose `canEdit` is undefined as editable. Breadcrumb rows carry no edit permission, so
// the ancestors space-tree.tsx builds from them stay read-only until a sidebar listing reports their flag. The
// server enforces edits either way; this only keeps the tree from offering actions it would refuse.

/** Breadcrumb-built nodes: an unknown edit flag reads as read-only. */
export function ancestorsReadOnlyUntilListed(
  nodes: SpaceTreeNode[],
): SpaceTreeNode[] {
  return nodes.map((node) => ({ ...node, canEdit: node.canEdit ?? false }));
}

/**
 * Appends the listed children not in `items` yet. An item the listing also returns takes the listing's
 * `canEdit`, so an ancestor gets the flag its parent's listing reports.
 */
export function mergeListedChildren(
  items: SpaceTreeNode[],
  listed: SpaceTreeNode[],
): SpaceTreeNode[] {
  const listedById = new Map(listed.map((child) => [child.id, child]));
  const merged = items.map((item) => {
    const canEdit = listedById.get(item.id)?.canEdit;
    return canEdit === undefined ? item : { ...item, canEdit };
  });
  const known = new Set(items.map((item) => item.id));
  return [...merged, ...listed.filter((child) => !known.has(child.id))];
}
