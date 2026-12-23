// #764: "Send feedback" in the avatar menu, rendered through the REAL TopMenu seam (upstream-owned
// top-menu.tsx) with its unrelated dependencies stubbed. Covers visibility, the payload, the per-draft
// idempotency key, focus on success, and every inline failure state.
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect } from "react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, useNavigate, type NavigateFunction } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getDefaultStore } from "jotai";
import TopMenu from "@/components/layouts/global/top-menu";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom.ts";
import { SOURCE_CODE_URL } from "@/features/public/source-offer";
import { FEEDBACK_STATUS_QUERY_KEY } from "./use-feedback-entry";

const getMock = vi.fn();
const postMock = vi.fn();
vi.mock("@/lib/platform-client", () => ({
  default: {
    get: (...a: unknown[]) => getMock(...a),
    post: (...a: unknown[]) => postMock(...a),
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, o?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, n) => String(o?.[n])),
  }),
}));

let native = false;
vi.mock("@/features/auth-native/lib/auth-mode", () => ({
  isNativeAuthEnabled: () => native,
}));

const PAGE_UUID = "0b6a6f8e-8d1c-4b8a-9c41-1f0c1a2b3c4d";
const OTHER_PAGE_UUID = "5d2c1b0a-9e8f-4a7b-8c6d-5e4f3a2b1c0d";
vi.mock("@/features/page/queries/page-query", () => ({
  usePageQuery: ({ pageId }: { pageId?: string }) => ({
    data:
      pageId === "AbC123xyz"
        ? { id: PAGE_UUID, title: "Secret plans", slugId: "AbC123xyz" }
        : pageId === "XyZ987abc"
          ? { id: OTHER_PAGE_UUID, title: "Other page", slugId: "XyZ987abc" }
          : undefined,
  }),
}));

// Unrelated TopMenu dependencies.
vi.mock("@/ee/hooks/use-feature", () => ({ useHasFeature: () => false }));
vi.mock("@/ee/features", () => ({ Feature: { PERSONAL_SPACES: "p" } }));
vi.mock("@/ee/personal-space/queries/personal-space-query", () => ({
  usePersonalSpaceQuery: () => ({ data: undefined }),
}));
vi.mock("@/ee/personal-space/components/create-personal-space-modal", () => ({
  default: () => null,
}));
vi.mock("@/features/auth/hooks/use-auth.ts", () => ({
  default: () => ({ logout: vi.fn() }),
}));
vi.mock("@/components/ui/custom-avatar.tsx", () => ({
  CustomAvatar: () => null,
}));
vi.mock("@/features/public/components/public-auth-buttons.tsx", () => ({
  PublicAuthButtons: () => null,
}));
vi.mock("@/lib/config.ts", () => ({ getSpaceUrl: (s: string) => `/s/${s}` }));
vi.mock("@/features/user/atoms/current-user-atom.ts", async () => {
  const { atom } = await import("jotai");
  return { currentUserAtom: atom<unknown>(null) };
});

// The stored users.role. useUserRole() (real) reads it only in native mode (#636).
function signInAs(role: "owner" | "admin" | "member") {
  getDefaultStore().set(currentUserAtom as never, {
    user: { name: "Ada", email: "ada@example.edu", avatarUrl: null, role },
    workspace: { name: "Wiki", logo: null, settings: {} },
  } as never);
}

const writeText = vi.fn();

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
  // Mantine's autosize Textarea listens on document.fonts, which jsdom lacks.
  if (!(document as { fonts?: unknown }).fonts) {
    Object.defineProperty(document, "fonts", {
      value: { addEventListener: () => {}, removeEventListener: () => {} },
      configurable: true,
    });
  }
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});

beforeEach(() => {
  native = false;
  signInAs("member");
  getMock.mockReset();
  postMock.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  getMock.mockResolvedValue({ data: { enabled: true } });
});

afterEach(cleanup);

// The router's navigate, so a test can move to another page while the dialog keeps its draft.
let navigate: NavigateFunction;
function NavigateHandle() {
  const nav = useNavigate();
  useEffect(() => {
    navigate = nav;
  }, [nav]);
  return null;
}

let queryClient: QueryClient;
function renderMenu(path = "/home") {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MantineProvider env="test">
        <MemoryRouter initialEntries={[path]}>
          <NavigateHandle />
          <TopMenu />
        </MemoryRouter>
      </MantineProvider>
    </QueryClientProvider>,
  );
}

