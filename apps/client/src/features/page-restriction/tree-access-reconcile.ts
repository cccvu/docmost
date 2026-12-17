// wiki-v2 #1172 — NOT upstream Docmost code. When the server says a space's page list changed (the data-free
// `refetchRootTreeNodeEvent`, sent once a change in who can see which page has taken effect), the sidebar re-reads
// every list it shows for that space (the roots and each loaded node's children) and drops the pages a list no longer
// returns, at any depth; a nested page that a loaded list now returns is listed again (roots re-list upstream).
//
// A kept node takes `hasChildren` from the fresh list that returns it (the server's value is access-filtered), so a
// chevron appears when a hidden child becomes visible, including under a parent an earlier reconcile emptied.
//
// Races: a page leaves only if it sat under the same parent before the re-read began, so a page this client (or a
// socket event) created or moved meanwhile is never judged by a reply that predates it. A page with a mutation in
// flight at that moment (an optimistic move is applied before the server commits it) and a create whose access is
// still propagating (`isPendingCreate`) are kept.
//
// Cost: every open client in the space gets the event, any member can relay it, and a re-read is 1 + (loaded
// parents) list reads against a per-user request limit. So events coalesce per space: one reconcile runs at a time,
// after a short jittered delay that gathers a burst, and events that arrive while it runs queue exactly one more.
// The queued run starts after them, so the newest event's state is always read.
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

  const leaves = (node: SpaceTreeNode, parentId: string | null, fresh: ReadonlyMap<string, unknown> | undefined) =>
    fresh !== undefined &&
    !fresh.has(node.id) &&
    snapshot.get(node.id) === parentId &&
    !isProtected(node.id);

  // `fresh`: this node as its parent's re-read list returns it, if that list was read.
  const visit = (node: SpaceTreeNode, fresh: SpaceTreeNode | undefined): SpaceTreeNode => {
    const before = node.children ?? [];
    let children = before;
    const list = lists.get(node.id);
    const freshById = new Map((list ?? []).map((c) => [c.id, c] as const));
    if (list) {
      const kept = children.filter((c) => {
        if (!leaves(c, node.id, freshById)) return true;
        removed.push(c.id);
        return false;
      });
      const added = list.filter((c) => !snapshot.has(c.id) && !present.has(c.id));
      if (added.length) children = sortPositionKeys([...kept, ...added]);
      else if (kept.length !== children.length) children = kept;
    }
    let walkedChanged = false;
    const walked = children.map((c) => {
      const next = visit(c, freshById.get(c.id));
      if (next !== c) walkedChanged = true;
      return next;
    });
    const nextChildren = walkedChanged ? walked : children;
    // A node still showing children has some; otherwise its own re-read list decides, then its parent's.
    let hasChildren = node.hasChildren;
    if (nextChildren.length > 0) hasChildren = true;
    else if (list) hasChildren = list.length > 0;
    else if (typeof fresh?.hasChildren === "boolean") hasChildren = fresh.hasChildren;
    if (children === before && !walkedChanged && hasChildren === node.hasChildren) return node;
    return { ...node, children: nextChildren, hasChildren };
  };

  const rootList = lists.get(null);
  const rootFresh = rootList ? new Map(rootList.map((n) => [n.id, n] as const)) : undefined;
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
    const next = visit(node, rootFresh?.get(node.id));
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

/** The delay that gathers a burst of events before a reconcile: 250–750 ms, jittered so clients spread out. */
export function coalesceDelayMs(): number {
  return 250 + Math.floor(Math.random() * 500);
}

type Store = ReturnType<typeof getDefaultStore>;

/** One space's coalescing state: a timer or a run, never both, and the callers the next run settles. */
type Slot = {
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  queryClient: QueryClient;
  delayMs: number;
  waiting: (() => void)[];
};

const slots = new WeakMap<Store, Map<string, Slot>>();

/**
 * Reconciles the space's sidebar with the server, coalesced: one run at a time per space, starting `delayMs` after
 * the first event it serves; events during a run queue one more. Resolves once a run that started after this call
 * has finished. Never rejects.
 */
export function reconcileTreeAccess(
  queryClient: QueryClient,
  spaceId: string,
  store: Store = getDefaultStore(),
  delayMs: number = coalesceDelayMs(),
): Promise<void> {
  if (!spaceId) return Promise.resolve();
  let spaces = slots.get(store);
  if (!spaces) slots.set(store, (spaces = new Map()));
  let slot = spaces.get(spaceId);
  if (!slot) {
    slot = { timer: null, running: false, queryClient, delayMs, waiting: [] };
    spaces.set(spaceId, slot);
  }
  slot.queryClient = queryClient;
  const current = slot;
  return new Promise<void>((resolve) => {
    current.waiting.push(resolve);
    if (!current.running && !current.timer) schedule(current, spaces, spaceId, store, delayMs);
    else current.delayMs = delayMs;
  });
}

function schedule(slot: Slot, spaces: Map<string, Slot>, spaceId: string, store: Store, delayMs: number) {
  slot.timer = setTimeout(async () => {
    slot.timer = null;
    slot.running = true;
    const served = slot.waiting;
    slot.waiting = [];
    try {
      await reconcile(slot.queryClient, spaceId, store);
    } catch (error) {
      // The tree keeps what it shows; the next event or a reload reconciles it.
      console.error("Failed to reconcile the page tree:", error);
    }
    slot.running = false;
    served.forEach((resolve) => resolve());
    if (slot.waiting.length) schedule(slot, spaces, spaceId, store, slot.delayMs);
    else spaces.delete(spaceId);
  }, delayMs);
}

async function reconcile(
  queryClient: QueryClient,
  spaceId: string,
  store: Store,
): Promise<void> {
  // Everything up to the first await runs synchronously, before any re-read is sent.
  const before = store.get(treeDataAtom);
  const snapshot = snapshotSpaceTree(before, spaceId);
  if (snapshot.size === 0) return;
  const inFlight = pageIdsWithPendingMutation(queryClient);
  const scopes: (string | null)[] = [null, ...loadedParentIds(before, spaceId)];

  const results = await Promise.allSettled(
    scopes.map((pageId) => getAllSidebarPages(pageId === null ? { spaceId } : { pageId, spaceId })),
  );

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
