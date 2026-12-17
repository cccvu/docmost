// wiki-v2 #1172: the tree socket hands a `refetchRootTreeNodeEvent` to the tree reconcile, for the event's space and
// with the app's query client and jotai store.
import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider, createStore, type PrimitiveAtom } from "jotai";
import type { ReactNode } from "react";
import type { Socket } from "socket.io-client";

const reconcileTreeAccess = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/features/page-restriction/tree-access-reconcile", () => ({ reconcileTreeAccess }));

import { useTreeSocket } from "@/features/websocket/use-tree-socket";
import { socketAtom } from "@/features/websocket/atoms/socket-atom";

describe("useTreeSocket", () => {
  it("reconciles the tree of the event's space on refetchRootTreeNodeEvent", () => {
    const handlers: ((event: unknown) => void)[] = [];
    const socket = { on: (_name: string, fn: (event: unknown) => void) => handlers.push(fn) };
    const client = new QueryClient();
    const store = createStore();
    store.set(socketAtom as unknown as PrimitiveAtom<Socket | null>, socket as unknown as Socket);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <JotaiProvider store={store}>{children}</JotaiProvider>
      </QueryClientProvider>
    );
    renderHook(() => useTreeSocket(), { wrapper });

    handlers.forEach((fn) => fn({ operation: "refetchRootTreeNodeEvent", spaceId: "space-1" }));
    expect(reconcileTreeAccess).toHaveBeenCalledTimes(1);
    expect(reconcileTreeAccess).toHaveBeenCalledWith(client, "space-1", store);
  });
});
