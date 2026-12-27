// wiki-v2 #1180: Share → Access for a person's own AI agent and the admin veto. A grantee sees only their own switch
// and no admin read runs; vetoed and pending states keep the switch focusable; the veto is confirmed before it is set.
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
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider, modals } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AxiosError } from "axios";

const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  default: {
    defaults: { transformResponse: [] },
    post: (...a: unknown[]) => api.post(...a),
  },
}));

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

const state = vi.hoisted(() => ({
  space: undefined as unknown,
  restricted: true,
}));
vi.mock("@/features/space/queries/space-query", () => ({
  useSpaceQuery: () => ({ data: state.space }),
}));
vi.mock("@/features/page/queries/page-query", () => ({
  usePageQuery: () => ({
    data: {
      id: "page-1",
      spaceId: "space-1",
      permissions: { hasRestriction: state.restricted },
    },
  }),
}));
vi.mock("@/features/share/queries/share-query", () => ({
  useShareForPageQuery: () => ({ data: undefined }),
}));
vi.mock("@/features/user/atoms/current-user-atom", async () => {
  const { atom } = await import("jotai");
  return {
    workspaceAtom: atom({ settings: {} }),
    userAtom: atom({ id: "me" }),
  };
});
vi.mock("@/ee/page-permission/components/publish-tab", () => ({
  PublishTab: () => <div>publish-panel</div>,
}));
vi.mock("@/features/share-lifecycle/share-expiry", () => ({
  ShareExpiry: () => null,
}));
vi.mock("@/ee/page-permission/components/page-permission-tab", () => ({
  PagePermissionTab: () => <div data-testid="admin-body" />,
}));
vi.mock("@/features/page-restriction/use-page-people-emails", () => ({
  usePagePeopleEmails: () => new Map(),
}));

import { PageShareModal } from "@/ee/page-permission/components/page-share-modal";
import { PagePermissionList } from "@/ee/page-permission/components/page-permission-list";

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
  const Observer = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const g = globalThis as {
    ResizeObserver?: unknown;
    IntersectionObserver?: unknown;
  };
  g.ResizeObserver ??= Observer;
  g.IntersectionObserver ??= Observer;
  Element.prototype.scrollIntoView ??= () => {};
});

const ADMIN = {
  membership: { permissions: [{ action: "manage", subject: "settings" }] },
};
const READER = {
  membership: { permissions: [{ action: "read", subject: "page" }] },
};
const SWITCH = "Let my AI agent use this page";
const VETO = "Allow people's own AI agents";
const VETOED_REASON =
  "A space admin has turned off AI agent access for this page.";

let info: Record<string, unknown>;
let replies: Record<string, (body: any) => unknown>;
const ok = (data: unknown) => Promise.resolve({ data });
const httpError = (status: number, data: unknown = {}) =>
  Promise.reject(
    new AxiosError(
      "refused",
      "ERR_BAD_REQUEST",
      undefined,
      {},
      {
        status,
        statusText: "",
        data,
        headers: {},
        config: {} as never,
      },
    ),
  );
const urls = () => api.post.mock.calls.map((c) => c[0]);
const callsTo = (url: string) =>
  api.post.mock.calls.filter((c) => c[0] === url);

let client: QueryClient;
beforeEach(() => {
  info = {
    applicable: true,
    optedIn: false,
    vetoed: false,
    canManageVeto: false,
  };
  replies = {
    "/pages/agent-access/info": () => ok({ ...info }),
    "/pages/agent-access/enable": () => (
      (info.optedIn = true),
      ok({ optedIn: true })
    ),
    "/pages/agent-access/disable": () => (
      (info.optedIn = false),
      ok({ optedIn: false })
    ),
    "/pages/agent-veto/set": () => ((info.vetoed = true), ok({ vetoed: true })),
    "/pages/agent-veto/clear": () => (
      (info.vetoed = false),
      ok({ vetoed: false })
    ),
    "/pages/agent-access/list": () =>
      ok({
        items: [{ userId: "u1", name: "Bob", avatarUrl: null }],
        meta: { hasNextPage: false, nextCursor: null },
      }),
    "/pages/permission-info": () =>
      ok({
        hasDirectRestriction: true,
        hasInheritedRestriction: false,
        hasUnrestrictedSubpages: false,
        userAccess: { canView: true, canEdit: true, canManage: true },
      }),
  };
  api.post.mockReset();
  api.post.mockImplementation((url: string, body: unknown) =>
    replies[url](body),
  );
  notify.mockReset();
  authMode.native = false;
  state.space = READER;
  state.restricted = true;
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
});
afterEach(() => {
  modals.closeAll();
  cleanup();
});

