import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import * as Y from "yjs";
import {
  BOOT_SWEEP_WAIT_MS,
  clearLocalCollabCopy,
  COLLAB_PURGE_STORAGE_KEY,
  SIGN_OUT_DELETE_WAIT_MS,
  confirmCollabSignOut,
  deleteCollabCopy,
  isStoredCollabCopyDirty,
  listCollabLocalCopies,
  prepareCollabSignOut,
  readCollabPurgeList,
  sweepCollabCopiesAtBoot,
  useCollabCopyBootSweep,
} from "./collab-local-copy";
import { COPY_REPLAY_WAIT_MS } from "./collab-epoch";
import { CONTENT, EMPTY, fakeCopyIdb, memoryStorage } from "./collab-local-copy.testkit";

// cccvu/wiki-v2#781 — Discard must leave no local copy for the reload to replay.
/** A fake `indexedDB.deleteDatabase` whose request settles with the given event. */
function fakeIdb(outcome: "success" | "blocked" | "error", log: string[]) {
  return {
    deleteDatabase(name: string) {
      log.push(`delete:${name}`);
      const req: Record<string, (() => void) | null> = {
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => req[`on${outcome}`]?.());
      return req as unknown as IDBOpenDBRequest;
    },
  };
}

describe("clearLocalCollabCopy", () => {
  const local = (log: string[]) => ({
    name: "page.p1",
    clearData: vi.fn(async () => {
      log.push("clearData");
    }),
  });

  it("calls IndexeddbPersistence.clearData(), then waits until the database is really gone", async () => {
    const log: string[] = [];
    await clearLocalCollabCopy(local(log), fakeIdb("success", log));
    expect(log).toEqual(["clearData", "delete:page.p1"]);
  });

  it("rejects while another tab holds the database open (a reload would hang behind the delete)", async () => {
    const log: string[] = [];
    await expect(
      clearLocalCollabCopy(local(log), fakeIdb("blocked", log)),
    ).rejects.toThrow();
  });

  it("rejects on a delete error and when there is no local copy to clear", async () => {
    await expect(
      clearLocalCollabCopy(local([]), fakeIdb("error", [])),
    ).rejects.toThrow();
    await expect(
      clearLocalCollabCopy(undefined, fakeIdb("success", [])),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// cccvu/wiki-v2#867 — this browser's copies at rest: sign-out and the boot sweep (fake IDBFactory).
// ---------------------------------------------------------------------------------------------------------------
const modal = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@mantine/modals", () => ({ modals: { openConfirmModal: modal.open } }));

const pendingList = (storage: ReturnType<typeof memoryStorage>) =>
  JSON.parse(storage.data.get(COLLAB_PURGE_STORAGE_KEY) ?? "[]") as string[];

afterEach(() => {
  vi.useRealTimers();
  modal.open.mockReset();
});

describe("at-rest reads (#867)", () => {
  it("y-indexeddb's first stored update for an empty doc is the [0,0] the dirty rule treats as no content", () => {
    expect([...Y.encodeStateAsUpdate(new Y.Doc())]).toEqual([...EMPTY()]);
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "x");
    expect(Y.encodeStateAsUpdate(doc).length).toBeGreaterThan(2);
  });

  it("lists owned and legacy copy names only; null when the browser cannot list", async () => {
    const idb = fakeCopyIdb({ "page.a.uu1": {}, "page.b": {}, "page.c.e2.uu2": {}, "excalidraw-lib": {}, "page.x.y": {} });
    expect((await listCollabLocalCopies(idb))?.sort()).toEqual(["page.a.uu1", "page.b", "page.c.e2.uu2"]);
    expect(await listCollabLocalCopies(fakeCopyIdb({ "page.a.uu1": {} }, { listing: "absent" }))).toBeNull();
    expect(await listCollabLocalCopies(fakeCopyIdb({ "page.a.uu1": {} }, { listing: "error" }))).toBeNull();
    expect(await listCollabLocalCopies(null)).toEqual([]); // no IndexedDB at all: no copy can exist
  });

  it("a listing that never answers is 'cannot list' after the wait", async () => {
    vi.useFakeTimers();
    const answer = listCollabLocalCopies(fakeCopyIdb({}, { listing: "hang" }));
    await vi.advanceTimersByTimeAsync(COPY_REPLAY_WAIT_MS);
    await expect(answer).resolves.toBeNull();
  });

  it.each([
    ["marker 0 (acknowledged)", { marker: 0, updates: [EMPTY(), CONTENT()] }, false],
    ["marker 1 (unacknowledged)", { marker: 1, updates: [EMPTY()] }, true],
    ["another stored marker (isDirty: only 1 is dirty)", { marker: 2, updates: [CONTENT()] }, false],
    ["no marker, content", { updates: [EMPTY(), CONTENT()] }, true],
    ["no marker, only the empty first update", { updates: [EMPTY(), EMPTY()] }, false],
    ["no marker, no updates", { updates: [] }, false],
    ["no marker, an update this rule cannot read", { updates: ["x" as never] }, true],
    ["no stores (unreadable)", { noStores: true }, true],
    ["an open that fails (unreadable)", { open: "error" as const }, true],
  ])("dirty at rest follows trackCollabCopy.isDirty: %s", async (_, copy, dirty) => {
    const idb = fakeCopyIdb({ "page.a.uu1": copy });
    expect(await isStoredCollabCopyDirty("page.a.uu1", idb)).toBe(dirty);
    expect(idb.connections()).toBe(0); // the read connection is closed
  });

  it("an open that never answers is dirty after the wait", async () => {
    vi.useFakeTimers();
    const answer = isStoredCollabCopyDirty("page.a.uu1", fakeCopyIdb({ "page.a.uu1": { open: "hang" } }));
    await vi.advanceTimersByTimeAsync(COPY_REPLAY_WAIT_MS);
    await expect(answer).resolves.toBe(true);
  });

  it("a database that is gone is dirty and is never created by the read (no empty database left behind)", async () => {
    const idb = fakeCopyIdb({});
    expect(await isStoredCollabCopyDirty("page.a.uu1", idb)).toBe(true);
    expect(idb.created).toEqual([]);
  });

  it("a delete: true once gone; false on error or a throw; never throws", async () => {
    const idb = fakeCopyIdb({ ok: {}, bad: { delete: "error" }, boom: { delete: "throw" }, late: { delete: "blocked-then-success" } });
    expect(await deleteCollabCopy("ok", idb)).toBe(true);
    expect(await deleteCollabCopy("bad", idb)).toBe(false);
    expect(await deleteCollabCopy("boom", idb)).toBe(false);
    expect(await deleteCollabCopy("late", idb)).toBe(true); // blocked is not an outcome: the success after it is
    expect(await deleteCollabCopy("x", null)).toBe(false);
  });

  it.each(["blocked", "hang"] as const)("a delete that is %s answers false at the wait, never later", async (outcome) => {
    vi.useFakeTimers();
    const idb = fakeCopyIdb({ c: { delete: outcome } });
    let answer: boolean | undefined;
    void deleteCollabCopy("c", idb).then((v) => (answer = v));
    await vi.advanceTimersByTimeAsync(SIGN_OUT_DELETE_WAIT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe(false);
  });

  it("the pending list keeps only copy names", () => {
    const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.a.uu1", "excalidraw-lib", 3, "page.b", "page.a.uu1"]) });
    expect(readCollabPurgeList(storage)).toEqual(["page.a.uu1", "page.b"]);
    expect(readCollabPurgeList(memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: "{not json" }))).toEqual([]);
    expect(readCollabPurgeList(memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: '{"a":1}' }))).toEqual([]);
    expect(readCollabPurgeList(null)).toEqual([]);
  });
});

describe("prepareCollabSignOut (#867)", () => {
  const browser = () =>
    fakeCopyIdb({
      "page.a.uu1": { marker: 0, updates: [EMPTY(), CONTENT()] },
      "page.b.e3.uu1": { marker: 0 },
      "page.c.uu2": { marker: 1 }, // another user's unsaved copy: not this sign-out's
      "page.d": { updates: [CONTENT()] }, // legacy dirty: quarantined, never counted
      "page.e": { marker: 0 }, // legacy clean: the boot sweep's
      "excalidraw-lib": {},
    });

  it("nothing unsaved: no question; records this user's copies only, and deletes them when run", async () => {
    const idb = browser();
    const storage = memoryStorage();
    const confirm = vi.fn();
    const purge = await prepareCollabSignOut("u1", confirm, { idb, storage });
    expect(confirm).not.toHaveBeenCalled();
    expect([...purge!.names].sort()).toEqual(["page.a.uu1", "page.b.e3.uu1"]);
    expect(pendingList(storage).sort()).toEqual(["page.a.uu1", "page.b.e3.uu1"]); // written before anything is deleted
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
    expect(idb.opened.sort()).toEqual(["page.a.uu1", "page.b.e3.uu1"]); // only this user's listed copies are opened
    await purge!.run();
    expect(idb.log.filter((l) => l.startsWith("delete:")).sort()).toEqual(["delete:page.a.uu1", "delete:page.b.e3.uu1"]);
    expect(storage.data.has(COLLAB_PURGE_STORAGE_KEY)).toBe(false); // confirmed gone
    expect([...idb.dbs.keys()].sort()).toEqual(["excalidraw-lib", "page.c.uu2", "page.d", "page.e"]);
  });

  it("counts this user's unsaved and unreadable copies (never another user's or a legacy one) and asks", async () => {
    const idb = fakeCopyIdb({
      "page.a.uu1": { marker: 1 },
      "page.b.uu1": { open: "error" },
      "page.f.uu1": { marker: 0 },
      "page.c.uu2": { marker: 1 },
      "page.d": { updates: [CONTENT()] },
    });
    const storage = memoryStorage();
    const confirm = vi.fn(async () => true);
    const purge = await prepareCollabSignOut("u1", confirm, { idb, storage });
    expect(confirm).toHaveBeenCalledWith(2);
    expect([...purge!.names].sort()).toEqual(["page.a.uu1", "page.b.uu1", "page.f.uu1"]); // "Sign out anyway"
    expect(pendingList(storage).sort()).toEqual(["page.a.uu1", "page.b.uu1", "page.f.uu1"]);
  });

  it("'Stay signed in': null, nothing recorded, nothing deleted", async () => {
    const idb = fakeCopyIdb({ "page.a.uu1": { marker: 1 } });
    const storage = memoryStorage();
    expect(await prepareCollabSignOut("u1", async () => false, { idb, storage })).toBeNull();
    expect(storage.data.size).toBe(0);
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
  });

  it("a confirm that throws is 'Stay signed in'", async () => {
    const idb = fakeCopyIdb({ "page.a.uu1": { marker: 1 } });
    expect(
      await prepareCollabSignOut("u1", async () => { throw new Error("x"); }, { idb, storage: memoryStorage() }),
    ).toBeNull();
  });

  it.each(["absent", "error"] as const)("a listing that is %s cannot count: it asks with null (changes may be lost)", async (listing) => {
    const confirm = vi.fn(async () => true);
    const storage = memoryStorage();
    const purge = await prepareCollabSignOut("u1", confirm, { idb: fakeCopyIdb({ "page.a.uu1": {} }, { listing }), storage });
    expect(confirm).toHaveBeenCalledWith(null);
    expect(purge!.names).toEqual([]);
  });

  it("withdraw takes back this sign-out's names and keeps the ones already pending", async () => {
    const idb = fakeCopyIdb({ "page.a.uu1": { marker: 0 }, "page.b.uu1": { marker: 0 } });
    const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.b.uu1", "page.z.uu9"]) });
    const purge = await prepareCollabSignOut("u1", vi.fn(), { idb, storage });
    expect(pendingList(storage).sort()).toEqual(["page.a.uu1", "page.b.uu1", "page.z.uu9"]);
    purge!.withdraw();
    expect(pendingList(storage).sort()).toEqual(["page.b.uu1", "page.z.uu9"]);
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
  });

  it("a delete that fails or never settles stays pending, and run returns by the wait", async () => {
    vi.useFakeTimers();
    const idb = fakeCopyIdb({
      "page.a.uu1": { marker: 0, delete: "error" },
      "page.b.uu1": { marker: 0, delete: "hang" },
      "page.c.uu1": { marker: 0, delete: "blocked" },
      "page.d.uu1": { marker: 0 },
    });
    const storage = memoryStorage();
    const purge = await prepareCollabSignOut("u1", vi.fn(), { idb, storage });
    let ran = false;
    void purge!.run().then(() => (ran = true));
    await vi.advanceTimersByTimeAsync(SIGN_OUT_DELETE_WAIT_MS);
    expect(ran).toBe(true);
    expect(pendingList(storage).sort()).toEqual(["page.a.uu1", "page.b.uu1", "page.c.uu1"]);
  });

  it("no signed-in user id: deletes nothing, opens nothing", async () => {
    const idb = browser();
    const purge = await prepareCollabSignOut(undefined, vi.fn(), { idb, storage: memoryStorage() });
    expect(purge!.names).toEqual([]);
    expect(idb.opened).toEqual([]);
  });
});

describe("sweepCollabCopiesAtBoot (#867)", () => {
  const shared = () => ({
    "page.a.uu1": { marker: 0 }, // mine, clean: kept (my editor opens it)
    "page.b.uu1": { marker: 1 }, // mine, dirty: kept
    "page.a.uu2": { marker: 0 }, // another user's, clean: deleted
    "page.c.e4.uu2": { marker: 0 }, // another user's, clean, later epoch: deleted
    "page.b.uu2": { marker: 1 }, // another user's, dirty: kept (walk-away), never opened by my editor
    "page.d.uu3": { open: "error" as const }, // another user's, unreadable: kept
    "page.e": { marker: 0 }, // legacy, clean: deleted
    "page.f.e2": { marker: 0 }, // legacy, clean: deleted
    "page.g": { updates: [EMPTY(), CONTENT()] }, // legacy, dirty (pre-#827, no marker): kept
    "page.h": { noStores: true }, // legacy, unreadable: kept
    "excalidraw-lib": {}, // not a copy: never opened, never deleted
  });

  it("retries pending names, deletes clean copies that are not mine, keeps mine and every dirty or unreadable one", async () => {
    const idb = fakeCopyIdb({
      ...shared(),
      "page.x.uu2": { marker: 1 }, // pending (its owner said "Sign out anyway"): deleted although dirty
      "page.y.uu1": { marker: 1 }, // pending and mine (I signed out, then back in): deleted
      "page.z.uu3": { marker: 0, delete: "error" }, // pending, delete fails: stays pending
    });
    const storage = memoryStorage({
      [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.x.uu2", "page.y.uu1", "page.z.uu3", "page.gone.uu2", "excalidraw-lib"]),
    });
    await sweepCollabCopiesAtBoot("u1", { idb, storage });
    expect([...idb.dbs.keys()].sort()).toEqual([
      "excalidraw-lib", "page.a.uu1", "page.b.uu1", "page.b.uu2", "page.d.uu3", "page.g", "page.h", "page.z.uu3",
    ]);
    expect(pendingList(storage)).toEqual(["page.z.uu3"]);
    expect(idb.opened).not.toContain("excalidraw-lib");
    expect(idb.opened).not.toContain("page.a.uu1"); // my own copies are not this sweep's to read
    expect(idb.opened).not.toContain("page.b.uu1");
    expect(idb.created).toEqual([]);
  });

  it("without indexedDB.databases(): only the pending names are deleted, and nothing is opened", async () => {
    const idb = fakeCopyIdb({ ...shared(), "page.x.uu2": { marker: 1 } }, { listing: "absent" });
    const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.x.uu2"]) });
    await sweepCollabCopiesAtBoot("u1", { idb, storage });
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual(["delete:page.x.uu2"]);
    expect(idb.opened).toEqual([]);
    expect(storage.data.has(COLLAB_PURGE_STORAGE_KEY)).toBe(false);
  });

  it("no IndexedDB at all: nothing to do", async () => {
    await expect(sweepCollabCopiesAtBoot("u1", { idb: null, storage: memoryStorage() })).resolves.toBeUndefined();
  });
});

describe("useCollabCopyBootSweep (#867)", () => {
  beforeEach(() => {
    window.localStorage.removeItem(COLLAB_PURGE_STORAGE_KEY);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("false until the sweep for this user finished; a new user starts over; no user is never swept", async () => {
    const idb = fakeCopyIdb({ "page.a.uu2": { marker: 0 } });
    vi.stubGlobal("indexedDB", idb);
    const hook = renderHook(({ id }: { id?: string }) => useCollabCopyBootSweep(id), { initialProps: { id: undefined } });
    expect(hook.result.current).toBe(false);
    hook.rerender({ id: "u1" });
    expect(hook.result.current).toBe(false);
    await act(async () => {});
    await vi.waitFor(() => expect(hook.result.current).toBe(true));
    expect(idb.dbs.has("page.a.uu2")).toBe(false); // swept before it said true
    hook.rerender({ id: "u2" });
    expect(hook.result.current).toBe(false);
    await vi.waitFor(() => expect(hook.result.current).toBe(true));
  });

  it("a sweep that never finishes holds the tree back for BOOT_SWEEP_WAIT_MS at most", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(COLLAB_PURGE_STORAGE_KEY, JSON.stringify(["page.a.uu2"]));
    vi.stubGlobal("indexedDB", fakeCopyIdb({ "page.a.uu2": { delete: "hang" } }, { listing: "hang" }));
    const hook = renderHook(() => useCollabCopyBootSweep("u1"));
    await act(() => vi.advanceTimersByTimeAsync(BOOT_SWEEP_WAIT_MS - 1));
    expect(hook.result.current).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(hook.result.current).toBe(true);
  });
});

describe("confirmCollabSignOut (#867)", () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    options?.count === undefined ? key : `${key}:${options.count}`;
  const props = () => modal.open.mock.calls.at(-1)![0];

  it("'Sign out anyway' resolves true even though Mantine also calls onClose after it", async () => {
    const answer = confirmCollabSignOut(2, t);
    const p = props();
    expect(p.labels).toEqual({ confirm: "Sign out anyway", cancel: "Stay signed in" });
    expect(p.children.props.children).toBe("{{count}} pages have unsaved changes in this browser:2");
    p.onConfirm();
    p.onClose();
    await expect(answer).resolves.toBe(true);
  });

  it.each(["onCancel", "onClose"] as const)("%s resolves false", async (how) => {
    const answer = confirmCollabSignOut(1, t);
    props()[how]();
    await expect(answer).resolves.toBe(false);
  });

  it("cannot count: says changes may be lost", () => {
    void confirmCollabSignOut(null, t);
    expect(props().children.props.children).toMatch(/could not check for unsaved changes/);
  });
});
