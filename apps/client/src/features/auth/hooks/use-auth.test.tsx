import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import React from "react";

// CCC (wiki-v2 #917): handleLogout clears the stored user first, which unmounts the signed-in tree. In
// native mode logout() rethrows a failed POST, and the tab used to stay blank with an unhandled
// rejection. It now reloads: the session is still open, so the reload honestly shows the user signed in.
const svc = vi.hoisted(() => ({ logout: vi.fn() }));
vi.mock("@/features/auth/services/auth-service", () => ({
  logout: svc.logout,
  setupWorkspace: vi.fn(),
}));
vi.mock("@/features/workspace/services/workspace-service.ts", () => ({
  acceptInvitation: vi.fn(),
  createWorkspace: vi.fn(),
}));
vi.mock("@/ee/utils.ts", () => ({
  exchangeTokenRedirectUrl: vi.fn(),
  getHostnameUrl: vi.fn(),
}));
vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

// CCC (wiki-v2 #867): the sign-out runs the real collab-copy helpers against a fake IndexedDB; only the modal is faked.
const modal = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@mantine/modals", () => ({ modals: { openConfirmModal: modal.open } }));

import useAuth from "./use-auth";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom";
import { COLLAB_PURGE_STORAGE_KEY } from "@/features/editor-ux/collab-local-copy";
import { fakeCopyIdb } from "@/features/editor-ux/collab-local-copy.testkit";

const realLocation = window.location;
const nav = vi.hoisted(() => ({ replace: vi.fn(), reload: vi.fn() }));

beforeEach(() => {
  modal.open.mockReset();
  window.localStorage.removeItem(COLLAB_PURGE_STORAGE_KEY);
  vi.stubGlobal("indexedDB", fakeCopyIdb({}));
  svc.logout.mockReset();
  nav.replace.mockReset();
  nav.reload.mockReset();
  Object.defineProperty(window, "location", {
    value: { replace: nav.replace, reload: nav.reload },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, "location", {
    value: realLocation,
    writable: true,
    configurable: true,
  });
});

function setup() {
  const store = createStore();
  store.set(currentUserAtom, { user: { id: "u1" }, workspace: { id: "w1" } } as never);
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <Provider store={store}>{children}</Provider>
  );
  const { result } = renderHook(() => useAuth(), { wrapper });
  return { result, store };
}

describe("useAuth().logout (#917)", () => {
  it("logout succeeds: clears the stored user and goes to /login?logout=1", async () => {
    svc.logout.mockResolvedValue(undefined);
    const { result, store } = setup();
    await act(() => result.current.logout());
    expect(store.get(currentUserAtom)).toBeNull();
    expect(nav.replace).toHaveBeenCalledWith("/login?logout=1");
    expect(nav.reload).not.toHaveBeenCalled();
  });

  it("native logout POST fails: reloads (never a blank tree, never a false sign-out redirect)", async () => {
    svc.logout.mockRejectedValue(new Error("network"));
    const { result } = setup();
    await expect(act(() => result.current.logout())).resolves.toBeUndefined();
    expect(nav.reload).toHaveBeenCalledTimes(1);
    expect(nav.replace).not.toHaveBeenCalled();
  });
});

