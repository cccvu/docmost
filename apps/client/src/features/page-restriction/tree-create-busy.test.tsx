// A sidebar tree row's "+" is busy (disabled, spinner) only while the create under its own page is in flight, and is
// free again once that create has answered (the failed case is pinned on the hook, page-create-guard.test.tsx).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

const mocks = vi.hoisted(() => ({ createPage: vi.fn() }));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));
vi.mock("@/features/page/services/page-service", () => ({ createPage: mocks.createPage }));
vi.mock("@/features/page/services/page-service.ts", () => ({ createPage: mocks.createPage }));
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
vi.mock("@/features/page/tree/components/space-tree-node-menu", () => ({ NodeMenu: () => null }));
vi.mock("@/components/layouts/global/hooks/atoms/sidebar-atom.ts", async () => {
  const { atom } = await import("jotai");
  return { mobileSidebarAtom: atom(false) };
});
vi.mock("@/components/layouts/global/hooks/hooks/use-toggle-sidebar.ts", () => ({
  useToggleSidebar: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) =>
      k.replace(/{{(\w+)}}/g, (_: string, n: string) => String(o?.[n])),
  }),
}));

import { SpaceTreeRow } from "@/features/page/tree/components/space-tree-row";
import type { SpaceTreeNode } from "@/features/page/tree/types";
import { clearPendingCreates } from "./pending-create";

type Deferred = { resolve: (v: unknown) => void };
const deferredCreates: Deferred[] = [];

const node = (id: string, name: string): SpaceTreeNode => ({
  id,
  slugId: `s-${id}`,
  name,
  position: "a0",
  spaceId: "s",
  parentPageId: null as unknown as string,
  hasChildren: false,
  children: [],
});

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  mocks.createPage.mockReset();
  deferredCreates.length = 0;
  mocks.createPage.mockImplementation(
    () => new Promise((resolve) => deferredCreates.push({ resolve })),
  );
  clearPendingCreates();
});
afterEach(() => cleanup());

function renderRows() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <MantineProvider env="test">
      <QueryClientProvider client={client}>
        <MemoryRouter>
          {[node("p-a", "Alpha"), node("p-b", "Beta")].map((n) => (
            <SpaceTreeRow
              key={n.id}
              node={n}
              level={0}
              isOpen={false}
              hasChildren={false}
              isSelected={false}
              isDragging={false}
              isReceivingDrop={null}
              rowRef={() => {}}
              tabIndex={-1}
              treeItemProps={{
                role: "treeitem",
                "aria-level": 1,
                "aria-label": n.name,
                "data-row-id": n.id,
              }}
              toggleOpen={() => {}}
              readOnly={false}
            />
          ))}
        </MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

const plus = (name: string) =>
  screen.getByRole("button", { name: `Create subpage of ${name}` }) as HTMLButtonElement;
const busy = (name: string) => ({
  ariaBusy: plus(name).getAttribute("aria-busy"),
  disabled: plus(name).disabled,
});
const IDLE = { ariaBusy: null, disabled: false };
const BUSY = { ariaBusy: "true", disabled: true };

describe("the tree row's create button while its create is in flight", () => {
  it("only that row is busy, until the create resolves", async () => {
    renderRows();
    expect(busy("Alpha")).toEqual(IDLE);

    await act(async () => {
      fireEvent.click(plus("Alpha"));
    });
    expect(mocks.createPage).toHaveBeenCalledWith({ spaceId: "s", parentPageId: "p-a" });
    expect(busy("Alpha")).toEqual(BUSY);
    expect(busy("Beta")).toEqual(IDLE);

    await act(async () => {
      deferredCreates[0].resolve({
        id: "new",
        slugId: "s-new",
        title: "",
        position: "a1",
        spaceId: "s",
        parentPageId: "p-a",
      });
    });
    expect(busy("Alpha")).toEqual(IDLE);
  });
});
