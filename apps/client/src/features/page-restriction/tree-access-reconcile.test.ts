// wiki-v2 #1172: on `refetchRootTreeNodeEvent` the sidebar re-reads the space's loaded lists and drops a page a list no
// longer returns, at the root or nested, keeping every other node (its loaded children, open state, other spaces). A
// page created, moved or still in flight after the re-read began is never dropped by that re-read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { createStore } from "jotai";

const mocks = vi.hoisted(() => ({
  getAllSidebarPages: vi.fn(),
  invalidateOnDeletePage: vi.fn(),
}));
vi.mock("@/features/page/services/page-service", () => ({
  getAllSidebarPages: mocks.getAllSidebarPages,
}));
vi.mock("@/features/page/queries/page-query", () => ({
  invalidateOnDeletePage: mocks.invalidateOnDeletePage,
}));

import type { SpaceTreeNode } from "@/features/page/tree/types";
import { treeDataAtom } from "@/features/page/tree/atoms/tree-data-atom";
import { openTreeNodesAtom } from "@/features/page/tree/atoms/open-tree-nodes-atom";
import { clearPendingCreates, recordPendingCreate } from "./pending-create";
import {
  loadedParentIds,
  reconcileSpaceTree,
  reconcileTreeAccess,
  snapshotSpaceTree,
} from "./tree-access-reconcile";

const S = "space-1";
const OTHER = "space-2";

function node(id: string, position: string, children: SpaceTreeNode[] = [], spaceId = S): SpaceTreeNode {
  return {
    id,
    slugId: `slug-${id}`,
    name: id,
    position,
    spaceId,
    parentPageId: null as unknown as string,
    hasChildren: children.length > 0,
    children,
  };
}

/** A fresh list entry as the tree builds it from the server (children not loaded). */
const listed = (id: string, position: string) => node(id, position);

// a (open, children a1 + a2; a1 has its own loaded child a1x), b, c; plus another space's x (with child x1).
function fixture(): SpaceTreeNode[] {
  return [
    node("x", "a0", [node("x1", "a0", [], OTHER)], OTHER),
    node("a", "a1", [node("a1", "a1", [node("a1x", "a1")]), node("a2", "a2")]),
    node("b", "a2"),
    node("c", "a3"),
  ];
}

const ids = (nodes: SpaceTreeNode[]) => nodes.map((n) => n.id);
const never = () => false;