/**
 * Wait until the status query holds `enabled`, then let it reach the menu (the query library notifies its
 * observers on a later timer tick), so a visibility assertion sees the answer applied.
 */
async function statusSettled(enabled: boolean) {
  await waitFor(() =>
    expect(queryClient.getQueryState(FEEDBACK_STATUS_QUERY_KEY)?.data).toEqual({ enabled }),
  );
  await act(() => new Promise((r) => setTimeout(r, 20)));
}

function openAccountMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
}

/** Toggle the account menu closed and open again (the trigger toggles it). */
async function reopenAccountMenu() {
  openAccountMenu();
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  openAccountMenu();
  await screen.findByRole("menuitem", { name: "Logout" });
}

/** Open the menu, let the status probe answer, then reopen it so that answer applies (visibility is latched). */
async function openMenuAfterProbe() {
  openAccountMenu();
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await screen.findByRole("menuitem", { name: "Logout" });
  await act(async () => {});
  await reopenAccountMenu();
}

/**
 * The open dropdown in order: each divider as "divider" and each item by its visible label (the new-tab hint is
 * visually hidden). Pins the grouping, so an empty or doubled divider shows.
 */
function menuShape(): string[] {
  const nodes = screen
    .getByRole("menu")
    .querySelectorAll<HTMLElement>('[role="menuitem"], .mantine-Menu-divider');
  return Array.from(nodes).map((n) =>
    n.getAttribute("role") === "menuitem"
      ? (n.textContent ?? "").replace(" (opens in a new tab)", "")
      : "divider",
  );
}

/** The last `n` entries of the dropdown, after checking that no two dividers touch anywhere in it. */
function menuTail(n: number): string[] {
  const shape = menuShape();
  shape.forEach((entry, i) => {
    if (entry === "divider") expect(shape[i + 1], `divider at ${i} is empty`).not.toBe("divider");
  });
  expect(shape[0]).not.toBe("divider");
  return shape.slice(-n);
}

const feedbackItem = () =>
  screen.queryByRole("menuitem", { name: "Send feedback" });

async function openFeedback(path?: string) {
  renderMenu(path);
  openAccountMenu();
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  fireEvent.click(await screen.findByRole("menuitem", { name: "Send feedback" }));
  return screen.findByRole("dialog");
}

function fill(
  dialog: HTMLElement,
  v: { type?: string; title?: string; description?: string } = {},
) {
  fireEvent.click(within(dialog).getByLabelText(v.type ?? "Bug"));
  fireEvent.change(within(dialog).getByLabelText(/^Summary/), {
    target: { value: v.title ?? "Search is slow" },
  });
  fireEvent.change(within(dialog).getByLabelText(/^Details/), {
    target: { value: v.description ?? "Every search takes ten seconds." },
  });
}

const send = (dialog: HTMLElement, name = "Send feedback") =>
  fireEvent.click(within(dialog).getByRole("button", { name }));

function httpError(
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
) {
  return { isAxiosError: true, response: { status, data, headers } };
}
const problem = (
  status: number,
  code: string,
  detail = "d",
  headers: Record<string, string> = {},
  members: Record<string, unknown> = {},
) =>
  httpError(
    status,
    { type: "about:blank", title: "T", status, code, detail, ...members },
    { "content-type": "application/problem+json", ...headers },
  );

const keyOf = (call: unknown[]) =>
  (call[2] as { headers: Record<string, string> }).headers["Idempotency-Key"];

