// Share → Access in remote mode: two people with the same name are told apart by the real address the platform
// returns to an administrator who can already see them. Only a successful answer for the current user and space is
// shown, never the synthetic account address, and native mode is unchanged.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider, createStore } from "jotai";
import { AxiosError, AxiosHeaders } from "axios";
import type { ReactNode } from "react";

const platform = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/platform-client", () => ({ default: { get: (...a: unknown[]) => platform.get(...a) } }));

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

vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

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
  return { userAtom: atom<{ id: string } | null>({ id: "me" }) };
});

const pageQuery = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("@/features/page/queries/page-query", () => ({
  usePageQuery: (input: { pageId?: string }) => {
    pageQuery.calls.push(input);
    return { data: input.pageId ? { id: input.pageId, spaceId: "space-1" } : undefined };
  },
}));

const A = "0190a000-0000-7000-8000-00000000000a";
const B = "0190a000-0000-7000-8000-00000000000b";
const SAME_NAME = [
  { id: A, name: "Sam Lee", email: "a@native.example", avatarUrl: null },
  { id: B, name: "Sam Lee", email: "b@native.example", avatarUrl: null },
];
const search = vi.hoisted(() => ({ answer: { data: undefined as unknown, isLoading: false } }));
vi.mock("@/features/search/queries/search-query.ts", () => ({
  useSearchSuggestionsQuery: () => search.answer,
}));

// The barrel the list imports from also exports the modal and the Publish tab, which are not under test here.
vi.mock("@/ee/page-permission/components/page-share-modal", () => ({ PageShareModal: () => null }));
vi.mock("@/ee/page-permission/components/publish-tab", () => ({ PublishTab: () => null }));

import {
  isDisplayableEmail,
  useSpacePeopleEmails,
} from "@/features/page-restriction/use-space-people-emails";
import { MultiMemberSelect } from "@/features/space/components/multi-member-select";
import { PagePermissionList } from "@/ee/page-permission/components/page-permission-list";
import { userAtom } from "@/features/user/atoms/current-user-atom";
import { createAppQueryClient } from "@/features/request-errors/query-client";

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
  for (const name of ["ResizeObserver", "IntersectionObserver"]) {
    if (!(globalThis as Record<string, unknown>)[name]) {
      (globalThis as Record<string, unknown>)[name] = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  }
  Element.prototype.scrollIntoView ??= () => {};
});

const ADDR_A = "sam.lee@example.edu";
const ADDR_B = "sam.lee@example.org";
const PAGE = "0190a000-0000-7000-8000-0000000000aa";

let client: QueryClient;
let store: ReturnType<typeof createStore>;

beforeEach(() => {
  platform.get.mockReset();
  svc.getPagePermissions.mockReset();
  pageQuery.calls.length = 0;
  authMode.native = false;
  search.answer = { data: { users: SAME_NAME, groups: [] }, isLoading: false };
  svc.getPagePermissions.mockResolvedValue({
    items: SAME_NAME.map((u) => ({ ...u, type: "user", role: "reader", createdAt: "" })),
    meta: { hasNextPage: false, nextCursor: null },
  });
  // The app's real defaults (refetchOnMount=false, a 5-minute staleTime) the hook must override.
  client = createAppQueryClient();
  store = createStore();
  store.set(userAtom as never, { id: "me" } as never);
});

afterEach(() => {
  cleanup();
  client.clear();
});

const answer = (people: Array<{ id: string; email: string }>, viewer = "me") => ({ data: { viewer, people } });
const bothPeople = () => answer([{ id: A, email: ADDR_A }, { id: B, email: ADDR_B }]);

function httpError(status: number): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError(`HTTP ${status}`, "ERR_BAD_REQUEST", { headers } as never, {}, {
    status,
    statusText: "",
    data: {},
    headers: {},
    config: { headers } as never,
  });
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <JotaiProvider store={store}>
        <MantineProvider env="test">
          <ModalsProvider>{children}</ModalsProvider>
        </MantineProvider>
      </JotaiProvider>
    </QueryClientProvider>
  );
}

