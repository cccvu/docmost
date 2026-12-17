// wiki-v2 #1172 — NOT upstream Docmost code. When the server says a space's page list changed (the data-free
// `refetchRootTreeNodeEvent`, sent once a change in who can see which page has taken effect), the sidebar re-reads
// every list it shows for that space (the roots and each loaded node's children) and drops the pages a list no longer
// returns, at any depth; a nested page that a loaded list now returns is listed again (roots re-list upstream).
//
// Races: a page leaves only if it sat under the same parent before the re-read began, so a page this client (or a
// socket event) created or moved meanwhile is never judged by a reply that predates it. A page with a mutation in
// flight at that moment (an optimistic move is applied before the server commits it) and a create whose access is
// still propagating (`isPendingCreate`) are kept. Only the newest reconcile of a space applies.
import type { QueryClient } from "@tanstack/react-query";
import { getDefaultStore } from "jotai";
import { treeDataAtom } from "@/features/page/tree/atoms/tree-data-atom";
import type { SpaceTreeNode } from "@/features/page/tree/types";
import { buildTree, sortPositionKeys } from "@/features/page/tree/utils";
import { getAllSidebarPages } from "@/features/page/services/page-service";
import { invalidateOnDeletePage } from "@/features/page/queries/page-query";
import { isPendingCreate } from "./pending-create";

/** Page id → the id of its parent in the tree (`null` for a root), for one space's loaded nodes. */
export type TreeSnapshot = ReadonlyMap<string, string | null>;

/** Fresh server lists by parent id (`null` = the space's root list); only lists that were read completely. */
export type FreshLists = ReadonlyMap<string | null, SpaceTreeNode[]>;

export function snapshotSpaceTree(tree: SpaceTreeNode[], spaceId: string): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const walk = (nodes: SpaceTreeNode[], parentId: string | null) => {
    for (const node of nodes) {
      if (!node) continue;
      out.set(node.id, parentId);
      if (node.children?.length) walk(node.children, node.id);
    }
  };
  walk(
    tree.filter((n) => n?.spaceId === spaceId),
    null,
  );
  return out;
}

/** The space's nodes whose children have been loaded into the tree. */
export function loadedParentIds(tree: SpaceTreeNode[], spaceId: string): string[] {
  const out: string[] = [];
  const walk = (nodes: SpaceTreeNode[]) => {
    for (const node of nodes) {
      if (!node?.children?.length) continue;
      out.push(node.id);
      walk(node.children);
    }
  };
  walk(tree.filter((n) => n?.spaceId === spaceId));
  return out;
}

/**
 * Applies fresh lists to one space's part of the tree. Untouched nodes (other spaces, unchanged subtrees) keep their
 * object identity, so lazy-loaded children and open state survive.
 */
export function reconcileSpaceTree(
  tree: SpaceTreeNode[],
  spaceId: string,
  snapshot: TreeSnapshot,
  lists: FreshLists,
  isProtected: (id: string) => boolean,
): { tree: SpaceTreeNode[]; removed: string[] } {
  const removed: string[] = [];
  const present = new Set(snapshotSpaceTree(tree, spaceId).keys());

  const leaves = (node: SpaceTreeNode, parentId: string | null, fresh: ReadonlySet<string> | undefined) =>
    fresh !== undefined &&
    !fresh.has(node.id) &&
    snapshot.get(node.id) === parentId &&
    !isProtected(node.id);

  const visit = (node: SpaceTreeNode): SpaceTreeNode => {
    const before = node.children ?? [];
    let children = before;
    const list = lists.get(node.id);
    if (list) {
      const fresh = new Set(list.map((c) => c.id));
      const kept = children.filter((c) => {
        if (!leaves(c, node.id, fresh)) return true;
        removed.push(c.id);
        return false;
      });
      const added = list.filter((c) => !snapshot.has(c.id) && !present.has(c.id));
      if (added.length) children = sortPositionKeys([...kept, ...added]);
      else if (kept.length !== children.length) children = kept;
    }
    let walkedChanged = false;
    const walked = children.map((c) => {
      const next = visit(c);
      if (next !== c) walkedChanged = true;
      return next;
    });
    if (children === before && !walkedChanged) return node;
    const next: SpaceTreeNode = { ...node, children: walkedChanged ? walked : children };
    if (before.length > 0 && next.children.length === 0) next.hasChildren = false;
    return next;
  };

  const rootList = lists.get(null);
  const rootFresh = rootList ? new Set(rootList.map((n) => n.id)) : undefined;
  let changed = false;
  const roots: SpaceTreeNode[] = [];
  for (const node of tree) {
    if (node?.spaceId !== spaceId) {
      roots.push(node);
      continue;
    }
    if (leaves(node, null, rootFresh)) {
      removed.push(node.id);
      changed = true;
      continue;
    }
    const next = visit(node);
    if (next !== node) changed = true;
    roots.push(next);
  }
  return { tree: changed ? roots : tree, removed };
}

function pageIdsWithPendingMutation(queryClient: QueryClient): Set<string> {
  const ids = new Set<string>();
  for (const mutation of queryClient.getMutationCache().findAll({ status: "pending" })) {
    const pageId = (mutation.state.variables as { pageId?: unknown } | undefined)?.pageId;
    if (typeof pageId === "string") ids.add(pageId);
  }
  return ids;
}

const generations = new Map<string, number>();

/** Re-reads the space's loaded lists and reconciles the sidebar tree with them. Never rejects. */
export async function reconcileTreeAccess(
  queryClient: QueryClient,
  spaceId: string,
  store: ReturnType<typeof getDefaultStore> = getDefaultStore(),
): Promise<void> {
  try {
    await reconcile(queryClient, spaceId, store);
  } catch (error) {
    // The tree keeps what it shows; the next event or a reload reconciles it.
    console.error("Failed to reconcile the page tree:", error);
  }
}

async function reconcile(
  queryClient: QueryClient,
  spaceId: string,
  store: ReturnType<typeof getDefaultStore>,
): Promise<void> {
  if (!spaceId) return;
  // Everything up to the first await runs synchronously, before any re-read is sent.
  const before = store.get(treeDataAtom);
  const snapshot = snapshotSpaceTree(before, spaceId);
  if (snapshot.size === 0) return;
  const generation = (generations.get(spaceId) ?? 0) + 1;
  generations.set(spaceId, generation);
  const inFlight = pageIdsWithPendingMutation(queryClient);
  const scopes: (string | null)[] = [null, ...loadedParentIds(before, spaceId)];

  const results = await Promise.allSettled(
    scopes.map((pageId) => getAllSidebarPages(pageId === null ? { spaceId } : { pageId, spaceId })),
  );
  if (generations.get(spaceId) !== generation) return;

  const lists = new Map<string | null, SpaceTreeNode[]>();
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      lists.set(scopes[i], buildTree(result.value.pages.flatMap((page) => page.items)));
    }
  });

  let removed: string[] = [];
  store.set(treeDataAtom, (prev) => {
    const out = reconcileSpaceTree(
      prev,
      spaceId,
      snapshot,
      lists,
      (id) => inFlight.has(id) || isPendingCreate(id),
    );
    removed = out.removed;
    return out.tree;
  });

  // The caches the tree is rebuilt from must not bring a dropped page back.
  removed.forEach(invalidateOnDeletePage);
  void queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === "sidebar-pages" &&
      (query.queryKey[1] as { spaceId?: string } | undefined)?.spaceId === spaceId,
  });
}