describe("avatar menu entry", () => {
  // wiki-v2 #973: Send feedback and Source code share one group above Logout (a deliberate order).
  it("labels the trigger and puts Send feedback, then Source code, in one group above Logout", async () => {
    renderMenu();
    openAccountMenu();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/v1/feedback/status"));
    await screen.findByRole("menuitem", { name: "Send feedback" });
    const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
    const at = items.indexOf("Send feedback");
    expect(at).toBeGreaterThan(-1);
    expect(items[at + 1]).toBe("Source code (opens in a new tab)");
    expect(items[at + 2]).toBe("Logout");
    expect(menuTail(5)).toEqual(["divider", "Send feedback", "Source code", "divider", "Logout"]);
  });

  it("does not probe the status before the menu is opened", () => {
    renderMenu();
    expect(getMock).not.toHaveBeenCalled();
  });

  it("is hidden when the platform says feedback is off, from the next open (never under the pointer)", async () => {
    getMock.mockResolvedValue({ data: { enabled: false } });
    renderMenu();
    openAccountMenu();
    await statusSettled(false);
    // The answer landed while the menu was open: the item stays put until the menu closes.
    expect(feedbackItem()).toBeTruthy();
    await reopenAccountMenu();
    expect(feedbackItem()).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Logout" })).toBeTruthy();
  });

  it("re-probes a status answer older than five minutes on the next open, not before", async () => {
    renderMenu();
    openAccountMenu();
    await screen.findByRole("menuitem", { name: "Send feedback" });
    await reopenAccountMenu();
    expect(getMock).toHaveBeenCalledTimes(1);

    getMock.mockResolvedValue({ data: { enabled: false } });
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 6 * 60 * 1000);
    try {
      await reopenAccountMenu();
      await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
      await statusSettled(false);
      expect(feedbackItem()).toBeTruthy();
      await reopenAccountMenu();
      expect(feedbackItem()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("#797: no Manage members link in remote mode (the native screen is not served); native keeps it", async () => {
    renderMenu();
    openAccountMenu();
    await screen.findByRole("menuitem", { name: "Logout" });
    expect(screen.queryByRole("menuitem", { name: "Manage members" })).toBeNull();
    cleanup();
    native = true;
    signInAs("owner");
    renderMenu();
    openAccountMenu();
    expect(await screen.findByRole("menuitem", { name: "Manage members" })).toBeTruthy();
  });

  // wiki-v2 UI cleanup: the Workspace group (label, both items, divider) is admin-only, through
  // useUserRole() — which answers member for everyone in remote mode, whatever users.role says.
  const workspaceGroup = () => ({
    label: screen.queryByText("Workspace"),
    settings: screen.queryByRole("menuitem", { name: "Workspace settings" }),
    members: screen.queryByRole("menuitem", { name: "Manage members" }),
  });

  it.each(["owner", "admin", "member"] as const)(
    "remote %s: no Workspace group and no (synthetic) email line",
    async (role) => {
      signInAs(role);
      renderMenu();
      openAccountMenu();
      await screen.findByRole("menuitem", { name: "Logout" });
      expect(workspaceGroup()).toEqual({ label: null, settings: null, members: null });
      expect(screen.queryByText("ada@example.edu")).toBeNull();
      // The Account group is unchanged.
      expect(screen.getByText("Account")).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "My profile" })).toBeTruthy();
    },
  );

  it.each(["owner", "admin"] as const)(
    "native %s: the Workspace group and the email line are shown",
    async (role) => {
      native = true;
      signInAs(role);
      renderMenu();
      openAccountMenu();
      await screen.findByRole("menuitem", { name: "Logout" });
      const group = workspaceGroup();
      expect(group.label).toBeTruthy();
      expect(group.settings?.getAttribute("href")).toBe("/settings/workspace");
      expect(group.members?.getAttribute("href")).toBe("/settings/members");
      expect(screen.getByText("ada@example.edu")).toBeTruthy();
    },
  );

  it("native member: no Workspace group (no empty header); the email line is shown", async () => {
    native = true;
    signInAs("member");
    renderMenu();
    openAccountMenu();
    await screen.findByRole("menuitem", { name: "Logout" });
    expect(workspaceGroup()).toEqual({ label: null, settings: null, members: null });
    expect(screen.getByText("ada@example.edu")).toBeTruthy();
  });

  // wiki-v2 #973: the AGPL §13 source offer is in the menu whatever feedback's state, in both modes.
  it.each([
    ["remote, feedback on", false, true],
    ["remote, feedback off", false, false],
    ["native", true, true],
  ] as const)("%s: offers Source code at the public fork, in a new tab", async (_, isNative, enabled) => {
    native = isNative;
    getMock.mockResolvedValue({ data: { enabled } });
    renderMenu();
    if (isNative) {
      openAccountMenu();
      await screen.findByRole("menuitem", { name: "Logout" });
    } else {
      await openMenuAfterProbe();
    }
    if (!enabled) expect(feedbackItem()).toBeNull();
    const item = screen.getByRole("menuitem", { name: "Source code (opens in a new tab)" });
    expect(item.tagName).toBe("A");
    expect(item.getAttribute("href")).toBe(SOURCE_CODE_URL);
    expect(item.getAttribute("target")).toBe("_blank");
    expect(item.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it.each([
    ["native", true, true],
    ["remote, feedback off", false, false],
  ] as const)(
    "%s: Source code stands alone in its group, with no empty or doubled divider",
    async (_, isNative, enabled) => {
      native = isNative;
      getMock.mockResolvedValue({ data: { enabled } });
      renderMenu();
      if (isNative) {
        openAccountMenu();
        await screen.findByRole("menuitem", { name: "Logout" });
      } else {
        await openMenuAfterProbe();
        expect(feedbackItem()).toBeNull();
      }
      expect(menuTail(5)).toEqual(["Theme", "divider", "Source code", "divider", "Logout"]);
    },
  );

  it("is hidden in native (standalone) mode and never calls the platform", async () => {
    native = true;
    renderMenu();
    openAccountMenu();
    await screen.findByRole("menuitem", { name: "Logout" });
    expect(feedbackItem()).toBeNull();
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe("feedback dialog", () => {
  it("validates every field inline before sending anything", async () => {
    const dialog = await openFeedback();
    send(dialog);
    await waitFor(() =>
      expect(within(dialog).getAllByRole("alert")).toHaveLength(3),
    );
    expect(dialog.textContent).toContain("Choose what kind of feedback this is");
    expect(dialog.textContent).toContain("Summary must be at least 3 characters");
    expect(dialog.textContent).toContain("Details must be at least 10 characters");
    expect(postMock).not.toHaveBeenCalled();
  });

  it("off a page: no page checkbox, and the body is exactly type/title/description", async () => {
    postMock.mockResolvedValue({ data: { reference: "FB-0123456789", issueNumber: 7 } });
    const dialog = await openFeedback("/home");
    expect(within(dialog).queryByLabelText("Include a link to this page")).toBeNull();
    fill(dialog, { type: "Feature idea" });
    send(dialog);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const [url, body, config] = postMock.mock.calls[0];
    expect(url).toBe("/v1/feedback");
    expect(body).toEqual({
      type: "feature",
      title: "Search is slow",
      description: "Every search takes ten seconds.",
    });
    expect(Object.keys(body).sort()).toEqual(["description", "title", "type"]);
    expect(keyOf(postMock.mock.calls[0])).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(Object.keys((config as { headers: object }).headers)).toEqual([
      "Idempotency-Key",
    ]);
  });

  it("on a page: sends only the page id when opted in — never the path, slug or title", async () => {
    postMock.mockResolvedValue({ data: { reference: "FB-0123456789", issueNumber: 7 } });
    const dialog = await openFeedback("/s/team-space/p/secret-plans-AbC123xyz");
    fill(dialog);
    fireEvent.click(within(dialog).getByLabelText("Include a link to this page"));
    send(dialog);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const body = postMock.mock.calls[0][1];
    expect(body).toEqual({
      type: "bug",
      title: "Search is slow",
      description: "Every search takes ten seconds.",
      pageId: PAGE_UUID,
    });
    const wire = JSON.stringify(postMock.mock.calls[0]);
    for (const leak of ["secret-plans", "Secret plans", "team-space", "AbC123xyz", "/s/"]) {
      expect(wire).not.toContain(leak);
    }
  });

  it("reuses the key on retry, moves focus to the success status, and uses a new key for the next draft", async () => {
    postMock
      // A gateway 504 that never came from the platform: a same-key retry may replay the send.
      .mockRejectedValueOnce(httpError(504, "<html>Gateway Timeout</html>", { "content-type": "text/html" }))
      .mockResolvedValueOnce({ data: { reference: "FB-ABCDEFGHJK", issueNumber: 9 } })
      .mockResolvedValueOnce({ data: { reference: "FB-ZZZZZZZZZZ", issueNumber: 10 } });
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);

    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain(
      "We couldn't confirm it arrived. Trying again won't send it twice.",
    );
    await waitFor(() => expect(document.activeElement).toBe(alert));

    send(dialog, "Try again");
    const status = await within(dialog).findByRole("status");
    expect(status.textContent).toContain("Thanks — sent. Reference FB-ABCDEFGHJK");
    await waitFor(() => expect(document.activeElement).toBe(status));
    expect(keyOf(postMock.mock.calls[1])).toBe(keyOf(postMock.mock.calls[0]));
    expect(postMock.mock.calls[1][1]).toEqual(postMock.mock.calls[0][1]);

    // The draft is cleared only now, after the success; focus lands in the fresh form, not on <body>.
    fireEvent.click(within(dialog).getByRole("button", { name: "Send more feedback" }));
    expect((within(dialog).getByLabelText(/^Summary/) as HTMLInputElement).value).toBe("");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByLabelText("Bug")),
    );
    fill(dialog);
    send(dialog);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(3));
    expect(keyOf(postMock.mock.calls[2])).not.toBe(keyOf(postMock.mock.calls[0]));
  });

  it("the platform's 504: says it may have arrived, shows the reference, and offers no retry", async () => {
    postMock.mockRejectedValueOnce(
      problem(
        504,
        "upstream_timeout",
        "GitHub did not confirm the feedback (reference FB-ABCDEFGHJK), and it may have been sent.",
        {},
        { reference: "FB-ABCDEFGHJK" },
      ),
    );
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Please don't send it again. Reference FB-ABCDEFGHJK");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Send feedback" })).toBeNull();
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("409 idempotency_key_in_use: asks to wait, then a same-key retry gets the result", async () => {
    postMock
      .mockRejectedValueOnce(problem(409, "idempotency_key_in_use"))
      .mockResolvedValueOnce({ data: { reference: "FB-0123456789", issueNumber: 3 } });
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe(
      "It's still being sent. Wait a few seconds, then select Try again.",
    );
    send(dialog, "Try again");
    await within(dialog).findByRole("status");
    expect(keyOf(postMock.mock.calls[1])).toBe(keyOf(postMock.mock.calls[0]));
  });

  it("keeps the draft and the key when the dialog is closed and reopened", async () => {
    postMock.mockRejectedValueOnce(problem(503, "service_unavailable"));
    const dialog = await openFeedback();
    fill(dialog, { title: "Draft survives" });
    send(dialog);
    await within(dialog).findByRole("alert");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    openAccountMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Send feedback" }));
    const again = await screen.findByRole("dialog");
    expect((within(again).getByLabelText(/^Summary/) as HTMLInputElement).value).toBe(
      "Draft survives",
    );
    postMock.mockResolvedValueOnce({ data: { reference: "FB-0123456789", issueNumber: 1 } });
    send(again);
    await within(again).findByRole("status");
    expect(keyOf(postMock.mock.calls[1])).toBe(keyOf(postMock.mock.calls[0]));
  });

  it.each([
    ["Escape", (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: "Escape" })],
    [
      "the Close button",
      (dialog: HTMLElement) =>
        fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]),
    ],
  ])("closing with %s returns focus to the account menu trigger", async (_, close) => {
    const dialog = await openFeedback();
    const trigger = screen.getByRole("button", { name: "Account menu" });
    close(dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("401: offers sign-in in a NEW tab and keeps the draft", async () => {
    postMock.mockRejectedValueOnce(problem(401, "unauthenticated"));
    const dialog = await openFeedback();
    fill(dialog, { title: "Keep me" });
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    const link = within(alert).getByRole("link", { name: "Sign in again" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener");
    expect(link.getAttribute("href")).toMatch(/^\/login/);
    expect((within(dialog).getByLabelText(/^Summary/) as HTMLInputElement).value).toBe(
      "Keep me",
    );
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("401 from the status probe: leads with Sign in again before any send", async () => {
    getMock.mockRejectedValue(httpError(401, { status: 401, code: "unauthenticated" }));
    const dialog = await openFeedback();
    const alert = within(dialog).getByRole("alert");
    expect(within(alert).getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("429: says how long to wait (from Retry-After) and shows the server's detail", async () => {
    postMock.mockRejectedValueOnce(
      problem(429, "rate_limited", "You reached the wiki-wide feedback limit.", {
        "retry-after": "1800",
      }),
    );
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Please try again in about 30 minutes.");
    expect(alert.textContent).toContain("You reached the wiki-wide feedback limit.");
  });

  it("feedback_unavailable: 'off right now' with a Copy text button", async () => {
    postMock.mockRejectedValueOnce(problem(503, "feedback_unavailable"));
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Feedback is off right now");
    fireEvent.click(within(alert).getByRole("button", { name: "Copy text" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "Search is slow\n\nEvery search takes ten seconds.",
      ),
    );
  });

  it("an HTML 403 from the WAF: tells the reporter to remove code snippets", async () => {
    postMock.mockRejectedValueOnce(
      httpError(403, "<html><body>Forbidden</body></html>", {
        "content-type": "text/html",
      }),
    );
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe(
      "Something in your text was blocked; remove code snippets and try again.",
    );
  });

  it("an edited draft after a failure gets a fresh key (no 409 idempotency_key_reused)", async () => {
    postMock.mockRejectedValueOnce(problem(503, "service_unavailable"));
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe("Your feedback wasn't sent. (HTTP 503)");
    fireEvent.change(within(dialog).getByLabelText(/^Summary/), {
      target: { value: "Search is very slow" },
    });
    postMock.mockResolvedValueOnce({ data: { reference: "FB-0123456789", issueNumber: 1 } });
    send(dialog, "Try again");
    await within(dialog).findByRole("status");
    expect(keyOf(postMock.mock.calls[1])).not.toBe(keyOf(postMock.mock.calls[0]));
  });

  it("marks the three required fields, and only those", async () => {
    const dialog = await openFeedback("/s/team-space/p/secret-plans-AbC123xyz");
    const marked = Array.from(
      dialog.querySelectorAll<HTMLElement>(".mantine-InputWrapper-required"),
    ).map((mark) =>
      (mark.parentElement?.textContent ?? "").replace(mark.textContent ?? "", "").trim(),
    );
    expect(marked.sort()).toEqual(["Details", "Summary", "What kind of feedback?"]);
    // Announced as required too (the asterisk is aria-hidden); noValidate keeps validation inline.
    expect((within(dialog).getByLabelText(/^Summary/) as HTMLInputElement).required).toBe(true);
    expect((within(dialog).getByLabelText(/^Details/) as HTMLTextAreaElement).required).toBe(true);
    expect(
      within(dialog).getByRole("radiogroup", { name: /What kind of feedback/ }).getAttribute("aria-required"),
    ).toBe("true");
    expect(within(dialog).getByLabelText("Include a link to this page").hasAttribute("required")).toBe(false);
    expect(dialog.querySelector("form")!.noValidate).toBe(true);
  });

  it("a second submit while the first is in flight sends nothing", async () => {
    let settle!: (v: unknown) => void;
    postMock.mockReturnValueOnce(new Promise((r) => (settle = r)));
    const dialog = await openFeedback();
    fill(dialog);
    const form = dialog.querySelector("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await act(async () => {});
    expect(postMock).toHaveBeenCalledTimes(1);
    await act(async () => settle({ data: { reference: "FB-0123456789", issueNumber: 1 } }));
    await within(dialog).findByRole("status");
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("a retry after moving to another page resends the held body and key", async () => {
    postMock.mockRejectedValueOnce(problem(503, "service_unavailable"));
    const dialog = await openFeedback("/s/team-space/p/secret-plans-AbC123xyz");
    fill(dialog);
    fireEvent.click(within(dialog).getByLabelText("Include a link to this page"));
    send(dialog);
    await within(dialog).findByRole("alert");
    act(() => navigate("/s/team-space/p/other-page-XyZ987abc"));
    postMock.mockResolvedValueOnce({ data: { reference: "FB-0123456789", issueNumber: 1 } });
    send(dialog, "Try again");
    await within(dialog).findByRole("status");
    expect(postMock.mock.calls[1][1]).toEqual(postMock.mock.calls[0][1]);
    expect(postMock.mock.calls[1][1].pageId).toBe(PAGE_UUID);
    expect(keyOf(postMock.mock.calls[1])).toBe(keyOf(postMock.mock.calls[0]));
  });

  it("unticking the page link after a failure is a new body and key, without the page", async () => {
    postMock.mockRejectedValueOnce(problem(503, "service_unavailable"));
    const dialog = await openFeedback("/s/team-space/p/secret-plans-AbC123xyz");
    fill(dialog);
    const include = within(dialog).getByLabelText("Include a link to this page");
    fireEvent.click(include);
    send(dialog);
    await within(dialog).findByRole("alert");
    fireEvent.click(include);
    postMock.mockResolvedValueOnce({ data: { reference: "FB-0123456789", issueNumber: 1 } });
    send(dialog, "Try again");
    await within(dialog).findByRole("status");
    expect("pageId" in postMock.mock.calls[1][1]).toBe(false);
    expect(keyOf(postMock.mock.calls[1])).not.toBe(keyOf(postMock.mock.calls[0]));
  });

  it("the platform's 504 freezes the dialog until the reporter starts a new report", async () => {
    postMock.mockRejectedValueOnce(
      problem(504, "upstream_timeout", "It may have been sent.", {}, {
        reference: "FB-ABCDEFGHJK",
      }),
    );
    const dialog = await openFeedback("/s/team-space/p/secret-plans-AbC123xyz");
    fill(dialog);
    send(dialog);
    await within(dialog).findByRole("alert");
    expect(postMock).toHaveBeenCalledTimes(1);

    // Implicit submission (Enter in Summary) and a direct submit send nothing.
    const summary = within(dialog).getByLabelText(/^Summary/);
    fireEvent.keyDown(summary, { key: "Enter" });
    fireEvent.submit(dialog.querySelector("form")!);
    await act(async () => {});
    expect(postMock).toHaveBeenCalledTimes(1);

    // Closing keeps the result: a reopen shows the same 504, with the draft read-only and no way to send.
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    openAccountMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Send feedback" }));
    const again = await screen.findByRole("dialog");
    const alert = within(again).getByRole("alert");
    expect(alert.textContent).toContain("Please don't send it again. Reference FB-ABCDEFGHJK");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    const title = within(again).getByLabelText(/^Summary/) as HTMLInputElement;
    const details = within(again).getByLabelText(/^Details/) as HTMLTextAreaElement;
    expect(title.value).toBe("Search is slow");
    expect(title.readOnly).toBe(true);
    expect(details.readOnly).toBe(true);
    expect(
      (within(again).getByLabelText("Include a link to this page") as HTMLInputElement).disabled,
    ).toBe(true);
    fireEvent.click(within(again).getByLabelText("Feature idea"));
    expect((within(again).getByLabelText("Bug") as HTMLInputElement).checked).toBe(true);
    expect((within(again).getByLabelText("Feature idea") as HTMLInputElement).checked).toBe(false);
    expect(within(again).queryByRole("button", { name: "Send feedback" })).toBeNull();
    expect(within(again).queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.submit(again.querySelector("form")!);
    await act(async () => {});
    expect(postMock).toHaveBeenCalledTimes(1);

    // Only an explicit new report gets a fresh, empty draft and a new key.
    fireEvent.click(within(alert).getByRole("button", { name: "Start a new report" }));
    expect(within(again).queryByRole("alert")).toBeNull();
    expect((within(again).getByLabelText(/^Summary/) as HTMLInputElement).value).toBe("");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(again).getByLabelText("Bug")),
    );
    postMock.mockResolvedValueOnce({ data: { reference: "FB-0123456789", issueNumber: 2 } });
    fill(again);
    send(again);
    await within(again).findByRole("status");
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(keyOf(postMock.mock.calls[1])).not.toBe(keyOf(postMock.mock.calls[0]));
  });

  it("the platform's 504 without a reference member shows none (the detail text is never parsed)", async () => {
    postMock.mockRejectedValueOnce(
      problem(504, "upstream_timeout", "Not confirmed (reference FB-ABCDEFGHJK)."),
    );
    const dialog = await openFeedback();
    fill(dialog);
    send(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Please don't send it again.");
    expect(alert.textContent).not.toContain("Reference");
  });

  it("the session-expired alert takes focus, and clears on a reopen once the session is back", async () => {
    const expired = httpError(401, { status: 401, code: "unauthenticated" });
    // The menu's probe and the re-probe on opening the dialog both still answer 401.
    getMock.mockRejectedValueOnce(expired).mockRejectedValueOnce(expired);
    const dialog = await openFeedback();
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Your session has expired");
    await waitFor(() => expect(document.activeElement).toBe(alert));

    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The session is back, but the re-probe answers only after the reopened dialog has focused the alert.
    let answer!: (v: unknown) => void;
    const answered = new Promise((r) => (answer = r));
    getMock.mockImplementation(() => answered);
    openAccountMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Send feedback" }));
    const again = await screen.findByRole("dialog");
    const stale = within(again).getByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(stale));
    await act(async () => answer({ data: { enabled: true } }));
    await waitFor(() => expect(within(again).queryByRole("alert")).toBeNull());
    // The focused alert went away: focus lands on the first field, not on <body>.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(again).getByLabelText("Bug")),
    );
    expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(within(again).getByRole("button", { name: "Send feedback" })).toBeTruthy();
  });
});
