import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

// CCC (wiki-v2 #797, INV-6): a restricted page takes per-person grants only. The picker on the
// page-permission tab never offers groups, and a grandfathered group grant row offers only its
// current role or lower (the server refuses raising it, and refuses every new group grant).

const searchArgs = vi.hoisted(() => ({
  last: undefined as unknown,
  // ONE stable answer: the component re-derives its options in an effect keyed on it.
  answer: {
    data: {
      users: [{ id: "u1", name: "Alice", email: "alice@example.edu", avatarUrl: null }],
      groups: [{ id: "g1", name: "Team" }],
    },
    isLoading: false,
  },
}));
vi.mock("@/features/search/queries/search-query.ts", () => ({
  useSearchSuggestionsQuery: (args: unknown) => {
    searchArgs.last = args;
    return searchArgs.answer;
  },
}));
vi.mock("@/features/user/atoms/current-user-atom", async () => {
  const { atom } = await import("jotai");
  return { userAtom: atom({ id: "me" }) };
});
vi.mock("@/lib/platform-client", () => ({ default: { get: vi.fn(() => new Promise(() => {})) } }));
const i18n = vi.hoisted(() => ({ t: (k: string) => k })); // stable, like the real hook's `t`
vi.mock("react-i18next", () => ({ useTranslation: () => i18n }));

import { MultiMemberSelect } from "@/features/space/components/multi-member-select";
import { PagePermissionItem } from "./page-permission-item";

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
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
  }
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(cleanup);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const wrap = (ui: React.ReactNode) => render(<MantineProvider>{ui}</MantineProvider>, { wrapper });

describe("MultiMemberSelect includeGroups (#797)", () => {
  it("includeGroups={false}: asks for no groups and lists none, only people", () => {
    wrap(<MultiMemberSelect onChange={() => {}} includeGroups={false} />);
    expect(searchArgs.last).toMatchObject({ includeUsers: true, includeGroups: false });
    const input = screen.getByPlaceholderText("Search for users");
    fireEvent.click(input);
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.queryByText("Team")).toBeNull();
  });

  it("spaceId is requested only when set (wiki-v2 #1175)", () => {
    wrap(<MultiMemberSelect onChange={() => {}} spaceId="sp1" />);
    expect(searchArgs.last).toMatchObject({ spaceId: "sp1" });
    cleanup();
    wrap(<MultiMemberSelect onChange={() => {}} />);
    expect((searchArgs.last as { spaceId?: string }).spaceId).toBeUndefined();
  });

  it("default: groups are offered (space member adds are unchanged)", () => {
    wrap(<MultiMemberSelect onChange={() => {}} />);
    expect(searchArgs.last).toMatchObject({ includeGroups: true });
    fireEvent.click(screen.getByPlaceholderText("Search for users and groups"));
    expect(screen.getByText("Team")).toBeTruthy();
  });
});

