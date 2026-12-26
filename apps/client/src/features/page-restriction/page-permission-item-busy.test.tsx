// A member's role menu (change role, Remove access) is disabled, and its roles read "Saving…", while an access change
// is in flight: one the tab started (restrict/unrestrict) or a member's own role change or removal. The trigger stays
// usable. The tab's "Add" is disabled while its restrict/unrestrict is in flight.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const svc = vi.hoisted(() => ({
  restrictPage: vi.fn(),
  unrestrictPage: vi.fn(),
  addPagePermission: vi.fn(),
  removePagePermission: vi.fn(),
  updatePagePermissionRole: vi.fn(),
  getPagePermissions: vi.fn(),
  getPageRestrictionInfo: vi.fn(),
}));
vi.mock("@/ee/page-permission/services/page-permission-service", () => svc);
vi.mock("@/lib/platform-client", () => ({ default: { get: vi.fn(() => new Promise(() => {})) } }));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));
const i18n = vi.hoisted(() => ({ t: (k: string) => k }));
vi.mock("react-i18next", () => ({
  useTranslation: () => i18n,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/features/user/atoms/current-user-atom", async () => {
  const { atom } = await import("jotai");
  return { userAtom: atom({ id: "me" }) };
});
vi.mock("@/features/page/queries/page-query", () => ({ usePageQuery: () => ({ data: undefined }) }));
vi.mock("@/features/search/queries/search-query.ts", () => ({
  useSearchSuggestionsQuery: () => ({ data: undefined, isLoading: false }),
}));
// A stand-in picker: one click selects a person, so "Add" is enabled only by the busy state under test.
vi.mock("@/features/space/components/multi-member-select", () => ({
  MultiMemberSelect: ({ onChange }: { onChange: (ids: string[]) => void }) => (
    <button type="button" onClick={() => onChange(["user-u3"])}>
      pick
    </button>
  ),
}));
// The barrel the list imports from also exports the modal and the Publish tab, which are not under test here.
vi.mock("@/ee/page-permission/components/page-share-modal", () => ({ PageShareModal: () => null }));
vi.mock("@/ee/page-permission/components/publish-tab", () => ({ PublishTab: () => null }));

import { PagePermissionItem } from "@/ee/page-permission/components/page-permission-item";
import { PagePermissionList } from "@/ee/page-permission/components/page-permission-list";
import { PagePermissionTab } from "@/ee/page-permission/components/page-permission-tab";

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  for (const name of ["ResizeObserver", "IntersectionObserver"]) {
    (globalThis as Record<string, unknown>)[name] ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  Element.prototype.scrollIntoView ??= () => {};
});

const PAGE = "0190a000-0000-7000-8000-0000000000aa";
const MEMBER = { id: "u2", type: "user", name: "Sam Lee", role: "reader", avatarUrl: null, createdAt: "" };

let client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  svc.getPagePermissions.mockResolvedValue({ items: [MEMBER], meta: { hasNextPage: false, nextCursor: null } });
});
afterEach(() => {
  cleanup();
  client.clear();
});

const wrap = (ui: ReactNode) =>
  render(
    <QueryClientProvider client={client}>
      <MantineProvider env="test">
        <ModalsProvider>{ui}</ModalsProvider>
      </MantineProvider>
    </QueryClientProvider>,
  );

async function openMenu() {
  const trigger = (await screen.findByRole("button", { name: /Can view/ })) as HTMLButtonElement;
  expect(trigger.disabled).toBe(false);
  fireEvent.click(trigger);
  const items = (await screen.findAllByRole("menuitem")) as HTMLButtonElement[];
  const canEdit = items.find((el) => el.textContent?.includes("Can edit"))!;
  const remove = items.find((el) => el.textContent?.includes("Remove access"))!;
  expect(canEdit).toBeTruthy();
  expect(remove).toBeTruthy();
  return { canEdit, remove };
}

describe("PagePermissionItem role menu", () => {
  const renderItem = (busy: boolean) => {
    const onRoleChange = vi.fn();
    const onRemove = vi.fn();
    wrap(
      <PagePermissionItem
        member={MEMBER as never}
        onRoleChange={onRoleChange}
        onRemove={onRemove}
        busy={busy}
      />,
    );
    return { onRoleChange, onRemove };
  };

  it("disables change role and Remove access while a change is in flight", async () => {
    const calls = renderItem(true);
    const menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(true);
    expect(menu.remove.disabled).toBe(true);
    expect(menu.canEdit.textContent).toContain("Saving…");
    fireEvent.click(menu.canEdit);
    fireEvent.click(menu.remove);
    expect(calls.onRoleChange).not.toHaveBeenCalled();
    expect(calls.onRemove).not.toHaveBeenCalled();
  });

  it("enables them and acts when nothing is in flight", async () => {
    const calls = renderItem(false);
    let menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(false);
    expect(menu.remove.disabled).toBe(false);
    expect(menu.canEdit.textContent).not.toContain("Saving…");
    fireEvent.click(menu.canEdit);
    expect(calls.onRoleChange).toHaveBeenCalledWith("u2", "user", "writer");
    menu = await openMenu();
    fireEvent.click(menu.remove);
    expect(calls.onRemove).toHaveBeenCalledWith("u2", "user");
  });
});

describe("PagePermissionTab passes its busy state to the member list", () => {
  it("while an unrestrict is in flight", async () => {
    svc.unrestrictPage.mockReturnValue(new Promise(() => {}));
    wrap(
      <PagePermissionTab
        pageId={PAGE}
        restrictionInfo={{
          hasDirectRestriction: true,
          hasInheritedRestriction: false,
          hasUnrestrictedSubpages: false,
          userAccess: { canView: true, canEdit: true, canManage: true },
        }}
      />,
    );
    expect((await openMenu()).remove.disabled).toBe(false);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "pick" }));
    const add = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
    expect(add.disabled).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "Remove all" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open to everyone" }));
    await waitFor(() => expect(svc.unrestrictPage).toHaveBeenCalledTimes(1));
    expect(add.disabled).toBe(true);
    fireEvent.click(add);
    expect(svc.addPagePermission).not.toHaveBeenCalled();
    const menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(true);
    expect(menu.remove.disabled).toBe(true);
  });
});

describe("PagePermissionList passes busy to each member", () => {
  it("while the tab's restrict/unrestrict is in flight", async () => {
    wrap(<PagePermissionList pageId={PAGE} canManage busy />);
    const menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(true);
    expect(menu.remove.disabled).toBe(true);
  });

  it("while a member's own role change is in flight, and not before", async () => {
    svc.updatePagePermissionRole.mockReturnValue(new Promise(() => {}));
    wrap(<PagePermissionList pageId={PAGE} canManage />);
    let menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(false);
    fireEvent.click(menu.canEdit);
    await waitFor(() => expect(svc.updatePagePermissionRole).toHaveBeenCalledTimes(1));
    menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(true);
    expect(menu.remove.disabled).toBe(true);
  });

  it("while a member's own removal is in flight, and not before", async () => {
    svc.removePagePermission.mockReturnValue(new Promise(() => {}));
    wrap(<PagePermissionList pageId={PAGE} canManage />);
    let menu = await openMenu();
    expect(menu.remove.disabled).toBe(false);
    fireEvent.click(menu.remove);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(svc.removePagePermission).toHaveBeenCalledTimes(1));
    menu = await openMenu();
    expect(menu.canEdit.disabled).toBe(true);
    expect(menu.remove.disabled).toBe(true);
  });
});
