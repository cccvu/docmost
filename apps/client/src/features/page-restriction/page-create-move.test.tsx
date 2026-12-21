// wiki-v2 #625: a create or a move the server refuses with a coded 409 says why (the server's sentence); anything else
// keeps the generic text. A page this client just created whose access is still propagating opens once it lands: its
// read retries a 403 on the bounded backoff, while any other page's 403 is final at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider, createStore } from "jotai";
import { AxiosError, AxiosHeaders } from "axios";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => ({
  show: vi.fn(),
  createPage: vi.fn(),
  movePage: vi.fn(),
  getPageById: vi.fn(),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: mocks.show } }));
vi.mock("@/features/page/services/page-service", () => ({
  createPage: mocks.createPage,
  movePage: mocks.movePage,
  getPageById: mocks.getPageById,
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

import { useCreatePageMutation, usePageQuery } from "@/features/page/queries/page-query";
import { useTreeMutation } from "@/features/page/tree/hooks/use-tree-mutation";
import { treeDataAtom } from "@/features/page/tree/atoms/tree-data-atom";
import type { SpaceTreeNode } from "@/features/page/tree/types";
import { clearPendingCreates, recordPendingCreate } from "./pending-create";

const NEEDS_GRANT =
  "This page is in a restricted section, and only people on its own access list can add sub-pages to it. Ask a space admin to add you to this page's access list.";
const SECTION_ENTRY =
  "This move would put the page in a restricted section, where it would be visible to nobody. Restrict the page itself first, then move it.";

function httpError(status: number, data: unknown): AxiosError {
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, {}, {
    status,
    statusText: "",
    data,
    headers: AxiosHeaders.from({}),
    config: { headers: new AxiosHeaders() },
  });
}

let client: QueryClient;
let store: ReturnType<typeof createStore>;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>
    <JotaiProvider store={store}>{children}</JotaiProvider>
  </QueryClientProvider>
);

beforeEach(() => {
  Object.values(mocks).forEach((m) => m.mockReset());
  clearPendingCreates();
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  store = createStore();
});
afterEach(() => cleanup());

async function createFailingWith(error: unknown) {
  mocks.createPage.mockRejectedValueOnce(error);
  const { result } = renderHook(() => useCreatePageMutation(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({ spaceId: "s" } as never).catch(() => undefined);
  });
}

describe("a refused create says why", () => {
  it("409 restricted_section_needs_grant shows the server's sentence", async () => {
    await createFailingWith(httpError(409, { code: "restricted_section_needs_grant", message: NEEDS_GRANT }));
    expect(mocks.show).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith({ message: NEEDS_GRANT, color: "red" });
  });

  it("an uncoded failure keeps the generic text (with its status), never the raw server string", async () => {
    await createFailingWith(httpError(500, { message: "Internal server error" }));
    expect(mocks.show).toHaveBeenCalledWith({ message: "Failed to create page (HTTP 500)", color: "red" });
  });

  it("a confirmed create says nothing; a pending one says it may take a moment", async () => {
    const page = { id: "p-new", slugId: "s-new", spaceId: "s" };
    mocks.createPage.mockResolvedValue(page);
    const { result } = renderHook(() => useCreatePageMutation(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ spaceId: "s" } as never);
    });
    expect(mocks.show).not.toHaveBeenCalled();
    recordPendingCreate(page); // what the create's response transform does on `Authz-Propagation: pending`
    await act(async () => {
      await result.current.mutateAsync({ spaceId: "s" } as never);
    });
    expect(mocks.show).toHaveBeenCalledWith({
      message: "Saved; it may take a moment to take effect everywhere",
      color: "blue",
    });
  });
});

describe("a refused move says why and rolls the tree back", () => {
  const tree = [
    { id: "a", name: "a", position: "a0", spaceId: "s", parentPageId: null, hasChildren: false, children: [] },
    { id: "b", name: "b", position: "a1", spaceId: "s", parentPageId: null, hasChildren: false, children: [] },
  ] as unknown as SpaceTreeNode[];

  async function moveFailingWith(error: unknown) {
    store.set(treeDataAtom, tree);
    mocks.movePage.mockRejectedValueOnce(error);
    const { result } = renderHook(() => useTreeMutation("s"), { wrapper });
    await act(async () => {
      await result.current.handleMove("b", { kind: "make-child", targetId: "a" });
    });
  }

  it("409 ccc_page_restricted_section_entry shows the server's sentence", async () => {
    await moveFailingWith(httpError(409, { code: "ccc_page_restricted_section_entry", message: SECTION_ENTRY }));
    expect(mocks.movePage).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith({ message: SECTION_ENTRY, color: "red" });
    expect(store.get(treeDataAtom)).toBe(tree);
  });

  it("an uncoded failure keeps the generic text", async () => {
    await moveFailingWith(httpError(500, { message: "boom" }));
    expect(mocks.show).toHaveBeenCalledWith({ message: "Failed to move page (HTTP 500)", color: "red" });
  });
});

describe("the page read waits only for this client's pending create", () => {
  it("a pending create's page opens once its 403 clears, on the backoff", async () => {
    vi.useFakeTimers();
    try {
      recordPendingCreate({ id: "p-new", slugId: "s-new" });
      mocks.getPageById
        .mockRejectedValueOnce(httpError(403, { message: "Forbidden" }))
        .mockRejectedValueOnce(httpError(403, { message: "Forbidden" }))
        .mockResolvedValue({ id: "p-new", slugId: "s-new" });
      const { result } = renderHook(() => usePageQuery({ pageId: "s-new" }), { wrapper });
      const reads = async (ms: number) => {
        await act(() => vi.advanceTimersByTimeAsync(ms));
        return mocks.getPageById.mock.calls.length;
      };
      expect(await reads(0)).toBe(1);
      expect(await reads(249)).toBe(1); // first wait: 250 ms
      expect(await reads(1)).toBe(2);
      expect(await reads(499)).toBe(2); // second wait: 500 ms
      expect(await reads(1)).toBe(3);
      await act(() => vi.runOnlyPendingTimersAsync()); // the query's batched notify
      expect(result.current.isSuccess).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("any other page's 403 is final at once", async () => {
    recordPendingCreate({ id: "p-new", slugId: "s-new" });
    mocks.getPageById.mockRejectedValue(httpError(403, { message: "Forbidden" }));
    const { result } = renderHook(() => usePageQuery({ pageId: "someone-elses" }), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(mocks.getPageById).toHaveBeenCalledTimes(1);
  });
});
