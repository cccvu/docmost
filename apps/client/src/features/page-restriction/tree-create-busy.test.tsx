// A sidebar tree row's "+" is busy (aria-busy + aria-disabled, spinner; never `disabled`, which would drop a keyboard
// user's focus) from the click until the create under its own page has answered, including the lazy-load before a
// create under an unexpanded parent (the failed case is pinned on the hook, page-create-guard.test.tsx).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";

const mocks = vi.hoisted(() => ({ createPage: vi.fn(), fetchChildren: vi.fn() }));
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
vi.mock("@/features/page/queries/page-query.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchAllAncestorChildren: mocks.fetchChildren,
}));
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
  mocks.fetchChildren.mockReset();
  deferredCreates.length = 0;
  mocks.createPage.mockImplementation(
    () => new Promise((resolve) => deferredCreates.push({ resolve })),
  );
  clearPendingCreates();
});
afterEach(() => cleanup());

function LocationProbe() {
  return <div data-testid="loc">{useLocation().pathname}</div>;
}

function renderRows(nodes = [node("p-a", "Alpha"), node("p-b", "Beta")]) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <MantineProvider env="test">
      <QueryClientProvider client={client}>
        <MemoryRouter>
          {nodes.map((n) => (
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
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

const plus = (name: string) =>
  screen.getByRole("button", { name: `Create subpage of ${name}` }) as HTMLButtonElement;
const busy = (name: string) => ({
  ariaBusy: plus(name).getAttribute("aria-busy"),
  ariaDisabled: plus(name).getAttribute("aria-disabled"),
  disabled: plus(name).disabled,
  spinner: plus(name).querySelector(".mantine-Loader-root") !== null,
});
const IDLE = { ariaBusy: "false", ariaDisabled: null, disabled: false, spinner: false };
const BUSY = { ariaBusy: "true", ariaDisabled: "true", disabled: false, spinner: true };
const created = (id: string, parentPageId: string) => ({
  id,
  slugId: `s-${id}`,
  title: "",
  position: "a1",
  spaceId: "s",
  parentPageId,
});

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
      deferredCreates[0].resolve(created("new", "p-a"));
    });
    expect(busy("Alpha")).toEqual(IDLE);
  });

  it("a click on the busy '+' keeps focus, fires no second create and never follows the row's link", async () => {
    renderRows();
    plus("Alpha").focus();
    await act(async () => {
      fireEvent.click(plus("Alpha"));
    });
    expect(busy("Alpha")).toEqual(BUSY);
    expect(document.activeElement).toBe(plus("Alpha"));

    let notCancelled = true;
    await act(async () => {
      notCancelled = fireEvent.click(plus("Alpha"));
    });
    expect(notCancelled).toBe(false); // preventDefault ran: the enclosing link does not navigate
    expect(screen.getByTestId("loc").textContent).toBe("/");
    expect(mocks.createPage).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(plus("Alpha"));
  });

  it("busy from the click while an unexpanded parent's children load, and a re-click then starts nothing", async () => {
    let loadChildren!: (v: unknown) => void;
    mocks.fetchChildren.mockImplementation(
      () => new Promise((resolve) => (loadChildren = resolve)),
    );
    renderRows([{ ...node("p-a", "Alpha"), hasChildren: true }]);

    await act(async () => {
      fireEvent.click(plus("Alpha"));
    });
    expect(mocks.fetchChildren).toHaveBeenCalledTimes(1);
    expect(mocks.createPage).not.toHaveBeenCalled();
    expect(busy("Alpha")).toEqual(BUSY);

    await act(async () => {
      fireEvent.click(plus("Alpha"));
    });
    expect(mocks.fetchChildren).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loc").textContent).toBe("/");

    await act(async () => {
      loadChildren([]);
    });
    expect(mocks.createPage).toHaveBeenCalledTimes(1);
    expect(busy("Alpha")).toEqual(BUSY);

    await act(async () => {
      deferredCreates[0].resolve(created("new", "p-a"));
    });
    expect(busy("Alpha")).toEqual(IDLE);
  });
});

describe("the row's actions while its create is busy", () => {
  // The actions show only on hover/focus; a rule keyed on the busy "+" keeps them shown, so the spinner never
  // vanishes when the pointer leaves the row. jsdom applies no CSS modules, so this pins the rule itself.
  it("tree.module.css keeps .actions visible while a descendant is aria-busy", () => {
    const css = readFileSync(
      resolve(__dirname, "../page/tree/styles/tree.module.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.actions:has\(\[aria-busy="true"\]\)\s*\{\s*opacity:\s*1;\s*pointer-events:\s*auto;/,
    );
  });
});
