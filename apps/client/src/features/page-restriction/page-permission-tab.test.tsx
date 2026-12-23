// wiki-v2 #1172: Share → Access in remote mode. A refused change is offered disabled with its reason; every
// unrestrict is confirmed; each write's outcome is told honestly (I89) and is followed by a re-read of the server's
// state; a step-up says nothing; nothing escapes as an unhandled rejection. The picker offers people only (#797)
// and never shows the remote-mode synthetic email.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders } from "axios";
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

// The real addresses lookup: answered here, so no test reaches the network from jsdom.
const platform = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/platform-client", () => ({ default: { get: (...a: unknown[]) => platform.get(...a) } }));

const notify = vi.hoisted(() => vi.fn());
vi.mock("@mantine/notifications", () => ({ notifications: { show: notify } }));

const i18n = vi.hoisted(() => ({ t: (k: string) => k }));
vi.mock("react-i18next", () => ({
  useTranslation: () => i18n,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const authMode = vi.hoisted(() => ({ native: false }));
vi.mock("@/features/auth-native/lib/auth-mode", () => ({
  isNativeAuthEnabled: () => authMode.native,
}));

vi.mock("@/features/user/atoms/current-user-atom", async () => {
  const { atom } = await import("jotai");
  return { userAtom: atom({ id: "me" }) };
});

const search = vi.hoisted(() => ({
  last: undefined as unknown,
  answer: {
    data: {
      users: [{ id: "u1", name: "Alice", email: "alice@shadow.example", avatarUrl: null }],
      groups: [{ id: "g1", name: "Team" }],
    },
    isLoading: false,
  },
}));
vi.mock("@/features/page/queries/page-query", () => ({
  usePageQuery: () => ({ data: { id: "page-1", spaceId: "space-1" } }),
}));
vi.mock("@/features/search/queries/search-query.ts", () => ({
  useSearchSuggestionsQuery: (args: unknown) => {
    search.last = args;
    return search.answer;
  },
}));

// The barrel the tab imports from also exports the modal and the Publish tab; their editor/share graph is not
// under test here.
vi.mock("@/ee/page-permission/components/page-share-modal", () => ({ PageShareModal: () => null }));
vi.mock("@/ee/page-permission/components/publish-tab", () => ({ PublishTab: () => null }));

import { PagePermissionTab } from "@/ee/page-permission/components/page-permission-tab";
import { MultiMemberSelect } from "@/features/space/components/multi-member-select";
import {
  usePageRestrictionInfoQuery,
  useRestrictPageMutation,
} from "@/ee/page-permission/queries/page-permission-query";
import { createAppQueryClient } from "@/features/request-errors/query-client";
import type { IPageRestrictionInfo } from "@/ee/page-permission/types/page-permission.types";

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
  if (!(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver) {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  Element.prototype.scrollIntoView ??= () => {};
});

const PAGE = "11111111-1111-1111-1111-111111111111";
const UNKNOWN = "Couldn't confirm whether this was saved — showing the current settings";
const PENDING = "Saved; it may take a moment to take effect everywhere";
const SUBPAGES_RESTRICT =
  "Some sub-pages, including any in the trash, have no access list of their own. Restrict them first; restore a trashed one to restrict it, or delete it permanently. Restoring makes it, and the sub-pages trashed with it, readable to everyone in the space until each is restricted.";
const SUBPAGES_UNRESTRICT =
  "Some sub-pages, including any in the trash, have no access list of their own, so no one can open them, and opening this page would show them to everyone in the space. An administrator must restrict them through the API first.";

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
let client: QueryClient;

beforeEach(() => {
  Object.values(svc).forEach((f) => f.mockReset());
  notify.mockReset();
  platform.get.mockReset();
  platform.get.mockResolvedValue({ data: { viewer: "me", people: [] } });
  authMode.native = false;
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
  svc.getPagePermissions.mockResolvedValue({
    items: [{ id: "u2", type: "user", name: "Bob", role: "reader", createdAt: "" }],
    meta: { hasNextPage: false, nextCursor: null },
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

afterEach(async () => {
  // Let any stray rejection surface before the listener goes.
  await new Promise((r) => setTimeout(r, 0));
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
  cleanup();
});

function info(over: Partial<IPageRestrictionInfo> & { canEdit?: boolean } = {}): IPageRestrictionInfo {
  const { canEdit = true, ...rest } = over;
  return {
    hasDirectRestriction: false,
    hasInheritedRestriction: false,
    hasUnrestrictedSubpages: false,
    userAccess: { canView: true, canEdit, canManage: true },
    ...rest,
  };
}

function renderTab(restrictionInfo: IPageRestrictionInfo) {
  return render(
    <QueryClientProvider client={client}>
      <MantineProvider env="test">
        <ModalsProvider>
          <PagePermissionTab pageId={PAGE} restrictionInfo={restrictionInfo} />
        </ModalsProvider>
      </MantineProvider>
    </QueryClientProvider>,
  );
}

function httpError(status: number, data?: unknown): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError(`HTTP ${status}`, "ERR_BAD_RESPONSE", { headers } as never, {}, {
    status,
    statusText: "",
    data,
    headers: {},
    config: { headers } as never,
  });
}

// Seed the four reads the tab's writes must re-read, the page under both its id and its slug.
function seedReads() {
  const keys = [
    ["pages", PAGE],
    ["pages", "slug-1"],
    ["page-restriction-info", PAGE],
    ["page-permissions", PAGE],
    ["breadcrumbs", PAGE],
  ];
  const seed: Record<string, unknown> = {
    pages: { id: PAGE },
    "page-permissions": { pages: [{ items: [], meta: { hasNextPage: false } }], pageParams: [undefined] },
  };
  keys.forEach((k) => client.setQueryData(k, seed[k[0]] ?? {}));
  client.setQueryData(["pages", "other"], { id: "other" });
  return keys;
}
const invalidated = (k: unknown[]) => client.getQueryState(k)?.isInvalidated === true;

async function openAccessMenu() {
  fireEvent.click(screen.getByTestId("general-access-select"));
  return screen.findAllByRole("menuitem");
}
const isDisabled = (el: HTMLElement) =>
  el.hasAttribute("disabled") || el.getAttribute("data-disabled") === "true";
const item = (items: HTMLElement[], label: string) =>
  items.find((el) => el.textContent?.startsWith(label)) as HTMLElement;

describe("disabled options carry the server's reason", () => {
  it("open page with an unrestricted sub-page: Restricted is disabled, reason shown, no write", async () => {
    renderTab(info({ hasUnrestrictedSubpages: true }));
    const reason = SUBPAGES_RESTRICT;
    expect(screen.getByTestId("access-blocked-reason").textContent).toBe(reason);
    const restricted = item(await openAccessMenu(), "Restricted");
    expect(isDisabled(restricted)).toBe(true);
    expect(restricted.textContent).toContain(reason);
    fireEvent.click(restricted);
    expect(svc.restrictPage).not.toHaveBeenCalled();
  });

  it.each([
    ["cannot_edit", { canEdit: false }, "You need edit access to this page to open it to everyone."],
    [
      "parent_restricted",
      { hasInheritedRestriction: true },
      "A parent page is restricted, so this page must keep its own access list.",
    ],
    ["exposed_subpages", { hasUnrestrictedSubpages: true }, SUBPAGES_UNRESTRICT],
  ])("restricted page, %s: Open and Remove all are disabled with the reason", async (_n, over, reason) => {
    renderTab(info({ hasDirectRestriction: true, ...over }));
    expect(screen.getByTestId("access-blocked-reason").textContent).toBe(reason);
    expect(isDisabled(await screen.findByRole("button", { name: "Remove all" }))).toBe(true);
    const open = item(await openAccessMenu(), "Open");
    expect(isDisabled(open)).toBe(true);
    fireEvent.click(open);
    expect(svc.unrestrictPage).not.toHaveBeenCalled();
  });

  const OWN_LIST =
    "A page's own access list replaces its parent's, so only the people listed on this page can open it.";
  const checked = (el: HTMLElement) => el.querySelector(".tabler-icon-check") !== null;

  it("a nested page names no ancestor and says its own list replaces the parent's", async () => {
    renderTab(info({ hasDirectRestriction: true, hasInheritedRestriction: true }));
    expect(screen.getByText("A parent page is restricted")).toBeTruthy();
    expect(screen.getByText(OWN_LIST)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    const items = await openAccessMenu();
    expect(checked(item(items, "Restricted"))).toBe(true);
    expect(checked(item(items, "Open"))).toBe(false);
  });

  it("a page restricted only by a parent checks neither option and mentions no list it lacks", async () => {
    renderTab(info({ hasInheritedRestriction: true }));
    expect(screen.getByText("A parent page is restricted")).toBeTruthy();
    expect(screen.queryByText(OWN_LIST)).toBeNull();
    const items = await openAccessMenu();
    expect(checked(item(items, "Open"))).toBe(false);
    expect(checked(item(items, "Restricted"))).toBe(false);
  });

  it("an open page checks Open", async () => {
    renderTab(info());
    expect(checked(item(await openAccessMenu(), "Open"))).toBe(true);
  });
});

describe("every unrestrict is confirmed", () => {
  it("via the Open option: cancel writes nothing, confirm unrestricts", async () => {
    svc.unrestrictPage.mockResolvedValue({ propagation: "confirmed" });
    renderTab(info({ hasDirectRestriction: true }));
    fireEvent.click(item(await openAccessMenu(), "Open"));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open to everyone" })).toBeNull());
    expect(svc.unrestrictPage).not.toHaveBeenCalled();

    fireEvent.click(item(await openAccessMenu(), "Open"));
    expect(
      await screen.findByText("Everyone in this space will be able to open it; its access list is cleared."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open to everyone" }));
    await waitFor(() => expect(svc.unrestrictPage).toHaveBeenCalledWith(PAGE));
    expect(notify).not.toHaveBeenCalled(); // a confirmed success says nothing
  });

  it("via Remove all (a real, focusable button)", async () => {
    svc.unrestrictPage.mockResolvedValue({ propagation: "confirmed" });
    renderTab(info({ hasDirectRestriction: true }));
    const removeAll = await screen.findByRole("button", { name: "Remove all" });
    removeAll.focus();
    expect(document.activeElement).toBe(removeAll);
    fireEvent.click(removeAll);
    fireEvent.click(await screen.findByRole("button", { name: "Open to everyone" }));
    await waitFor(() => expect(svc.unrestrictPage).toHaveBeenCalledWith(PAGE));
  });
});

describe("a change in flight", () => {
  const hold = () => {
    let release!: () => void;
    const done = new Promise<{ propagation: string }>((r) => (release = () => r({ propagation: "confirmed" })));
    return { done, release };
  };

  it("a second pick while a restrict is pending sends nothing; the select says it is busy", async () => {
    const write = hold();
    svc.restrictPage.mockReturnValue(write.done);
    renderTab(info());
    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    await waitFor(() => expect(svc.restrictPage).toHaveBeenCalledTimes(1));
    const select = screen.getByTestId("general-access-select");
    await waitFor(() => expect(select.getAttribute("aria-busy")).toBe("true"));
    expect(isDisabled(select)).toBe(false); // the trigger keeps focus
    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    write.release();
    await waitFor(() => expect(select.getAttribute("aria-busy")).toBeNull());
    expect(svc.restrictPage).toHaveBeenCalledTimes(1);
  });

  it("a second Open while an unrestrict is pending asks nothing and sends nothing; Remove all shows progress", async () => {
    const write = hold();
    svc.unrestrictPage.mockReturnValue(write.done);
    renderTab(info({ hasDirectRestriction: true }));
    fireEvent.click(item(await openAccessMenu(), "Open"));
    fireEvent.click(await screen.findByRole("button", { name: "Open to everyone" }));
    await waitFor(() => expect(svc.unrestrictPage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open to everyone" })).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove all" }).getAttribute("data-loading")).toBe("true"),
    );
    fireEvent.click(item(await openAccessMenu(), "Open"));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("button", { name: "Open to everyone" })).toBeNull();
    write.release();
    await waitFor(() => expect(screen.getByTestId("general-access-select").getAttribute("aria-busy")).toBeNull());
    expect(svc.unrestrictPage).toHaveBeenCalledTimes(1);
  });
});

describe("honest outcomes, then a re-read", () => {
  it.each([
    [
      "409 hides_subpages",
      httpError(409, { code: "hides_subpages", message: "restrict the sub-pages first" }),
      "restrict the sub-pages first",
      "red",
    ],
    [
      "coded 503 engine_busy",
      httpError(503, { code: "engine_busy", message: "busy" }),
      "Failed to restrict page (HTTP 503). Nothing changed. Try again in a moment.",
      "red",
    ],
    ["network error", new AxiosError("Network Error", "ERR_NETWORK"), UNKNOWN, "yellow"],
    ["uncoded 500", httpError(500, { message: "Internal server error" }), UNKNOWN, "yellow"],
    ["504", httpError(504, { code: "upstream_timeout", message: "may have been applied" }), UNKNOWN, "yellow"],
  ])("restrict refused by %s", async (_n, error, message, color) => {
    const keys = seedReads();
    svc.restrictPage.mockRejectedValue(error);
    renderTab(info());
    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify).toHaveBeenCalledWith({ message, color });
    await waitFor(() => keys.forEach((k) => expect(invalidated(k)).toBe(true)));
    expect(invalidated(["pages", "other"])).toBe(false);
  });

  it("step_up_required shows nothing (the api client redirects) but still re-reads", async () => {
    const keys = seedReads();
    svc.restrictPage.mockRejectedValue(httpError(403, { code: "step_up_required", message: "confirm" }));
    renderTab(info());
    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    await waitFor(() => keys.forEach((k) => expect(invalidated(k)).toBe(true)));
    expect(notify).not.toHaveBeenCalled();
  });

  it("a pending propagation says it may take a moment", async () => {
    svc.restrictPage.mockResolvedValue({ propagation: "pending" });
    renderTab(info());
    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith({ message: PENDING, color: "blue" }));
  });

  it("an unknown add keeps the selection and re-reads the list", async () => {
    const keys = seedReads();
    svc.addPagePermission.mockRejectedValue(new AxiosError("Network Error", "ERR_NETWORK"));
    renderTab(info({ hasDirectRestriction: true }));
    fireEvent.click(screen.getByPlaceholderText("Search for users"));
    fireEvent.click(await screen.findByText("Alice"));
    await waitFor(() => expect(svc.getPagePermissions).toHaveBeenCalled());
    const listReads = svc.getPagePermissions.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith({ message: UNKNOWN, color: "yellow" }));
    expect(svc.addPagePermission).toHaveBeenCalledWith({ pageId: PAGE, role: "writer", userIds: ["u1"] });
    // The mounted list refetches at once; the other reads are marked stale.
    await waitFor(() => expect(svc.getPagePermissions.mock.calls.length).toBeGreaterThan(listReads));
    keys.filter((k) => k[0] !== "page-permissions").forEach((k) => expect(invalidated(k)).toBe(true));
    expect(isDisabled(screen.getByRole("button", { name: "Add" }))).toBe(false); // Alice is still selected
  });

  it("a refused role change and a refused removal are reported once, never unhandled", async () => {
    svc.updatePagePermissionRole.mockRejectedValue(httpError(403, { code: "self_grant", message: "not yourself" }));
    svc.removePagePermission.mockRejectedValue(httpError(500));
    renderTab(info({ hasDirectRestriction: true }));
    fireEvent.click(await screen.findByRole("button", { name: /Can view/ }));
    fireEvent.click(item(await screen.findAllByRole("menuitem"), "Can edit"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith({ message: "not yourself", color: "red" }));

    fireEvent.click(screen.getByRole("button", { name: /Can view/ }));
    fireEvent.click(item(await screen.findAllByRole("menuitem"), "Remove access"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith({ message: UNKNOWN, color: "yellow" }));
  });
});

describe("the picker (#797, #1172)", () => {
  it("the tab pins includeGroups={false} and says grantees must be space members", async () => {
    renderTab(info({ hasDirectRestriction: true }));
    expect(search.last).toMatchObject({ includeUsers: true, includeGroups: false });
    // wiki-v2 #1175: a users-only request with the page's space, which the server narrows for a space administrator.
    expect(search.last).toMatchObject({ spaceId: "space-1" });
    expect(search.last).not.toHaveProperty("includePages", true);
    expect(screen.getByText("Grantees must also be members of this space.")).toBeTruthy();
    fireEvent.click(screen.getByPlaceholderText("Search for users"));
    expect(await screen.findByText("Alice")).toBeTruthy();
    expect(screen.queryByText("Team")).toBeNull();
  });

  const renderPicker = () =>
    render(
      <QueryClientProvider client={client}>
        <MantineProvider env="test">
          <MultiMemberSelect onChange={() => {}} includeGroups={false} />
        </MantineProvider>
      </QueryClientProvider>,
    );

  it("shows no email in remote mode", async () => {
    renderPicker();
    fireEvent.click(screen.getByPlaceholderText("Search for users"));
    expect(await screen.findByText("Alice")).toBeTruthy();
    expect(screen.queryByText("alice@shadow.example")).toBeNull();
  });

  it("shows the email in native mode", async () => {
    authMode.native = true;
    renderPicker();
    fireEvent.click(screen.getByPlaceholderText("Search for users"));
    expect(await screen.findByText("alice@shadow.example")).toBeTruthy();
  });

  it("a grant row has no secondary line when the server sends none", async () => {
    renderTab(info({ hasDirectRestriction: true }));
    expect(await screen.findByText("Bob")).toBeTruthy();
    // The lookup answered (successfully, with no address for Bob), so the absence is not a failed request.
    await waitFor(() =>
      expect(platform.get).toHaveBeenCalledWith("/admin/spaces/space-1/people", { params: { ids: "u2" } }),
    );
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText("undefined")).toBeNull();
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it("a grant row never shows an email in remote mode, even if one is sent", async () => {
    svc.getPagePermissions.mockResolvedValue({
      items: [{ id: "u2", type: "user", name: "Bob", email: "bob@shadow.example", role: "reader", createdAt: "" }],
      meta: { hasNextPage: false, nextCursor: null },
    });
    renderTab(info({ hasDirectRestriction: true }));
    expect(await screen.findByText("Bob")).toBeTruthy();
    expect(screen.queryByText("bob@shadow.example")).toBeNull();
  });
});

describe("one open tab, restrict → open → restrict (#1172)", () => {
  // The tab as the Share dialog mounts it: its restriction read drives the props, against a server whose state
  // follows the writes, under the app's real query defaults (refetchOnMount=false, a 5-minute staleTime).
  function Mounted() {
    const { data } = usePageRestrictionInfoQuery(PAGE);
    return data ? <PagePermissionTab pageId={PAGE} restrictionInfo={data} /> : null;
  }

  it("the second restrict re-reads the access list and shows the current grants", async () => {
    let restricted = false;
    svc.getPageRestrictionInfo.mockImplementation(async () => info({ hasDirectRestriction: restricted }));
    svc.getPagePermissions.mockImplementation(async () => ({
      items: restricted ? [{ id: "me", type: "user", name: "Me", role: "writer", createdAt: "" }] : [],
      meta: { hasNextPage: false, nextCursor: null },
    }));
    svc.restrictPage.mockImplementation(async () => {
      restricted = true;
      return { propagation: "confirmed" };
    });
    svc.unrestrictPage.mockImplementation(async () => {
      restricted = false;
      return { propagation: "confirmed" };
    });
    client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <MantineProvider env="test">
          <ModalsProvider>
            <Mounted />
          </ModalsProvider>
        </MantineProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("general-access-select");
    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    expect(await screen.findByText(/\(You\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove all" })).toBeTruthy();

    fireEvent.click(item(await openAccessMenu(), "Open"));
    fireEvent.click(await screen.findByRole("button", { name: "Open to everyone" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove all" })).toBeNull());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const listReads = svc.getPagePermissions.mock.calls.length;

    fireEvent.click(item(await openAccessMenu(), "Restricted"));
    await waitFor(() => expect(svc.restrictPage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(svc.getPagePermissions.mock.calls.length).toBeGreaterThan(listReads));
    expect(await screen.findByText(/\(You\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove all" })).toBeTruthy();
  });
});

describe("a write on one page re-reads every page's restriction info (#1172)", () => {
  // Restricting child C clears parent P's sub-page blocker. P's info, as the Share dialog reads it under the app's
  // real query defaults (5-minute staleTime, refetchOnMount=false), must not be served from cache afterwards.
  const C = "22222222-2222-2222-2222-222222222222";
  let childRestricted = false;

  function Info({ pageId }: { pageId?: string }) {
    const { data } = usePageRestrictionInfoQuery(pageId);
    return <div data-testid="info">{data ? String(data.hasUnrestrictedSubpages) : "none"}</div>;
  }
  const wrap = (ui: ReactNode) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
  const reads = (id: string) => svc.getPageRestrictionInfo.mock.calls.filter(([x]) => x === id).length;
  const shown = (text: string) => waitFor(() => expect(screen.getByTestId("info").textContent).toBe(text));

  async function restrictChild() {
    const { result, unmount } = renderHook(() => useRestrictPageMutation(), {
      wrapper: ({ children }) => wrap(children),
    });
    await result.current.mutateAsync(C);
    unmount();
  }

  beforeEach(() => {
    childRestricted = false;
    svc.getPageRestrictionInfo.mockImplementation(async (id: string) =>
      id === C
        ? info({ hasDirectRestriction: childRestricted })
        : info({ hasUnrestrictedSubpages: !childRestricted }),
    );
    svc.restrictPage.mockImplementation(async () => {
      childRestricted = true;
      return { propagation: "confirmed" };
    });
    client = createAppQueryClient();
  });

  it("P's tab, unmounted during C's restrict, re-reads P when it mounts again", async () => {
    const first = render(wrap(<Info pageId={PAGE} />));
    await shown("true");
    first.unmount();
    await restrictChild();
    expect(reads(PAGE)).toBe(1);

    render(wrap(<Info pageId={PAGE} />));
    await shown("false");
    expect(reads(PAGE)).toBe(2);
  });

  it("P's dialog closed (query disabled) during C's restrict re-reads P when it opens again", async () => {
    const view = render(wrap(<Info pageId={PAGE} />));
    await shown("true");
    view.rerender(wrap(<Info pageId={undefined} />));
    await restrictChild();

    view.rerender(wrap(<Info pageId={PAGE} />));
    await shown("false");
    expect(reads(PAGE)).toBe(2);
  });

  it("every open re-reads P, so a change made elsewhere (another admin, another tab) is shown", async () => {
    const view = render(wrap(<Info pageId={PAGE} />));
    await shown("true");
    view.rerender(wrap(<Info pageId={undefined} />));
    childRestricted = true; // written by someone else: nothing in this client invalidated P
    view.rerender(wrap(<Info pageId={PAGE} />));
    await shown("false");
    expect(reads(PAGE)).toBe(2);
  });

  it("P's dialog left open while C is restricted re-reads P at once", async () => {
    render(wrap(<Info pageId={PAGE} />));
    await shown("true");
    await restrictChild();
    await shown("false");
    expect(reads(PAGE)).toBe(2);
  });
});

describe("small screens and assistive tech (#1172)", () => {
  it("the access menu is never wider than the viewport, so a long reason wraps", async () => {
    renderTab(info({ hasUnrestrictedSubpages: true }));
    await openAccessMenu();
    expect(screen.getByRole("menu").style.maxWidth).toBe("calc(100vw - 2rem)");
  });

  it("the unrestrict confirm names its close button and starts focus on Cancel", async () => {
    renderTab(info({ hasDirectRestriction: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove all" }));
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    expect(screen.getByRole("dialog").querySelector("button[aria-label='Close']")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(cancel));
  });

  it("after a confirmed Remove all, focus goes to the access select, not <body>", async () => {
    svc.unrestrictPage.mockResolvedValue({ propagation: "confirmed" });
    renderTab(info({ hasDirectRestriction: true }));
    const removeAll = await screen.findByRole("button", { name: "Remove all" });
    removeAll.focus();
    fireEvent.click(removeAll);
    fireEvent.click(await screen.findByRole("button", { name: "Open to everyone" }));
    await waitFor(() => expect(svc.unrestrictPage).toHaveBeenCalledWith(PAGE));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("general-access-select")));
    // and it stays there once the modal's own focus return has run
    await new Promise((r) => setTimeout(r, 50));
    expect(document.activeElement).toBe(screen.getByTestId("general-access-select"));
  });

  it("the access select and Remove all are described by the shown reason, and only while there is one", async () => {
    const describedBy = (el: HTMLElement) =>
      document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent;
    renderTab(info({ hasDirectRestriction: true, hasInheritedRestriction: true }));
    const reason = "A parent page is restricted, so this page must keep its own access list.";
    expect(describedBy(screen.getByTestId("general-access-select"))).toBe(reason);
    expect(describedBy(await screen.findByRole("button", { name: "Remove all" }))).toBe(reason);
    cleanup();
    renderTab(info({ hasDirectRestriction: true }));
    expect(screen.getByTestId("general-access-select").hasAttribute("aria-describedby")).toBe(false);
    expect((await screen.findByRole("button", { name: "Remove all" })).hasAttribute("aria-describedby")).toBe(false);
  });

  it("Remove all and a row's role button carry the small-screen touch-target class", async () => {
    renderTab(info({ hasDirectRestriction: true }));
    const removeAll = await screen.findByRole("button", { name: "Remove all" });
    const role = await screen.findByRole("button", { name: /Can view/ });
    expect(removeAll.className).toMatch(/touchTarget/);
    expect(role.className).toMatch(/touchTarget/);
  });
});