// CCC (wiki-v2 #867): the signed-in user's collab copies are deleted at sign-out, after the revoke, and a copy with
// unsaved changes is never deleted without asking. The names go to `ccc:collab-purge` first, so a delete that does
// not finish is retried at the next boot.
describe("useAuth().logout: this browser's collab copies (#867)", () => {
  const pending = () => JSON.parse(window.localStorage.getItem(COLLAB_PURGE_STORAGE_KEY) ?? "[]") as string[];

  function browser(copies: Parameters<typeof fakeCopyIdb>[0], opts?: Parameters<typeof fakeCopyIdb>[1]) {
    const idb = fakeCopyIdb(copies, opts);
    vi.stubGlobal("indexedDB", idb);
    const order: string[] = [];
    svc.logout.mockImplementation(async () => {
      order.push(`logout pending=${JSON.stringify(pending().sort())} deletes=${idb.log.filter((l) => l.startsWith("delete:")).length}`);
    });
    nav.replace.mockImplementation((to: string) => {
      order.push(`replace ${to} deletes=${JSON.stringify(idb.log.filter((l) => l.startsWith("delete:")).sort())}`);
    });
    return { idb, order };
  }

  const clean = { "page.a.uu1": { marker: 0 }, "page.b.e2.uu1": { marker: 0 }, "page.c.uu2": { marker: 0 }, "page.d": { marker: 0 } };

  it("nothing unsaved: no question; the purge list, then logout, then the deletes, then /login", async () => {
    const { idb, order } = browser(clean);
    const { result } = setup();
    await act(() => result.current.logout());
    expect(modal.open).not.toHaveBeenCalled();
    expect(order).toEqual([
      'logout pending=["page.a.uu1","page.b.e2.uu1"] deletes=0',
      'replace /login?logout=1 deletes=["delete:page.a.uu1","delete:page.b.e2.uu1"]',
    ]);
    expect(pending()).toEqual([]); // both confirmed gone
    expect(idb.dbs.has("page.c.uu2") && idb.dbs.has("page.d")).toBe(true); // not this sign-out's (the boot sweep's)
  });

  it("an unsaved copy + 'Stay signed in': no logout, still signed in, nothing recorded or deleted", async () => {
    const { idb } = browser({ ...clean, "page.e.uu1": { marker: 1 } });
    modal.open.mockImplementation((p) => p.onCancel());
    const { result, store } = setup();
    await act(() => result.current.logout());
    expect(modal.open).toHaveBeenCalledTimes(1);
    expect(svc.logout).not.toHaveBeenCalled();
    expect(store.get(currentUserAtom)).toEqual({ user: { id: "u1" }, workspace: { id: "w1" } });
    expect(window.localStorage.getItem(COLLAB_PURGE_STORAGE_KEY)).toBeNull();
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
    expect(nav.replace).not.toHaveBeenCalled();
    expect(nav.reload).not.toHaveBeenCalled();
  });

  it("a second sign-out while the first one is still asking opens no second question (PR 972 review UX2)", async () => {
    browser({ ...clean, "page.e.uu1": { marker: 1 } });
    let stay: (() => void) | undefined;
    modal.open.mockImplementation((p) => {
      stay = () => p.onCancel();
    });
    const { result } = setup();
    let first: Promise<void> | undefined;
    act(() => {
      first = result.current.logout();
    });
    await vi.waitFor(() => expect(modal.open).toHaveBeenCalledTimes(1));
    expect(result.current.isLoading).toBe(true);
    await act(() => result.current.logout()); // the second click
    expect(modal.open).toHaveBeenCalledTimes(1);
    await act(async () => {
      stay!();
      await first;
    });
    expect(result.current.isLoading).toBe(false);
    act(() => {
      void result.current.logout(); // once the first ended, a sign-out asks again
    });
    await vi.waitFor(() => expect(modal.open).toHaveBeenCalledTimes(2));
    await act(async () => stay!());
  });

  it("an unsaved copy + 'Sign out anyway': logout, then every copy of this user is deleted", async () => {
    const { order } = browser({ ...clean, "page.e.uu1": { marker: 1 } });
    modal.open.mockImplementation((p) => {
      p.onConfirm();
      p.onClose();
    });
    const { result, store } = setup();
    await act(() => result.current.logout());
    expect(modal.open.mock.calls[0][0].children.props.children).toBe("{{count}} pages have unsaved changes in this browser");
    expect(store.get(currentUserAtom)).toBeNull();
    expect(order).toEqual([
      'logout pending=["page.a.uu1","page.b.e2.uu1","page.e.uu1"] deletes=0',
      'replace /login?logout=1 deletes=["delete:page.a.uu1","delete:page.b.e2.uu1","delete:page.e.uu1"]',
    ]);
  });

  it("the native logout fails: reload, nothing deleted, and the purge list is withdrawn", async () => {
    const { idb } = browser(clean);
    window.localStorage.setItem(COLLAB_PURGE_STORAGE_KEY, JSON.stringify(["page.z.uu9"])); // an earlier sign-out's
    svc.logout.mockRejectedValue(new Error("network"));
    const { result } = setup();
    await act(() => result.current.logout());
    expect(nav.reload).toHaveBeenCalledTimes(1);
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
    expect(pending()).toEqual(["page.z.uu9"]);
  });

  it("this browser cannot list its copies: the warning still shows (changes may be lost)", async () => {
    browser(clean, { listing: "error" });
    modal.open.mockImplementation((p) => p.onCancel());
    const { result } = setup();
    await act(() => result.current.logout());
    expect(modal.open).toHaveBeenCalledTimes(1);
    expect(modal.open.mock.calls[0][0].children.props.children).toMatch(/could not check for unsaved changes/);
    expect(svc.logout).not.toHaveBeenCalled();
  });
});