const renderPicker = () =>
  render(
    <Providers>
      <MultiMemberSelect onChange={() => {}} includeGroups={false} spaceId="space-1" />
    </Providers>,
  );

async function openPicker() {
  fireEvent.click(screen.getByPlaceholderText("Search for users"));
  expect(await screen.findAllByText("Sam Lee")).toHaveLength(2);
}

const renderList = (canManage = true) =>
  render(
    <Providers>
      <PagePermissionList pageId={PAGE} canManage={canManage} />
    </Providers>,
  );

const renderEmails = (people: Array<{ id: string }> = SAME_NAME) =>
  renderHook(() => useSpacePeopleEmails("space-1", people), { wrapper: Providers });

const peopleCalls = () => platform.get.mock.calls.filter(([url]) => String(url).endsWith("/people"));

describe("same-name people in Share → Access", () => {
  it("(a) tells two same-name people apart in the picker", async () => {
    platform.get.mockResolvedValue(bothPeople());
    renderPicker();
    await openPicker();
    expect(await screen.findByText(ADDR_A)).toBeTruthy();
    expect(screen.getByText(ADDR_B)).toBeTruthy();
    expect(platform.get).toHaveBeenCalledWith("/admin/spaces/space-1/people", {
      params: { ids: [A, B].join(",") },
    });
  });

  it("(a) tells two same-name people apart in the grant list", async () => {
    platform.get.mockResolvedValue(bothPeople());
    renderList();
    expect(await screen.findByText(ADDR_A)).toBeTruthy();
    expect(screen.getByText(ADDR_B)).toBeTruthy();
    expect(screen.getAllByText("Sam Lee")).toHaveLength(2);
    // The native field of the grant rows is never what shows.
    expect(screen.queryByText("a@native.example")).toBeNull();
  });

  it("(b) never renders a synthetic address, in the picker or the grant list", async () => {
    const shadow = `${A}@shadow.workspace.internal`;
    platform.get.mockResolvedValue(
      answer([
        { id: A, email: shadow },
        { id: B, email: "Someone@Example.INTERNAL." },
      ]),
    );
    renderList();
    await waitFor(() => expect(platform.get).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getAllByText("Sam Lee")).toHaveLength(2);
    expect(screen.queryByText(/@/)).toBeNull();
    cleanup();

    renderPicker();
    await openPicker();
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it.each([
    ["a@example.edu", true],
    ["a@sub.example.org", true],
    [`x@shadow.workspace.internal`, false],
    ["x@SHADOW.WORKSPACE.INTERNAL", false],
    ["x@shadow.workspace.internal.", false],
    ["x@evil.example@shadow.workspace.internal", false],
    ["x@internal", false],
    ["no-at-sign", false],
    ["@example.edu", false],
    ["x@", false],
    [undefined, false],
  ])("(b) isDisplayableEmail(%s) is %s", (email, ok) => {
    expect(isDisplayableEmail(email)).toBe(ok);
  });

  it.each([
    ["403", 403],
    ["401", 401],
    ["503", 503],
  ])("(c) a refetch answering %s removes the addresses", async (_label, status) => {
    platform.get.mockResolvedValue(bothPeople());
    renderList();
    expect(await screen.findByText(ADDR_A)).toBeTruthy();

    platform.get.mockRejectedValue(httpError(status));
    await act(() => client.refetchQueries({ queryKey: ["space-people-emails"] }));

    await waitFor(() => expect(screen.queryByText(ADDR_A)).toBeNull());
    expect(screen.queryByText(ADDR_B)).toBeNull();
    expect(screen.getAllByText("Sam Lee")).toHaveLength(2);
    // The failed refetch left the earlier answer in the cache: the hook, not an empty cache, hides it.
    const [state] = client.getQueriesData({ queryKey: ["space-people-emails"] });
    expect(state?.[1]).toBeTruthy();
  });

  it("(c) an error on the first read shows nothing", async () => {
    platform.get.mockRejectedValue(httpError(403));
    const { result } = renderEmails();
    await waitFor(() => expect(platform.get).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(result.current.size).toBe(0);
  });

  it("(d) an answer for another viewer shows none", async () => {
    platform.get.mockResolvedValue(answer([{ id: A, email: ADDR_A }, { id: B, email: ADDR_B }], "someone-else"));
    renderList();
    await waitFor(() => expect(platform.get).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getAllByText("Sam Lee")).toHaveLength(2);
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it("(d) batches that disagree on the viewer show none", async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({ id: `id-${String(i).padStart(3, "0")}` }));
    platform.get
      .mockResolvedValueOnce(answer([{ id: "id-000", email: ADDR_A }], "me"))
      .mockResolvedValueOnce(answer([{ id: "id-050", email: ADDR_B }], "someone-else"));
    const { result } = renderEmails(many);
    await waitFor(() => expect(platform.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(result.current.size).toBe(0);
  });

  it("(e) after the current user changes, nothing from the old answer shows", async () => {
    platform.get.mockResolvedValue(bothPeople());
    renderList();
    expect(await screen.findByText(ADDR_A)).toBeTruthy();

    platform.get.mockReturnValue(new Promise(() => {})); // the new user's read is still in flight
    act(() => store.set(userAtom as never, { id: "other" } as never));

    await waitFor(() => expect(screen.queryByText(ADDR_A)).toBeNull());
    expect(screen.queryByText(ADDR_B)).toBeNull();
    expect(client.getQueryCache().find({ queryKey: ["space-people-emails", "other"], exact: false })).toBeTruthy();
  });

  it("(e) the old user's answer does not show for the new user even once it arrives", async () => {
    platform.get.mockResolvedValue(bothPeople()); // the server still answers for "me"
    const { result } = renderEmails();
    await waitFor(() => expect(result.current.size).toBe(2));
    act(() => store.set(userAtom as never, { id: "other" } as never));
    await waitFor(() => expect(platform.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(result.current.size).toBe(0);
  });

  it("(f) native mode is unchanged and sends no request", async () => {
    authMode.native = true;
    renderPicker();
    await openPicker();
    expect(screen.getByText("a@native.example")).toBeTruthy();
    cleanup();

    renderList();
    expect(await screen.findByText("a@native.example")).toBeTruthy();
    expect(screen.getByText("b@native.example")).toBeTruthy();
    expect(platform.get).not.toHaveBeenCalled();
    // The page read is not even enabled for the space lookup.
    expect(pageQuery.calls.every((c) => (c as { pageId?: string }).pageId === undefined)).toBe(true);
  });

  it("asks in batches of 50 and keeps only the people asked about", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: `id-${String(i).padStart(3, "0")}` }));
    platform.get.mockImplementation(async (_url: string, { params }: { params: { ids: string } }) => {
      const ids = params.ids.split(",");
      return answer([...ids.map((id) => ({ id, email: `${id}@example.edu` })), { id: "not-asked", email: ADDR_A }]);
    });
    const { result } = renderEmails([...many].reverse());
    await waitFor(() => expect(result.current.size).toBe(120));
    expect(platform.get.mock.calls.map(([, o]) => o.params.ids.split(",").length)).toEqual([50, 50, 20]);
    expect(platform.get.mock.calls[0][1].params.ids.startsWith("id-000,")).toBe(true);
    expect(result.current.has("not-asked")).toBe(false);
  });

  it("one failed batch shows nothing, never a partial answer", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `id-${String(i).padStart(3, "0")}` }));
    platform.get
      .mockResolvedValueOnce(answer([{ id: "id-000", email: ADDR_A }]))
      .mockRejectedValueOnce(httpError(503));
    const { result } = renderEmails(many);
    await waitFor(() => expect(platform.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(result.current.size).toBe(0);
  });

  it("a second mount re-reads despite the app's refetchOnMount=false; nothing is retried or kept", async () => {
    platform.get.mockResolvedValue(bothPeople());
    const first = renderEmails();
    await waitFor(() => expect(first.result.current.size).toBe(2));
    renderEmails();
    await waitFor(() => expect(peopleCalls()).toHaveLength(2));

    const options = client.getQueryCache().find({ queryKey: ["space-people-emails"], exact: false })?.options;
    expect(options).toMatchObject({ retry: false, gcTime: 0, staleTime: 0, refetchOnMount: "always" });
  });

  it("a viewer who cannot manage the list never asks; one who can does", async () => {
    platform.get.mockResolvedValue(bothPeople());
    renderList(false);
    expect(await screen.findAllByText("Sam Lee")).toHaveLength(2);
    await act(async () => {});
    expect(peopleCalls()).toHaveLength(0);
    expect(screen.queryByText(ADDR_A)).toBeNull();
    cleanup();

    renderList(true);
    expect(await screen.findByText(ADDR_A)).toBeTruthy();
    expect(peopleCalls()).toHaveLength(1);
  });

  describe("while a changed set of people loads", () => {
    const C = "0190a000-0000-7000-8000-00000000000c";
    const renderMoving = () =>
      renderHook(({ space, people }) => useSpacePeopleEmails(space, people), {
        wrapper: Providers,
        initialProps: { space: "space-1", people: SAME_NAME as Array<{ id: string }> },
      });

    it("keeps the earlier addresses of the people still asked about, then shows the new answer", async () => {
      platform.get.mockResolvedValue(bothPeople());
      const { result, rerender } = renderMoving();
      await waitFor(() => expect(result.current.size).toBe(2));

      let land!: (v: unknown) => void;
      platform.get.mockReturnValue(new Promise((r) => (land = r)));
      rerender({ space: "space-1", people: [{ id: A }, { id: C }] });
      await waitFor(() => expect(peopleCalls()).toHaveLength(2));
      expect([...result.current]).toEqual([[A, ADDR_A]]);

      await act(async () => land(answer([{ id: A, email: ADDR_A }, { id: C, email: "c@example.edu" }])));
      await waitFor(() => expect(result.current.get(C)).toBe("c@example.edu"));
    });

    it("shows nothing once the new read fails", async () => {
      platform.get.mockResolvedValue(bothPeople());
      const { result, rerender } = renderMoving();
      await waitFor(() => expect(result.current.size).toBe(2));

      platform.get.mockRejectedValue(httpError(403));
      rerender({ space: "space-1", people: [{ id: A }, { id: C }] });
      await waitFor(() => expect(peopleCalls()).toHaveLength(2));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(result.current.size).toBe(0);
    });

    it("carries nothing across a space change", async () => {
      platform.get.mockResolvedValue(bothPeople());
      const { result, rerender } = renderMoving();
      await waitFor(() => expect(result.current.size).toBe(2));

      platform.get.mockReturnValue(new Promise(() => {}));
      rerender({ space: "space-2", people: SAME_NAME });
      await waitFor(() => expect(peopleCalls()).toHaveLength(2));
      expect(result.current.size).toBe(0);
    });

    it("carries nothing over from an answer whose refetch failed", async () => {
      platform.get.mockResolvedValue(bothPeople());
      const { result, rerender } = renderMoving();
      await waitFor(() => expect(result.current.size).toBe(2));
      platform.get.mockRejectedValue(httpError(503));
      await act(() => client.refetchQueries({ queryKey: ["space-people-emails"] }));
      await waitFor(() => expect(result.current.size).toBe(0));

      platform.get.mockReturnValue(new Promise(() => {}));
      rerender({ space: "space-1", people: [{ id: A }, { id: C }] });
      await waitFor(() => expect(peopleCalls()).toHaveLength(3));
      expect(result.current.size).toBe(0);
    });
  });

  it("sends nothing without a space, people or a signed-in user", async () => {
    renderHook(() => useSpacePeopleEmails(undefined, SAME_NAME), { wrapper: Providers });
    renderHook(() => useSpacePeopleEmails("space-1", []), { wrapper: Providers });
    store.set(userAtom as never, null as never);
    renderEmails();
    await act(async () => {});
    expect(platform.get).not.toHaveBeenCalled();
  });
});
