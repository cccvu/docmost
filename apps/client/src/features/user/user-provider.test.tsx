import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { act, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { Provider, createStore } from "jotai";
import { RESET } from "jotai/utils";

// CCC (wiki-v2 #911): UserProvider stores the loaded user in `currentUserAtom` from an effect, after
// its first render with the data. A direct load with no stored user (fresh profile, after sign-out)
// must not render the children against a null `userAtom` (Preferences would crash reading `user.settings`).
const query = vi.hoisted(() => ({
  state: {} as {
    data?: unknown;
    isLoading: boolean;
    isError: boolean;
    error: unknown;
  },
}));
vi.mock("@/features/user/hooks/use-current-user", () => ({
  default: () => query.state,
}));
vi.mock("socket.io-client", () => ({
  io: () => ({ on: vi.fn(), disconnect: vi.fn() }),
}));
vi.mock("@/features/websocket/use-query-subscription.ts", () => ({
  useQuerySubscription: () => {},
}));
vi.mock("@/features/websocket/use-tree-socket.ts", () => ({
  useTreeSocket: () => {},
}));
vi.mock("@/features/notification/hooks/use-notification-socket.ts", () => ({
  useNotificationSocket: () => {},
}));
vi.mock("@/features/websocket/use-socket-auth-probe", () => ({
  useSocketAuthProbe: () => {},
}));
vi.mock("@/features/identity-reconcile/use-identity-reconcile", () => ({
  useIdentityReconcile: () => {},
}));
vi.mock("@/features/auth/queries/auth-query.tsx", () => ({
  useCollabToken: () => ({ data: undefined }),
}));
vi.mock("@/ee/entitlement/use-entitlements", () => ({
  useEntitlements: () => ({ data: undefined }),
}));
vi.mock("@/lib/date-locale.ts", () => ({
  changeAppLanguage: vi.fn(async () => {}),
}));
const authMode = vi.hoisted(() => ({ native: false }));
vi.mock("@/features/auth-native/lib/auth-mode.ts", () => ({
  isNativeAuthEnabled: () => authMode.native,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: "en-US", resolvedLanguage: "en-US" },
  }),
}));
vi.mock("@/features/user/services/user-service.ts", () => ({
  updateUser: vi.fn(),
}));
// The real page needs a Router and a HelmetProvider; a marker is enough to pin the 404 branch.
vi.mock("@/components/ui/error-404.tsx", () => ({
  Error404: () => <div data-testid="e404" />,
}));

import { UserProvider } from "./user-provider";
import { fakeCopyIdb } from "@/features/editor-ux/collab-local-copy.testkit";
import { BOOT_SWEEP_WAIT_MS, COLLAB_PURGE_STORAGE_KEY } from "@/features/editor-ux/collab-local-copy";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom";
import PageWidthPref from "./components/page-width-pref";
import NotificationPref from "./components/notification-pref";

// The saved settings differ from both toggles' null-user fallbacks, so a toggle seeded before the
// user arrived shows the wrong state.
const loaded = {
  user: {
    id: "u1",
    name: "Ada",
    locale: "en-US",
    settings: {
      preferences: { fullPageWidth: true },
      notifications: { "page.updated": false },
    },
  },
  workspace: { id: "w1" },
};

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
});

const realLocation = window.location;
const location = vi.hoisted(() => ({
  replace: vi.fn(),
  reload: vi.fn(),
}));