describe("MultiMemberSelect empty and failed searches", () => {
  const good = searchArgs.answer;
  const refetch = vi.fn();
  const NONE = "No matching people to add";
  const set = (over: Record<string, unknown>) => {
    searchArgs.answer = { data: good.data, isLoading: false, refetch, ...over } as typeof good;
  };
  const pick = (ui = <MultiMemberSelect onChange={() => {}} />) =>
    render(<MantineProvider env="test">{ui}</MantineProvider>, { wrapper });
  const type = (value: string) => {
    const input = screen.getByPlaceholderText("Search for users and groups");
    fireEvent.click(input);
    fireEvent.change(input, { target: { value } });
    act(() => void vi.advanceTimersByTime(600)); // past the search debounce
  };

  beforeEach(() => {
    vi.useFakeTimers();
    refetch.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    searchArgs.answer = good;
  });

  it("a settled search with no match says so", () => {
    set({ data: { users: [], groups: [] } });
    pick();
    type("zed");
    expect(screen.getByText(NONE)).toBeTruthy();
  });

  it("nothing typed, or a search still running, shows no message", () => {
    set({ data: { users: [], groups: [] } });
    pick();
    fireEvent.click(screen.getByPlaceholderText("Search for users and groups"));
    expect(screen.queryByText(NONE)).toBeNull();
    cleanup();
    set({ data: { users: [], groups: [] }, isFetching: true });
    pick();
    type("zed");
    expect(screen.queryByText(NONE)).toBeNull();
  });

  it("a failed search drops the last answer's options, says so and offers Retry until it succeeds", () => {
    set({});
    const view = pick();
    type("al");
    expect(screen.getByText("Alice")).toBeTruthy();

    set({ isError: true });
    view.rerender(<MantineProvider env="test"><MultiMemberSelect onChange={() => {}} /></MantineProvider>);
    expect(screen.queryByText("Alice")).toBeNull();
    expect(screen.queryByText(NONE)).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Couldn't load suggestions.");
    const retry = screen.getByRole("button", { name: "Retry" });
    retry.focus();
    expect(document.activeElement).toBe(retry);
    fireEvent.click(retry);
    expect(refetch).toHaveBeenCalledTimes(1);
    // Focus moves to the search, so it survives Retry disappearing on success.
    expect(document.activeElement).toBe(screen.getByPlaceholderText("Search for users and groups"));

    set({});
    view.rerender(<MantineProvider env="test"><MultiMemberSelect onChange={() => {}} /></MantineProvider>);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Alice")).toBeTruthy();
  });

  it("the failure sits above the input, described with it, and Retry shows its run", () => {
    set({ isError: true, isFetching: true });
    pick(<MultiMemberSelect onChange={() => {}} description="Help" />);
    const input = screen.getByPlaceholderText("Search for users and groups");
    const alert = screen.getByRole("alert");
    // Above the input: a row aligned on the input's bottom edge keeps its controls level.
    expect(alert.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const describedBy = (input.getAttribute("aria-describedby") ?? "").split(" ");
    expect(describedBy.some((id) => id && document.getElementById(id)?.contains(alert))).toBe(true);
    expect(screen.getByText("Help")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" }).hasAttribute("data-loading")).toBe(true);
  });

  it("no message while the typed text is still inside the debounce", () => {
    set({ data: { users: [], groups: [] } });
    pick();
    const input = screen.getByPlaceholderText("Search for users and groups");
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "zed" } });
    act(() => void vi.advanceTimersByTime(100));
    expect(screen.queryByText(NONE)).toBeNull();
    act(() => void vi.advanceTimersByTime(500));
    expect(screen.getByText(NONE)).toBeTruthy();
  });
});

describe("PagePermissionItem role menu (#797, INV-6)", () => {
  const open = (member: Record<string, unknown>) => {
    wrap(
      <PagePermissionItem
        member={{ name: "X", memberCount: 3, ...member } as never}
        onRoleChange={() => {}}
        onRemove={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Can (view|edit)/ }));
  };
  const options = async () =>
    (await screen.findAllByRole("menuitem")).map((el) => el.textContent ?? "");

  it("a group reader grant offers only Can view (never a raise)", async () => {
    open({ id: "g1", type: "group", role: "reader" });
    const labels = await options();
    expect(labels.some((l) => l.includes("Can view"))).toBe(true);
    expect(labels.some((l) => l.includes("Can edit"))).toBe(false);
  });

  it("a group writer grant may be kept or lowered", async () => {
    open({ id: "g1", type: "group", role: "writer" });
    const labels = await options();
    expect(labels.some((l) => l.includes("Can edit"))).toBe(true);
    expect(labels.some((l) => l.includes("Can view"))).toBe(true);
  });

  it("a person's grant keeps both roles", async () => {
    open({ id: "u2", type: "user", role: "reader", email: "b@example.edu" });
    expect((await options()).some((l) => l.includes("Can edit"))).toBe(true);
  });
});
