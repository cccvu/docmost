// wiki-v2 UI cleanup: the space menu offers "Export space" (and mounts its modal) only to a caller
// with space Manage Settings — what the server's spaces/export requires (export.controller.ts).
// Import pages and Trash keep their Manage Page gate. Real CASL over the space's serialized rules.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const ADMIN_RULES = [
  { action: "manage", subject: "settings" },
  { action: "manage", subject: "member" },
  { action: "manage", subject: "page" },
];
const WRITER_RULES = [
  { action: "read", subject: "settings" },
  { action: "read", subject: "member" },
  { action: "manage", subject: "page" },
];

const spaceState = vi.hoisted(() => ({
  rules: [] as unknown[] | undefined,
}));
vi.mock("@/features/space/queries/space-query.ts", () => ({
  useGetSpaceBySlugQuery: () => ({
    data: {
      id: "sp1",
      slug: "eng",
      name: "Engineering",
      logo: null,
      membership: { permissions: spaceState.rules },
    },
  }),
}));

vi.mock("@/features/space/queries/space-watcher-query.ts", () => ({
  useSpaceWatchStatusQuery: () => ({ data: { watching: false } }),
  useWatchSpaceMutation: () => ({ mutate: vi.fn() }),
  useUnwatchSpaceMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/features/favorite/queries/favorite-query", () => ({
  useFavoriteIds: () => new Set<string>(),
  useAddFavoriteMutation: () => ({ mutate: vi.fn() }),
  useRemoveFavoriteMutation: () => ({ mutate: vi.fn() }),
}));
// The parent ids (null: the root) with a create in flight.
const creating = vi.hoisted(() => new Set<string | null>());
const handleCreate = vi.hoisted(() => vi.fn());
vi.mock("@/features/page/tree/hooks/use-tree-mutation.ts", () => ({
  useTreeMutation: () => ({
    handleCreate,
    isCreating: (parentId: string | null) => creating.has(parentId),
  }),
}));
vi.mock("@/features/page/tree/components/space-tree.tsx", () => ({
  default: () => null,
}));
vi.mock("@/features/space/components/settings-modal.tsx", () => ({
  default: () => null,
}));
vi.mock("@/features/editor-ux/lazy/page-import-modal-lazy", () => ({
  PageImportModal: () => <div data-testid="import-modal" />,
}));
vi.mock("@/components/common/export-modal", () => ({
  default: () => <div data-testid="export-modal" />,
}));
vi.mock("./switch-space", () => ({ SwitchSpace: () => null }));
vi.mock("@/ee/template/components/template-picker-modal", () => ({
  default: () => null,
}));
vi.mock("@/ee/hooks/use-feature", () => ({ useHasFeature: () => false }));
vi.mock("@/components/layouts/global/hooks/atoms/sidebar-atom.ts", async () => {
  const { atom } = await import("jotai");
  return { mobileSidebarAtom: atom(false) };
});
vi.mock("@/components/layouts/global/hooks/hooks/use-toggle-sidebar.ts", () => ({
  useToggleSidebar: () => vi.fn(),
}));
vi.mock("@/features/search/constants", () => ({
  searchSpotlight: { open: vi.fn() },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { SpaceSidebar } from "./space-sidebar";

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

beforeEach(() => {
  spaceState.rules = [];
  creating.clear();
  handleCreate.mockClear();
});

afterEach(cleanup);

function renderSidebar() {
  render(
    <MantineProvider env="test">
      <MemoryRouter initialEntries={["/s/eng"]}>
        <Routes>
          <Route path="/s/:spaceSlug" element={<SpaceSidebar />} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

function openSpaceMenu() {
  renderSidebar();
  fireEvent.click(screen.getByRole("button", { name: "Space menu" }));
}

describe("SpaceSidebar — space menu Export gating", () => {
  it("space admin (Manage Settings): Import, Export and Trash; export modal mounted", () => {
    spaceState.rules = ADMIN_RULES;
    openSpaceMenu();

    expect(screen.getByRole("menuitem", { name: "Import pages" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Export space" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Trash" })).toBeTruthy();
    expect(screen.getByTestId("export-modal")).toBeTruthy();
  });

  it("space writer (Manage Page, no Manage Settings): Import and Trash, no Export", () => {
    spaceState.rules = WRITER_RULES;
    openSpaceMenu();

    expect(screen.getByRole("menuitem", { name: "Import pages" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Trash" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Export space" })).toBeNull();
    expect(screen.queryByTestId("export-modal")).toBeNull();
    expect(screen.getByTestId("import-modal")).toBeTruthy();
  });
});

describe("SpaceSidebar — space membership not loaded yet (#858 T2)", () => {
  it("permissions undefined: no Import, Export or Trash, and neither modal mounted (fails closed)", () => {
    spaceState.rules = undefined;
    openSpaceMenu();

    expect(screen.queryByRole("menuitem", { name: "Import pages" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Export space" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Trash" })).toBeNull();
    expect(screen.queryByTestId("export-modal")).toBeNull();
    expect(screen.queryByTestId("import-modal")).toBeNull();
  });
});

describe("SpaceSidebar — root create buttons while a create is in flight", () => {
  const rootButtons = () => ({
    newPage: screen.getByRole("button", { name: "New page" }) as HTMLButtonElement,
    header: screen.getByRole("button", { name: "Create page" }) as HTMLButtonElement,
  });
  const state = (button: HTMLButtonElement) => ({
    busy: button.getAttribute("aria-busy") === "true",
    ariaDisabled: button.getAttribute("aria-disabled") === "true",
    // Never `disabled`: that would drop a keyboard user's focus to the body if the create is refused.
    disabled: button.disabled,
    spinner: button.querySelector(".mantine-Loader-root") !== null,
    plus: button.querySelector(".tabler-icon-plus") !== null,
  });

  it("a root create in flight: both are busy (aria) but stay focusable, with a spinner", () => {
    spaceState.rules = WRITER_RULES;
    creating.add(null);
    renderSidebar();
    const { newPage, header } = rootButtons();

    const BUSY = { busy: true, ariaDisabled: true, disabled: false, spinner: true, plus: false };
    expect(state(newPage)).toEqual(BUSY);
    expect(state(header)).toEqual(BUSY);
    // The disabled look comes from the module's `.menu[aria-disabled="true"]` rule (below), never an inline style.
    expect(newPage.getAttribute("style")).toBeNull();
  });

  // jsdom applies no CSS modules, so this pins the rule the busy "New page" relies on as text.
  it('space-sidebar.module.css gives an aria-disabled menu item the disabled look', () => {
    const css = readFileSync(resolve(__dirname, "space-sidebar.module.css"), "utf8");
    const rule = /&\[aria-disabled="true"\]\s*\{([^}]*)&:hover\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/cursor:\s*not-allowed;/);
    expect(rule![1]).toMatch(/opacity:\s*0\.5;/);
    expect(rule![2]).toMatch(/background-color:\s*transparent;/);
  });

  it("a click on a busy root create starts nothing", () => {
    spaceState.rules = WRITER_RULES;
    creating.add(null);
    renderSidebar();
    const { newPage } = rootButtons();
    newPage.focus();
    fireEvent.click(newPage);
    expect(handleCreate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(newPage);
  });

  it.each([
    ["nothing in flight", []],
    ["only a subpage create in flight", ["page-1"]],
  ])("%s: both are free", (_name, parents) => {
    spaceState.rules = WRITER_RULES;
    parents.forEach((p) => creating.add(p));
    renderSidebar();
    const { newPage, header } = rootButtons();

    const FREE = { busy: false, ariaDisabled: false, disabled: false, spinner: false, plus: true };
    expect(state(newPage)).toEqual(FREE);
    expect(state(header)).toEqual(FREE);
  });
});