beforeEach(() => {
  window.localStorage?.removeItem("currentUser");
  query.state = { data: loaded, isLoading: false, isError: false, error: null };
  location.replace.mockReset();
  location.reload.mockReset();
  authMode.native = false; // remote mode (production) unless a test says otherwise
  Object.defineProperty(window, "location", {
    value: {
      origin: "http://localhost",
      pathname: "/p/abc",
      search: "",
      replace: location.replace,
      reload: location.reload,
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", {
    value: realLocation,
    writable: true,
    configurable: true,
  });
  vi.restoreAllMocks();
});

function renderPreferences(store = createStore()) {
  // By default a fresh store: `currentUserAtom` starts null, as on a direct load with nothing stored.
  const view = render(
    <Provider store={store}>
      <MantineProvider>
        <UserProvider>
          <PageWidthPref />
          <NotificationPref />
        </UserProvider>
      </MantineProvider>
    </Provider>,
  );
  return { ...view, store };
}

// What another tab's sign-out looks like here: the browser fires `storage` only in OTHER documents.
function otherTabCleared(key: string | null = "currentUser") {
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue: null,
      storageArea: window.localStorage,
    }),
  );
}

describe("UserProvider (#911)", () => {
  it("renders no children while the current user is loading", () => {
    query.state = { data: undefined, isLoading: true, isError: false, error: null };
    renderPreferences();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });

  it("direct load with no stored user: children render once the user is stored, seeded from it", async () => {
    renderPreferences();
    const fullWidth = await screen.findByRole("switch", {
      name: "Toggle full page width",
    });
    expect((fullWidth as HTMLInputElement).checked).toBe(true);
    const pageUpdates = screen.getByRole("switch", { name: "Page updates" });
    expect((pageUpdates as HTMLInputElement).checked).toBe(false);
  });

  it("404 from /users/me renders the not-found page and no children", () => {
    query.state = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: { response: { status: 404 } },
    };
    renderPreferences();
    expect(screen.getByTestId("e404")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });
});

