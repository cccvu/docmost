// One sidebar create per parent at a time: a repeat for the same parent while its create is in flight is ignored (a
// double click makes one page), a create under another parent still goes, and the parent is free again once its create
// has answered, either way.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider, createStore } from "jotai";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => ({
  show: vi.fn(),
  createPage: vi.fn(),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: mocks.show } }));
vi.mock("@/features/page/services/page-service", () => ({
  createPage: mocks.createPage,
}));
vi.mock("@/main.tsx", () => ({
  queryClient: {
    invalidateQueries: async () => {},
    setQueryData: () => {},
    getQueryData: () => undefined,
    getQueriesData: () => [],
  },
}));
vi.mock("@/features/websocket/use-query-emit", () => ({ useQueryEmit: () => () => {} }));
vi.mock("@/features/websocket/use-query-emit.ts", () => ({ useQueryEmit: () => () => {} }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("react-router-dom", () => ({ useNavigate: () => () => {}, useParams: () => ({}) }));

import { useTreeMutation } from "@/features/page/tree/hooks/use-tree-mutation";
import { clearPendingCreates } from "./pending-create";

/** A createPage call the test answers by hand. */
type Deferred = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
const deferredCreates: Deferred[] = [];
const page = (n: number, parentPageId: string | null) => ({
  id: `p-${n}`,
  slugId: `s-${n}`,
  title: "",
  position: `a${n}`,
  spaceId: "s",
  parentPageId,
});

let client: QueryClient;
let store: ReturnType<typeof createStore>;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>
    <JotaiProvider store={store}>{children}</JotaiProvider>
  </QueryClientProvider>
);

beforeEach(() => {
  Object.values(mocks).forEach((m) => m.mockReset());
  deferredCreates.length = 0;
  mocks.createPage.mockImplementation(
    () => new Promise((resolve, reject) => deferredCreates.push({ resolve, reject })),
  );
  clearPendingCreates();
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  store = createStore();
});
afterEach(() => cleanup());

const flush = () => act(async () => {});

describe("one create per parent in flight", () => {
  it("the same parent twice while the first is in flight → one create", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.handleCreate("parent-1");
      second = result.current.handleCreate("parent-1"); // the double click, same render
    });
    await flush();
    await expect(second).resolves.toBeUndefined();
    expect(mocks.createPage).toHaveBeenCalledTimes(1);
    expect(mocks.createPage).toHaveBeenCalledWith({ spaceId: "s", parentPageId: "parent-1" });

    await act(async () => {
      deferredCreates[0].resolve(page(1, "parent-1"));
      await first;
    });
    expect(mocks.createPage).toHaveBeenCalledTimes(1);
  });

  it("the root counts as one parent too", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    act(() => {
      void result.current.handleCreate(null);
      void result.current.handleCreate(null);
    });
    await flush();
    expect(mocks.createPage).toHaveBeenCalledTimes(1);
    expect(mocks.createPage).toHaveBeenCalledWith({ spaceId: "s" });
  });

  it("another parent (or the root) while one is in flight → creates", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    act(() => {
      void result.current.handleCreate("parent-1");
      void result.current.handleCreate("parent-2");
      void result.current.handleCreate(null);
    });
    await flush();
    expect(mocks.createPage).toHaveBeenCalledTimes(3);
    expect(mocks.createPage.mock.calls.map((c) => c[0])).toEqual([
      { spaceId: "s", parentPageId: "parent-1" },
      { spaceId: "s", parentPageId: "parent-2" },
      { spaceId: "s" },
    ]);
  });

  it("after the first create resolves → the same parent creates again", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    let first!: Promise<void>;
    act(() => {
      first = result.current.handleCreate("parent-1");
    });
    await flush();
    await act(async () => {
      deferredCreates[0].resolve(page(1, "parent-1"));
      await first;
    });
    act(() => {
      void result.current.handleCreate("parent-1");
    });
    await flush();
    expect(mocks.createPage).toHaveBeenCalledTimes(2);
  });

  it("after the first create rejects → the same parent creates again", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    let first!: Promise<void>;
    act(() => {
      first = result.current.handleCreate("parent-1");
    });
    await flush();
    await act(async () => {
      deferredCreates[0].reject(new Error("server down"));
      await expect(first).rejects.toThrow("Failed to create page");
    });
    act(() => {
      void result.current.handleCreate("parent-1");
    });
    await flush();
    expect(mocks.createPage).toHaveBeenCalledTimes(2);
  });
});

describe("isCreating mirrors the creates in flight", () => {
  const start = async (
    result: { current: ReturnType<typeof useTreeMutation> },
    ...parents: (string | null)[]
  ) => {
    let creates!: Promise<void>[];
    act(() => {
      creates = parents.map((p) => result.current.handleCreate(p));
    });
    await flush();
    return creates;
  };

  it.each([
    ["a page", "parent-1"],
    ["the root", null],
  ])("under %s: true while in flight, false once it resolves", async (_name, parent) => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    expect(result.current.isCreating(parent)).toBe(false);
    const [create] = await start(result, parent);
    expect(result.current.isCreating(parent)).toBe(true);
    await act(async () => {
      deferredCreates[0].resolve(page(1, parent));
      await create;
    });
    expect(result.current.isCreating(parent)).toBe(false);
  });

  it("false again once the create rejects", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    const [create] = await start(result, "parent-1");
    expect(result.current.isCreating("parent-1")).toBe(true);
    await act(async () => {
      deferredCreates[0].reject(new Error("server down"));
      await expect(create).rejects.toThrow("Failed to create page");
    });
    expect(result.current.isCreating("parent-1")).toBe(false);
  });

  it("another parent and the root stay false", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    await start(result, "parent-1");
    expect(result.current.isCreating("parent-2")).toBe(false);
    expect(result.current.isCreating(null)).toBe(false);
  });

  it("two in flight: each is busy, and one settling leaves the other busy", async () => {
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    const [first] = await start(result, "parent-1", "parent-2");
    expect(result.current.isCreating("parent-1")).toBe(true);
    expect(result.current.isCreating("parent-2")).toBe(true);
    await act(async () => {
      deferredCreates[0].resolve(page(1, "parent-1"));
      await first;
    });
    expect(result.current.isCreating("parent-1")).toBe(false);
    expect(result.current.isCreating("parent-2")).toBe(true);
  });
});