describe("reconcileSpaceTree", () => {
  it("drops a root the re-read root list no longer returns", () => {
    const tree = fixture();
    const lists = new Map([[null, [listed("a", "a1"), listed("c", "a3")]]]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, never);
    expect(ids(out.tree)).toEqual(["x", "a", "c"]);
    expect(out.removed).toEqual(["b"]);
  });

  it("keeps the nodes that stay intact: same objects, loaded children and grandchildren", () => {
    const tree = fixture();
    const lists = new Map([[null, [listed("a", "a1"), listed("c", "a3")]]]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, never);
    expect(out.tree[1]).toBe(tree[1]);
    expect(out.tree[1].children[0].children.map((n) => n.id)).toEqual(["a1x"]);
  });

  it("drops a nested page its parent's re-read list no longer returns, keeping its siblings' subtrees", () => {
    const tree = fixture();
    const lists = new Map<string | null, SpaceTreeNode[]>([
      [null, [listed("a", "a1"), listed("b", "a2"), listed("c", "a3")]],
      ["a", [listed("a1", "a1")]],
    ]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, never);
    const a = out.tree[1];
    expect(ids(a.children)).toEqual(["a1"]);
    expect(a.children[0]).toBe(tree[1].children[0]);
    expect(a.hasChildren).toBe(true);
    expect(out.removed).toEqual(["a2"]);
    expect(out.tree[2]).toBe(tree[2]);
  });

  it("drops a page two levels down, and clears the chevron of a parent left with no children", () => {
    const tree = fixture();
    const lists = new Map<string | null, SpaceTreeNode[]>([["a1", []]]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, never);
    const a1 = out.tree[1].children[0];
    expect(a1.children).toEqual([]);
    expect(a1.hasChildren).toBe(false);
    expect(out.removed).toEqual(["a1x"]);
    expect(out.tree[1].children[1]).toBe(tree[1].children[1]);
  });

  it("never touches another space's nodes, even ones no list returns", () => {
    const tree = fixture();
    const lists = new Map<string | null, SpaceTreeNode[]>([
      [null, []],
      ["x", []],
    ]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, never);
    expect(ids(out.tree)).toEqual(["x"]);
    expect(out.tree[0]).toBe(tree[0]);
    expect(out.removed.sort()).toEqual(["a", "b", "c"]);
  });

  it("does not drop at a level whose list was not read (a failed or skipped re-read)", () => {
    const tree = fixture();
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), new Map(), never);
    expect(out.tree).toBe(tree);
    expect(out.removed).toEqual([]);
  });

  it("keeps a page inserted after the re-read began (absent from the snapshot)", () => {
    const tree = fixture();
    const snapshot = snapshotSpaceTree(tree, S);
    const later = [...tree, node("d", "a4")];
    later[1] = { ...tree[1], children: [...tree[1].children, node("a3", "a3")] };
    const lists = new Map<string | null, SpaceTreeNode[]>([
      [null, [listed("a", "a1"), listed("b", "a2"), listed("c", "a3")]],
      ["a", [listed("a1", "a1"), listed("a2", "a2")]],
    ]);
    const out = reconcileSpaceTree(later, S, snapshot, lists, never);
    expect(ids(out.tree)).toEqual(["x", "a", "b", "c", "d"]);
    expect(ids(out.tree[1].children)).toEqual(["a1", "a2", "a3"]);
    expect(out.removed).toEqual([]);
  });

  it("keeps a page moved to another parent after the re-read began", () => {
    const tree = fixture();
    const snapshot = snapshotSpaceTree(tree, S);
    // b moved under a (the parent changed since the snapshot); a's re-read predates the move.
    const later = [tree[0], { ...tree[1], children: [...tree[1].children, tree[2]] }, tree[3]];
    const lists = new Map<string | null, SpaceTreeNode[]>([
      [null, [listed("a", "a1"), listed("c", "a3")]],
      ["a", [listed("a1", "a1"), listed("a2", "a2")]],
    ]);
    const out = reconcileSpaceTree(later, S, snapshot, lists, never);
    expect(ids(out.tree[1].children)).toEqual(["a1", "a2", "b"]);
    expect(out.removed).toEqual([]);
  });

  it("keeps a protected page (a mutation in flight, a create still propagating)", () => {
    const tree = fixture();
    const lists = new Map<string | null, SpaceTreeNode[]>([
      [null, [listed("a", "a1")]],
      ["a", []],
    ]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, (id) => id === "b" || id === "a2");
    expect(ids(out.tree)).toEqual(["x", "a", "b"]);
    expect(ids(out.tree[1].children)).toEqual(["a2"]);
    expect(out.removed.sort()).toEqual(["a1", "c"]);
  });

  it("lists again a nested page a loaded list now returns, in position order, without duplicating", () => {
    const tree = fixture();
    const lists = new Map<string | null, SpaceTreeNode[]>([
      ["a", [listed("a1", "a1"), listed("a15", "a15"), listed("a2", "a2"), listed("c", "a3")]],
    ]);
    const out = reconcileSpaceTree(tree, S, snapshotSpaceTree(tree, S), lists, never);
    // `c` is already in the tree (as a root), so it is not listed twice.
    expect(ids(out.tree[1].children)).toEqual(["a1", "a15", "a2"]);
    expect(out.tree[1].children[0]).toBe(tree[1].children[0]);
  });
});

describe("loadedParentIds", () => {
  it("lists the space's nodes whose children are loaded, at any depth, and no other space's", () => {
    expect(loadedParentIds(fixture(), S)).toEqual(["a", "a1"]);
  });
});