function wrap(element: React.ReactElement) {
  return render(
    <QueryClientProvider client={client}>
      <MantineProvider env="test">
        <ModalsProvider>
          <MemoryRouter initialEntries={["/s/space1/p/slug1"]}>
            <Routes>
              <Route path="/s/:spaceSlug/p/:pageSlug" element={element} />
            </Routes>
          </MemoryRouter>
        </ModalsProvider>
      </MantineProvider>
    </QueryClientProvider>,
  );
}
const open = () => {
  wrap(<PageShareModal />);
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
};
const tabNames = () => screen.getAllByRole("tab").map((el) => el.textContent);
const agentSwitch = () =>
  screen.findByRole("switch", { name: SWITCH }) as Promise<HTMLInputElement>;
const described = (el: Element) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent)
    .join(" ");

describe("a person without space administration", () => {
  it("sees the Access tab with only their own switch, and no admin read runs", async () => {
    open();
    const toggle = await agentSwitch();
    expect(tabNames()).toEqual(["Access", "Publish"]);
    expect(
      screen.getByRole("tab", { name: "Access" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(toggle.checked).toBe(false);
    expect(described(toggle)).toContain("not its sub-pages");
    // One opt-in covers every AI connection the person has (ADR 0064 §6): the consent says so.
    expect(described(toggle)).toContain("Every AI agent you have connected");
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.queryByTestId("admin-body")).toBeNull();
    expect(document.querySelector(".mantine-Loader-root")).toBeNull();
    expect(screen.queryByText("AI agents")).toBeNull();
    expect(urls()).toEqual(["/pages/agent-access/info"]);
    expect(api.post).toHaveBeenCalledWith("/pages/agent-access/info", {
      pageId: "page-1",
    });
  });

  it("never reads the admin list, even if the info answer claimed they manage the veto", async () => {
    info.canManageVeto = true;
    open();
    expect(await agentSwitch()).toBeTruthy();
    expect(urls()).toEqual(["/pages/agent-access/info"]);
  });

  it("turns it on and off, showing the server's state", async () => {
    open();
    fireEvent.click(await agentSwitch());
    await waitFor(async () => expect((await agentSwitch()).checked).toBe(true));
    expect(callsTo("/pages/agent-access/enable")[0][1]).toEqual({
      pageId: "page-1",
    });
    await waitFor(async () =>
      expect((await agentSwitch()).getAttribute("aria-busy")).toBeNull(),
    );
    fireEvent.click(await agentSwitch());
    await waitFor(async () =>
      expect((await agentSwitch()).checked).toBe(false),
    );
    expect(callsTo("/pages/agent-access/disable")[0][1]).toEqual({
      pageId: "page-1",
    });
  });

  it("is busy and read-only, not disabled, while pending, and sends one request", async () => {
    let answer: () => void;
    replies["/pages/agent-access/enable"] = () =>
      new Promise(
        (resolve) =>
          (answer = () => (
            (info.optedIn = true),
            resolve({ data: { optedIn: true } })
          )),
      );
    open();
    const toggle = await agentSwitch();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-busy")).toBe("true"));
    expect(toggle.readOnly).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(callsTo("/pages/agent-access/enable")).toHaveLength(1);
    answer();
    await waitFor(() => expect(toggle.getAttribute("aria-busy")).toBeNull());
    expect(toggle.checked).toBe(true);
  });

  it("is read-only and aria-disabled with the reason while vetoed", async () => {
    info.vetoed = true;
    open();
    const toggle = await agentSwitch();
    expect(toggle.readOnly).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(described(toggle)).toContain(VETOED_REASON);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(urls()).toEqual(["/pages/agent-access/info"]);
  });

  it("says nothing on a step-up refusal: the api client redirects", async () => {
    replies["/pages/agent-access/enable"] = () =>
      httpError(403, { code: "step_up_required" });
    open();
    const toggle = await agentSwitch();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(callsTo("/pages/agent-access/info")).toHaveLength(2),
    );
    expect(notify).not.toHaveBeenCalled();
    expect(toggle.checked).toBe(false);
  });

  it.each([
    [
      "not applicable",
      () =>
        ok({
          applicable: false,
          optedIn: false,
          vetoed: false,
          canManageVeto: false,
        }),
    ],
    ["404", () => httpError(404)],
  ])("has no Access tab when %s", async (_name, reply) => {
    replies["/pages/agent-access/info"] = reply;
    open();
    await waitFor(() => expect(tabNames()).toEqual(["Publish"]));
    expect(screen.getByText("publish-panel")).toBeTruthy();
    expect(urls()).toEqual(["/pages/agent-access/info"]);
  });

  it.each([
    ["an unrestricted page", false, false],
    ["native mode", true, true],
  ])("reads nothing on %s", (_name, native, restricted) => {
    authMode.native = native;
    state.restricted = restricted;
    open();
    expect(tabNames()).toEqual(["Publish"]);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("a failed read keeps the tab, offers Retry, and can still turn access off", async () => {
    replies["/pages/agent-access/info"] = () =>
      httpError(503, { code: "engine_busy" });
    open();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn't load your AI agent setting.",
    );
    expect(tabNames()).toEqual(["Access", "Publish"]);
    fireEvent.click(
      screen.getByRole("button", { name: "Turn off AI agent access" }),
    );
    expect((await screen.findByRole("status")).textContent).toBe(
      "AI agent access is off for this page.",
    );
    expect(callsTo("/pages/agent-access/disable")).toHaveLength(1);
    replies["/pages/agent-access/info"] = () => ok({ ...info });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await agentSwitch()).toBeTruthy();
  });
});

describe("a space admin", () => {
  beforeEach(() => {
    state.space = ADMIN;
    info.canManageVeto = true;
  });

  it("sees their switch, the access body, the veto and who opted in", async () => {
    open();
    expect(await agentSwitch()).toBeTruthy();
    expect(
      ((await screen.findByRole("switch", { name: VETO })) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(await screen.findByText("Bob")).toBeTruthy();
    expect(await screen.findByTestId("admin-body")).toBeTruthy();
    expect(callsTo("/pages/agent-access/list")[0][1]).toEqual({
      pageId: "page-1",
    });
  });

  it("shows no veto section where the server says they cannot manage it", async () => {
    info.canManageVeto = false;
    open();
    expect(await agentSwitch()).toBeTruthy();
    expect(screen.queryByRole("switch", { name: VETO })).toBeNull();
    expect(callsTo("/pages/agent-access/list")).toHaveLength(0);
  });

  it("confirms before turning agents off; Cancel sends nothing", async () => {
    open();
    const veto = (await screen.findByRole("switch", {
      name: VETO,
    })) as HTMLInputElement;
    fireEvent.click(veto);
    expect(
      await screen.findByText("Turning this off removes everyone's opt-in."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(callsTo("/pages/agent-veto/set")).toHaveLength(0);
    expect(veto.checked).toBe(true);
    fireEvent.click(veto);
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(veto.checked).toBe(false));
    expect(callsTo("/pages/agent-veto/set")[0][1]).toEqual({
      pageId: "page-1",
    });
    await waitFor(async () =>
      expect((await agentSwitch()).getAttribute("aria-disabled")).toBe("true"),
    );
  });

  it("turns agents back on without a confirmation", async () => {
    info.vetoed = true;
    open();
    const veto = (await screen.findByRole("switch", {
      name: VETO,
    })) as HTMLInputElement;
    fireEvent.click(veto);
    await waitFor(() => expect(veto.checked).toBe(true));
    expect(callsTo("/pages/agent-veto/clear")[0][1]).toEqual({
      pageId: "page-1",
    });
  });

  it("a failed list read says so and offers Retry; more pages load by cursor", async () => {
    replies["/pages/agent-access/list"] = () => httpError(503);
    open();
    expect(
      await screen.findByText("Couldn't load who has opted in."),
    ).toBeTruthy();
    expect(screen.queryByText("No one has opted in yet.")).toBeNull();
    replies["/pages/agent-access/list"] = (body) =>
      body.cursor
        ? ok({
            items: [{ userId: "u2", name: "Cy", avatarUrl: null }],
            meta: { hasNextPage: false, nextCursor: null },
          })
        : ok({
            items: [{ userId: "u1", name: "Bob", avatarUrl: null }],
            meta: { hasNextPage: true, nextCursor: "c1" },
          });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Cy")).toBeTruthy();
  });
});

describe("removing a person's access", () => {
  it.each([
    ["user", true],
    ["group", false],
  ])(
    "the confirmation of a %s removal names the AI agent: %s",
    async (type, named) => {
      replies["/pages/permissions"] = () =>
        ok({
          items: [
            { id: "x1", type, name: "Dee", role: "reader", createdAt: "" },
          ],
          meta: { hasNextPage: false, nextCursor: null },
        });
      wrap(<PagePermissionList pageId="page-1" canManage />);
      fireEvent.click(await screen.findByRole("button", { name: "Can view" }));
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Remove access" }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("remove this member's access");
      expect(
        dialog.textContent.includes("Their AI agent loses access too."),
      ).toBe(named);
    },
  );
});
