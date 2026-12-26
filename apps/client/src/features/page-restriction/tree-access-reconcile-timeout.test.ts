// A reconcile run that gives up on its timeout says so once; a run that finishes in time says nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { createStore } from "jotai";

const mocks = vi.hoisted(() => ({ getAllSidebarPages: vi.fn() }));
vi.mock("@/features/page/services/page-service", () => ({
  getAllSidebarPages: mocks.getAllSidebarPages,
}));
vi.mock("@/features/page/queries/page-query", () => ({
  invalidateOnDeletePage: vi.fn(),
}));

import type { SpaceTreeNode } from "@/features/page/tree/types";
import { treeDataAtom } from "@/features/page/tree/atoms/tree-data-atom";
import { reconcileTreeAccess } from "./tree-access-reconcile";

const S = "space-1";

const node = (id: string, children: SpaceTreeNode[] = []) =>
  ({
    id,
    spaceId: S,
    position: "a0",
    hasChildren: children.length > 0,
    children,
  }) as SpaceTreeNode;

// Two lists to re-read (the roots and a's children), so "once" is per run and not per read.
function start() {
  const store = createStore();
  store.set(treeDataAtom, [node("a", [node("a1")])]);
  return reconcileTreeAccess(new QueryClient(), S, store, 0);
}

describe("reconcileTreeAccess timeout warning", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getAllSidebarPages.mockReset();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("warns exactly once when the run is aborted by its timeout", async () => {
    mocks.getAllSidebarPages.mockImplementation(
      (_params: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const done = start();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(mocks.getAllSidebarPages).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Timed out re-reading the page tree");
  });

  it("says nothing when the run completes, even after the timeout would have fired", async () => {
    mocks.getAllSidebarPages.mockResolvedValue({ pages: [{ items: [] }] });
    const done = start();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.getAllSidebarPages).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });
});
