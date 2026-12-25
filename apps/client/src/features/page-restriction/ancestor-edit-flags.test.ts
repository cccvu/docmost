// @vitest-environment node
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SpaceTreeNode } from "@/features/page/tree/types.ts";
import {
  buildTree,
  buildTreeWithChildren,
} from "@/features/page/tree/utils/utils.ts";
import type { IPage } from "@/features/page/types/page.types.ts";
import {
  ancestorsReadOnlyUntilListed,
  mergeListedChildren,
} from "./ancestor-edit-flags";

const page = (
  id: string,
  parentPageId: string | null,
  extra: Partial<IPage> = {},
) =>
  ({
    id,
    slugId: id,
    title: id,
    position: id,
    spaceId: "s1",
    parentPageId,
    ...extra,
  }) as IPage;

const node = (id: string, canEdit?: boolean) =>
  ({
    id,
    slugId: id,
    name: id,
    position: id,
    spaceId: "s1",
    parentPageId: null,
    hasChildren: false,
    canEdit,
    children: [],
  }) as SpaceTreeNode;

describe("ancestor edit flags", () => {
  it("breadcrumb ancestors without a flag are read-only; a flag they carry is kept", () => {
    const out = ancestorsReadOnlyUntilListed(
      buildTree([page("a", null), page("b", "a", { canEdit: true })]),
    );
    expect(out.map((n) => [n.id, n.canEdit])).toEqual([
      ["a", false],
      ["b", true],
    ]);
  });

  it("a listed child gives an existing ancestor the listing's flag and appends the rest once", () => {
    const items = [node("a", false), node("b", false)];
    const out = mergeListedChildren(items, [
      node("b", true),
      node("c", false),
      node("d"),
    ]);
    expect(out.map((n) => [n.id, n.canEdit])).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
      ["d", undefined],
    ]);
    // A listing that reports no flag leaves the ancestor read-only.
    expect(
      mergeListedChildren([node("b", false)], [node("b")])[0].canEdit,
    ).toBe(false);
  });

  it("space-tree's breadcrumb path: a listed read-only ancestor stays read-only, an unlisted one too", () => {
    // root -> mid -> leaf (the open page). The root's listing returns mid as read-only; mid's returns leaf as editable.
    const breadcrumbs = [
      page("root", null),
      page("mid", "root"),
      page("leaf", "mid"),
    ];
    let flat = ancestorsReadOnlyUntilListed(buildTree(breadcrumbs));
    flat = mergeListedChildren(
      flat,
      buildTree([
        page("mid", "root", { canEdit: false }),
        page("sib", "root", { canEdit: true }),
      ]),
    );
    flat = mergeListedChildren(
      flat,
      buildTree([page("leaf", "mid", { canEdit: true })]),
    );
    const tree = buildTreeWithChildren(flat);
    const mid = tree[0].children.find((n) => n.id === "mid")!;
    expect(mid.canEdit).toBe(false);
    expect(mid.children.find((n) => n.id === "leaf")!.canEdit).toBe(true);
    expect(tree[0].children.find((n) => n.id === "sib")!.canEdit).toBe(true);

    // Without a listing for "mid", it is still never undefined (the tree reads undefined as editable).
    const unlisted = ancestorsReadOnlyUntilListed(buildTree(breadcrumbs));
    expect(unlisted.every((n) => n.canEdit === false)).toBe(true);
  });

  it("space-tree.tsx builds breadcrumb ancestors through both helpers", () => {
    const rel = "../page/tree/components/space-tree.tsx"; // a variable: Vite rewrites a literal new URL()
    const src = readFileSync(
      fileURLToPath(new URL(rel, import.meta.url)),
      "utf8",
    );
    expect(src).toMatch(
      /let flatTreeItems = ancestorsReadOnlyUntilListed\(buildTree\(ancestors\)\);/,
    );
    expect(src).toMatch(
      /flatTreeItems = mergeListedChildren\(flatTreeItems, children\);/,
    );
  });
});