describe("reconcileTreeAccess", () => {
  let client: QueryClient;
  let store: ReturnType<typeof createStore>;

  const page = (id: string, position: string) => ({ id, slugId: `slug-${id}`, title: id, position, spaceId: S });
  const reply = (...items: ReturnType<typeof page>[]) => ({
    pages: [{ items, meta: { nextCursor: null } }],
    pageParams: [undefined],
  });

  beforeEach(() => {
    client = new QueryClient();
    store = createStore();
    store.set(treeDataAtom, fixture());
    store.set(openTreeNodesAtom, { a: true, a1: true });
    mocks.getAllSidebarPages.mockReset();
    mocks.invalidateOnDeletePage.mockReset();
    clearPendingCreates();
  });
  afterEach(() => client.clear());

  function serve(lists: Record<string, ReturnType<typeof reply>>) {
    mocks.getAllSidebarPages.mockImplementation(async (params: { pageId?: string }) => {
      const list = lists[params.pageId ?? "root"];
      if (!list) throw new Error("refused");
      return list;
    });
  }

  it("re-reads the roots and every loaded list of the space, drops what left, and clears it from the caches", async () => {
    serve({
      root: reply(page("a", "a1"), page("c", "a3")),
      a: reply(page("a1", "a1")),
      a1: reply(page("a1x", "a1")),
    });
    await reconcileTreeAccess(client, S, store);

    expect(mocks.getAllSidebarPages.mock.calls.map(([p]) => p)).toEqual([
      { spaceId: S },
      { pageId: "a", spaceId: S },
      { pageId: "a1", spaceId: S },
    ]);
    const tree = store.get(treeDataAtom);
    expect(ids(tree)).toEqual(["x", "a", "c"]);
    expect(ids(tree[1].children)).toEqual(["a1"]);
    expect(ids(tree[1].children[0].children)).toEqual(["a1x"]);
    expect(store.get(openTreeNodesAtom)).toEqual({ a: true, a1: true });
    expect(mocks.invalidateOnDeletePage.mock.calls.map(([id]) => id).sort()).toEqual(["a2", "b"]);
  });

  it("keeps a page with a mutation in flight when the re-read began (an optimistic move)", async () => {
    serve({ root: reply(page("a", "a1"), page("c", "a3")), a: reply(page("a1", "a1"), page("a2", "a2")), a1: reply(page("a1x", "a1")) });
    let settle!: () => void;
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => new Promise<void>((resolve) => (settle = resolve)),
    });
    const moving = mutation.execute({ pageId: "b" });
    await reconcileTreeAccess(client, S, store);
    expect(ids(store.get(treeDataAtom))).toEqual(["x", "a", "b", "c"]);
    settle();
    await moving;
  });

  it("keeps a page whose create is still propagating", async () => {
    serve({ root: reply(page("a", "a1"), page("b", "a2")), a: reply(page("a1", "a1"), page("a2", "a2")), a1: reply(page("a1x", "a1")) });
    recordPendingCreate({ id: "c" });
    await reconcileTreeAccess(client, S, store);
    expect(ids(store.get(treeDataAtom))).toEqual(["x", "a", "b", "c"]);
  });

  it("a failed re-read drops nothing at its level", async () => {
    serve({ a: reply(), a1: reply(page("a1x", "a1")) });
    await reconcileTreeAccess(client, S, store);
    const tree = store.get(treeDataAtom);
    expect(ids(tree)).toEqual(["x", "a", "b", "c"]);
    expect(tree[1].children).toEqual([]);
  });

  it("only the newest reconcile of a space applies", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const stale = reply(page("a", "a1"), page("b", "a2"), page("c", "a3"), page("z", "a4"));
    let call = 0;
    mocks.getAllSidebarPages.mockImplementation(async (params: { pageId?: string }) => {
      const first = call++ < 3;
      if (first) await gate;
      if (params.pageId === "a") return first ? reply(page("a1", "a1"), page("a2", "a2"), page("a9", "a9")) : reply(page("a1", "a1"));
      if (params.pageId === "a1") return reply(page("a1x", "a1"));
      return first ? stale : reply(page("a", "a1"), page("b", "a2"), page("c", "a3"));
    });
    const older = reconcileTreeAccess(client, S, store);
    await reconcileTreeAccess(client, S, store);
    releaseFirst();
    await older;
    const tree = store.get(treeDataAtom);
    expect(ids(tree[1].children)).toEqual(["a1"]);
  });

  it("does nothing for a space the tree does not hold", async () => {
    await reconcileTreeAccess(client, "space-9", store);
    expect(mocks.getAllSidebarPages).not.toHaveBeenCalled();
  });
});