describe("UserProvider (#917)", () => {
  it("RESET after load unmounts the children and throws nothing", async () => {
    const { store } = renderPreferences();
    await screen.findByRole("switch", { name: "Toggle full page width" });
    act(() => store.set(currentUserAtom, RESET));
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByTestId("e404")).toBeNull();
  });

  it("a same-tab RESET does not redirect (the logout POSTs must not be aborted)", async () => {
    const { store } = renderPreferences();
    await screen.findByRole("switch", { name: "Toggle full page width" });
    act(() => store.set(currentUserAtom, RESET));
    expect(location.replace).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it.each([
    ["the key is removed", "currentUser"],
    ["storage is cleared", null],
  ])(
    "remote mode, another tab signed out (%s): this tab goes to login, returning here",
    async (_label, key) => {
      // In remote mode only a sign-out clears the key, and it clears it BEFORE its revokes land: a reload's
      // /users/me could still answer 200 and bring this tab back signed in, so go to login.
      renderPreferences();
      await screen.findByRole("switch", { name: "Toggle full page width" });
      act(() => otherTabCleared(key));
      expect(location.replace).toHaveBeenCalledTimes(1);
      expect(location.replace).toHaveBeenCalledWith("/login?redirect=%2Fp%2Fabc");
      expect(location.reload).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["the key is removed", "currentUser"],
    ["storage is cleared", null],
  ])(
    "native mode, another tab cleared the stored user (%s): this tab reloads, never straight to login",
    async (_label, key) => {
      // A sign-out, but also another tab's native sign-in (it RESETs before it stores) or its failed-logout
      // reload. The reload asks /users/me: a 401 goes to login with the return path, a 200 comes back signed in.
      authMode.native = true;
      renderPreferences();
      await screen.findByRole("switch", { name: "Toggle full page width" });
      act(() => otherTabCleared(key));
      expect(location.reload).toHaveBeenCalledTimes(1);
      expect(location.replace).not.toHaveBeenCalled();
    },
  );

  it("another tab's clear before this load stored a user does not redirect", () => {
    query.state = { data: undefined, isLoading: true, isError: false, error: null };
    renderPreferences();
    act(() => otherTabCleared());
    expect(location.replace).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it("another tab storing a user (its own load) does not redirect", async () => {
    renderPreferences();
    await screen.findByRole("switch", { name: "Toggle full page width" });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "currentUser",
          newValue: JSON.stringify(loaded),
          storageArea: window.localStorage,
        }),
      );
    });
    expect(location.replace).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it("an unrelated storage key changing does not redirect", async () => {
    renderPreferences();
    await screen.findByRole("switch", { name: "Toggle full page width" });
    act(() => otherTabCleared("something-else"));
    expect(location.replace).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it("a stale stored user never seeds the children: they render from this load's user", async () => {
    const store = createStore();
    // A previous session's copy (another person, or older settings), opposite to `loaded` on both toggles.
    store.set(currentUserAtom, {
      user: {
        id: "u0",
        settings: {
          preferences: { fullPageWidth: false },
          notifications: { "page.updated": true },
        },
      },
      workspace: { id: "w1" },
    } as never);
    renderPreferences(store);
    const fullWidth = await screen.findByRole("switch", {
      name: "Toggle full page width",
    });
    expect((fullWidth as HTMLInputElement).checked).toBe(true);
    const pageUpdates = screen.getByRole("switch", { name: "Page updates" });
    expect((pageUpdates as HTMLInputElement).checked).toBe(false);
  });

  it("malformed /users/me (no workspace) warns once and renders no children", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    query.state = {
      data: { user: loaded.user, workspace: undefined },
      isLoading: false,
      isError: false,
      error: null,
    };
    renderPreferences();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });
});

// CCC (wiki-v2 #867): before any child (any editor) mounts, the boot sweep for THIS load's user deletes the clean
// collab copies that are not that user's and retries pending sign-out deletes. Bounded: it never holds the tree back.
describe("UserProvider: the collab-copy boot sweep (#867)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.localStorage.removeItem(COLLAB_PURGE_STORAGE_KEY);
  });

  it("children mount only after the sweep for this load's /users/me user retried the pending names; its other copies are kept", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    window.localStorage.setItem(COLLAB_PURGE_STORAGE_KEY, JSON.stringify(["page.p.uu1"]));
    const idb = fakeCopyIdb({
      "page.p.uu1": { marker: 1 }, // this load's user's copy a sign-out chose to delete: deleted before any editor
      "page.a.uu1": { marker: 0 }, // this load's user (u1): kept
      "page.a.uu-stale": { marker: 0 }, // the stale stored user's: deleted (in the background)
      "page.b.uu-stale": { marker: 1 }, // the stale user's unsaved copy: kept, never opened by u1's editor
    });
    const del = idb.deleteDatabase.bind(idb);
    idb.deleteDatabase = (name: string) => {
      const req: { onsuccess?: (() => void) | null; onerror?: (() => void) | null } = {};
      void gate.then(() => {
        const inner = del(name);
        inner.onsuccess = () => req.onsuccess?.();
        inner.onerror = () => req.onerror?.();
      });
      return req as unknown as IDBOpenDBRequest;
    };
    vi.stubGlobal("indexedDB", idb);
    const store = createStore();
    store.set(currentUserAtom, { user: { id: "u-stale" }, workspace: { id: "w1" } } as never);
    renderPreferences(store);
    await act(async () => {});
    expect(store.get(currentUserAtom)?.user.id).toBe("u1"); // stored ...
    expect(screen.queryAllByRole("switch")).toHaveLength(0); // ... but nothing mounts before the pending retry
    release();
    await screen.findByRole("switch", { name: "Toggle full page width" });
    expect(idb.dbs.has("page.p.uu1")).toBe(false);
    await vi.waitFor(() => expect([...idb.dbs.keys()].sort()).toEqual(["page.a.uu1", "page.b.uu-stale"]));
  });

  it("a pending retry that never finishes holds the children back for BOOT_SWEEP_WAIT_MS at most", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(COLLAB_PURGE_STORAGE_KEY, JSON.stringify(["page.p.uu1"]));
    vi.stubGlobal("indexedDB", fakeCopyIdb({ "page.p.uu1": { delete: "hang" } }, { listing: "hang" }));
    renderPreferences();
    await act(() => vi.advanceTimersByTimeAsync(BOOT_SWEEP_WAIT_MS - 1));
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryAllByRole("switch").length).toBeGreaterThan(0);
  });
});
