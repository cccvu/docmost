// wiki-v2 #1172: the Share modal's Access tab body (the access list) is shown only in remote mode AND to a user who
// administers the space (the server's own gate for these routes), decided when the modal opens; ticket 1180 also shows
// the tab to a person whose own AI agent control applies. The only tabs are Access and Publish; a failed
// permission-info read shows an error with Retry, never an endless spinner.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider, modals } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AxiosError } from "axios";

const svc = vi.hoisted(() => ({ getPageRestrictionInfo: vi.fn() }));
vi.mock("@/ee/page-permission/services/page-permission-service", () => svc);

const i18n = vi.hoisted(() => ({ t: (k: string) => k }));
vi.mock("react-i18next", () => ({
  useTranslation: () => i18n,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const authMode = vi.hoisted(() => ({ native: false }));
vi.mock("@/features/auth-native/lib/auth-mode", () => ({
  isNativeAuthEnabled: () => authMode.native,
}));

const state = vi.hoisted(() => ({ space: undefined as unknown }));
vi.mock("@/features/space/queries/space-query", () => ({
  useSpaceQuery: () => ({ data: state.space }),
}));
vi.mock("@/features/page/queries/page-query", () => ({
  usePageQuery: () => ({
    data: { id: "page-1", slugId: "slug1", permissions: { hasRestriction: false } },
  }),
}));
vi.mock("@/features/share/queries/share-query", () => ({
  useShareForPageQuery: () => ({ data: undefined }),
}));
vi.mock("@/features/user/atoms/current-user-atom", async () => {
  const { atom } = await import("jotai");
  return { workspaceAtom: atom({ settings: {} }), userAtom: atom({ id: "me" }) };
});
vi.mock("@/ee/page-permission/components/publish-tab", () => ({
  PublishTab: () => <div>publish-panel</div>,
}));
vi.mock("@/features/share-lifecycle/share-expiry", () => ({ ShareExpiry: () => null }));
vi.mock("@/ee/page-permission/components/page-permission-tab", () => ({
  PagePermissionTab: ({ restrictionInfo }: { restrictionInfo: unknown }) => (
    <div data-testid="access-panel">{JSON.stringify(restrictionInfo)}</div>
  ),
}));

import { PageShareModal } from "@/ee/page-permission/components/page-share-modal";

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

const ADMIN = { membership: { permissions: [{ action: "manage", subject: "settings" }] } };
const EDITOR = {
  membership: {
    permissions: [
      { action: "read", subject: "settings" },
      { action: "manage", subject: "page" },
    ],
  },
};
const INFO = {
  hasDirectRestriction: false,
  hasInheritedRestriction: false,
  hasUnrestrictedSubpages: false,
  userAccess: { canView: true, canEdit: true, canManage: true },
};

let client: QueryClient;
beforeEach(() => {
  svc.getPageRestrictionInfo.mockReset();
  svc.getPageRestrictionInfo.mockResolvedValue(INFO);
  authMode.native = false;
  state.space = ADMIN;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(cleanup);

function tree() {
  return (
    <QueryClientProvider client={client}>
      <MantineProvider env="test">
        <ModalsProvider>
          <MemoryRouter initialEntries={["/s/space1/p/slug1"]}>
            <Routes>
              <Route path="/s/:spaceSlug/p/:pageSlug" element={<PageShareModal />} />
            </Routes>
          </MemoryRouter>
        </ModalsProvider>
      </MantineProvider>
    </QueryClientProvider>
  );
}

const openModal = () => fireEvent.click(screen.getByRole("button", { name: "Share" }));
const tabNames = () => screen.getAllByRole("tab").map((el) => el.textContent);

describe("gate: remote mode AND space Manage Settings", () => {
  it.each([
    ["remote, space admin", false, ADMIN, true],
    ["native, space admin", true, ADMIN, false],
    ["remote, editor (no Manage Settings)", false, EDITOR, false],
    ["native, editor", true, EDITOR, false],
    ["remote, space not loaded", false, undefined, false],
  ])("%s", async (_name, native, space, shown) => {
    authMode.native = native;
    state.space = space;
    render(tree());
    openModal();
    if (shown) {
      expect(tabNames()).toEqual(["Access", "Publish"]);
      expect(screen.getByRole("tab", { name: "Access" }).getAttribute("aria-selected")).toBe("true");
      expect(await screen.findByTestId("access-panel")).toBeTruthy();
      expect(svc.getPageRestrictionInfo).toHaveBeenCalledWith("page-1");
    } else {
      expect(tabNames()).toEqual(["Publish"]);
      expect(screen.getByText("publish-panel")).toBeTruthy();
      expect(svc.getPageRestrictionInfo).not.toHaveBeenCalled();
    }
  });

  it("is recomputed on open: the tab appears once the space query lands", async () => {
    state.space = undefined;
    const view = render(tree());
    openModal();
    expect(tabNames()).toEqual(["Publish"]);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    state.space = ADMIN;
    view.rerender(tree());
    openModal();
    await waitFor(() => expect(tabNames()).toEqual(["Access", "Publish"]));
    expect(screen.getByRole("tab", { name: "Access" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("a failed permission-info read", () => {
  it("shows an error with Retry, and Retry reads again", async () => {
    svc.getPageRestrictionInfo.mockRejectedValueOnce(
      new AxiosError("Not Found", "ERR_BAD_REQUEST", undefined, {}, {
        status: 404,
        statusText: "",
        data: {},
        headers: {},
        config: {} as never,
      }),
    );
    render(tree());
    openModal();
    expect(await screen.findByText("Couldn't load this page's access settings.")).toBeTruthy();
    expect(screen.queryByTestId("access-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("access-panel")).toBeTruthy();
    expect(svc.getPageRestrictionInfo).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Couldn't load this page's access settings.")).toBeNull();
  });
});

describe("Esc on a confirmation opened from the dialog", () => {
  // A browser runs no task between the two Esc listeners, but async act waits one, in which the dialog's 0 ms
  // Esc-hold release can fire on a loaded host (wiki-v2 #1182): hold timers so only nextTask releases it.
  // No findBy*/waitFor after holdTimers(): RTL's async wrapper awaits a 0 ms timer it advances only under Jest.
  const holdTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // A second key press arrives in a later task: fire the 0 ms timers inside act, so the Esc-hold release fires first
  // (a longer hold stays pending and fails the test).
  const nextTask = () => act(() => { vi.advanceTimersByTime(0); });
  afterEach(() => vi.useRealTimers());

  it("closes only the confirmation; the Share dialog stays open", async () => {
    render(tree());
    openModal();
    await screen.findByRole("dialog", { name: "Share" });
    act(() => {
      modals.openConfirmModal({
        title: "confirm-title",
        labels: { confirm: "Yes", cancel: "No" },
      });
    });
    await screen.findByRole("dialog", { name: "confirm-title" });
    holdTimers();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "confirm-title" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Share" })).toBeTruthy();
    await nextTask();
    expect(screen.getByRole("dialog", { name: "Share" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Share" })).toBeNull();
  });

  it("a browser's order: the confirmation closes before the dialog's Esc listener runs, and the dialog stays open", async () => {
    // Guards the dialog's Esc hold. A real keydown runs a microtask checkpoint between window listeners: the
    // confirmation's listener closes it and React re-renders before the dialog's listener reads closeOnEscape. Model
    // that: close it with a microtask checkpoint (async act, kept async) while timers are held, so Esc lands before any
    // timer task runs and an Esc hold released by a microtask would fail here.
    render(tree());
    openModal();
    await screen.findByRole("dialog", { name: "Share" });
    act(() => {
      modals.openConfirmModal({ title: "confirm-title", labels: { confirm: "Yes", cancel: "No" } });
    });
    await screen.findByRole("dialog", { name: "confirm-title" });
    holdTimers();
    await act(async () => modals.closeAll());
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Share" })).toBeTruthy();
    await nextTask();
    expect(screen.getByRole("dialog", { name: "Share" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Share" })).toBeNull();
  });
});
