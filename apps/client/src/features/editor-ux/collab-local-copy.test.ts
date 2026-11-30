import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import * as Y from "yjs";
import {
  BOOT_SWEEP_WAIT_MS,
  claimCollabLocalCopy,
  clearLocalCollabCopy,
  COLLAB_LEGACY_SEEN_STORAGE_KEY,
  COLLAB_PURGE_STORAGE_KEY,
  LEGACY_COPY_DELETE_GRACE_MS,
  SIGN_OUT_DELETE_WAIT_MS,
  deleteCollabCopy,
  isStoredCollabCopyDirty,
  listCollabLocalCopies,
  prepareCollabSignOut,
  readCollabPurgeList,
  readStoredCollabCopyState,
  sweepCollabCopiesAtBoot,
} from "./collab-local-copy";
import { confirmCollabSignOut } from "./collab-sign-out-confirm";
import { useCollabCopyBootSweep } from "./use-collab-copy-boot-sweep";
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
  it("readStoredCollabCopyState: dirty, clean, or unknown for anything it could not read (UX1)", async () => {
    vi.useFakeTimers();
    try {
      const idb = fakeCopyIdb({
        "page.a.uu1": { marker: 1 },
        "page.b.uu1": { marker: 0 },
        "page.c.uu1": { open: "error" },
        "page.d.uu1": { noStores: true },
        "page.e.uu1": { open: "hang" },
      });
      expect(await readStoredCollabCopyState("page.a.uu1", idb)).toBe("dirty");
      expect(await readStoredCollabCopyState("page.b.uu1", idb)).toBe("clean");
      expect(await readStoredCollabCopyState("page.c.uu1", idb)).toBe("unknown");
      expect(await readStoredCollabCopyState("page.d.uu1", idb)).toBe("unknown");
      expect(await readStoredCollabCopyState("page.gone.uu1", idb)).toBe("unknown");
      expect(await readStoredCollabCopyState("page.a.uu1", null)).toBe("unknown");
      const hung = readStoredCollabCopyState("page.e.uu1", idb);
      await vi.advanceTimersByTimeAsync(COPY_REPLAY_WAIT_MS);
      expect(await hung).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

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

  it("counts this user's unsaved copies (never another user's or a legacy one) and asks", async () => {
    const idb = fakeCopyIdb({
      "page.a.uu1": { marker: 1 },
      "page.b.uu1": { updates: [EMPTY(), CONTENT()] }, // no marker, content: dirty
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

  it.each([
    ["an error", { open: "error" as const }],
    ["no answer within the wait", { open: "hang" as const }],
  ])("a copy whose read is %s is never counted as unsaved: the question says it could not check (UX1)", async (_n, broken) => {
    vi.useFakeTimers();
    try {
      const idb = fakeCopyIdb({ "page.a.uu1": { marker: 1 }, "page.b.uu1": broken, "page.f.uu1": { marker: 0 } });
      const confirm = vi.fn(async () => true);
      const prepared = prepareCollabSignOut("u1", confirm, { idb, storage: memoryStorage() });
      await vi.advanceTimersByTimeAsync(COPY_REPLAY_WAIT_MS);
      const purge = await prepared;
      expect(confirm).toHaveBeenCalledWith(null);
      expect([...purge!.names].sort()).toEqual(["page.a.uu1", "page.b.uu1", "page.f.uu1"]);
    } finally {
      vi.useRealTimers();
    }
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
    "page.e": { marker: 0 }, // legacy, clean: deleted once it is past the grace
    "page.f.e2": { marker: 0 }, // legacy, clean: deleted once it is past the grace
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
    // a browser that has listed its legacy copies for longer than the grace already
    const long = Date.now() - LEGACY_COPY_DELETE_GRACE_MS;
    storage.setItem(COLLAB_LEGACY_SEEN_STORAGE_KEY, JSON.stringify({ "page.e": long, "page.f.e2": long, "page.g": long, "page.h": long }));
    await sweepCollabCopiesAtBoot("u1", { idb, storage }).done;
    expect([...idb.dbs.keys()].sort()).toEqual([
      "excalidraw-lib", "page.a.uu1", "page.b.uu1", "page.b.uu2", "page.d.uu3", "page.g", "page.h", "page.z.uu3",
    ]);
    expect(Object.keys(JSON.parse(storage.getItem(COLLAB_LEGACY_SEEN_STORAGE_KEY)!)).sort()).toEqual(["page.g", "page.h"]);
    expect(pendingList(storage)).toEqual(["page.z.uu3"]);
    expect(idb.opened).not.toContain("excalidraw-lib");
    expect(idb.opened).not.toContain("page.a.uu1"); // my own copies are not this sweep's to read
    expect(idb.opened).not.toContain("page.b.uu1");
    expect(idb.created).toEqual([]);
  });

  it("without indexedDB.databases(): only the pending names are deleted, and nothing is opened", async () => {
    const idb = fakeCopyIdb({ ...shared(), "page.x.uu2": { marker: 1 } }, { listing: "absent" });
    const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.x.uu2"]) });
    await sweepCollabCopiesAtBoot("u1", { idb, storage }).done;
    expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual(["delete:page.x.uu2"]);
    expect(idb.opened).toEqual([]);
    expect(storage.data.has(COLLAB_PURGE_STORAGE_KEY)).toBe(false);
  });

  it("no IndexedDB at all: nothing to do", async () => {
    const sweep = sweepCollabCopiesAtBoot("u1", { idb: null, storage: memoryStorage() });
    await expect(sweep.ready).resolves.toBeUndefined();
    await expect(sweep.done).resolves.toBeUndefined();
  });

  it("C1: a clean legacy copy is kept until LEGACY_COPY_DELETE_GRACE_MS after this browser first listed it", async () => {
    let now = 1_000_000_000_000;
    const idb = fakeCopyIdb({ "page.e": { marker: 0 }, "page.g": { updates: [EMPTY(), CONTENT()] }, "page.a.uu2": { marker: 0 } });
    const storage = memoryStorage();
    const sweep = () => sweepCollabCopiesAtBoot("u1", { idb, storage, now: () => now }).done;
    await sweep(); // first sight: recorded, kept (a pre-#867 tab may still hold it open)
    expect(idb.dbs.has("page.e")).toBe(true);
    expect(idb.dbs.has("page.a.uu2")).toBe(false); // another user's clean copy: no grace
    expect(JSON.parse(storage.getItem(COLLAB_LEGACY_SEEN_STORAGE_KEY)!)).toEqual({ "page.e": now, "page.g": now });
    expect(idb.opened).not.toContain("page.e"); // not even read inside the grace
    now += LEGACY_COPY_DELETE_GRACE_MS - 1;
    await sweep();
    expect(idb.dbs.has("page.e")).toBe(true);
    now += 1;
    await sweep(); // past the grace: clean, deleted; dirty kept; the record follows what is on disk
    expect(idb.dbs.has("page.e")).toBe(false);
    expect(idb.dbs.has("page.g")).toBe(true);
    expect(Object.keys(JSON.parse(storage.getItem(COLLAB_LEGACY_SEEN_STORAGE_KEY)!))).toEqual(["page.g"]);
  });

  it("C1: a legacy copy that appears later (a rollback's bundle wrote it) gets its own grace", async () => {
    const now = 1_000_000_000_000;
    const storage = memoryStorage({ [COLLAB_LEGACY_SEEN_STORAGE_KEY]: JSON.stringify({ "page.old": now - 2 * LEGACY_COPY_DELETE_GRACE_MS }) });
    const idb = fakeCopyIdb({ "page.new": { marker: 0 } }); // page.old is gone; page.new is new
    await sweepCollabCopiesAtBoot("u1", { idb, storage, now: () => now }).done;
    expect(idb.dbs.has("page.new")).toBe(true);
    expect(JSON.parse(storage.getItem(COLLAB_LEGACY_SEEN_STORAGE_KEY)!)).toEqual({ "page.new": now });
  });

  it("PERF1: `ready` waits only for the pending names; the cleanup of other copies goes on behind it", async () => {
    const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.p.uu1"]) });
    const idb = fakeCopyIdb({ "page.p.uu1": { marker: 1 }, "page.a.uu2": { open: "hang" } });
    const sweep = sweepCollabCopiesAtBoot("u1", { idb, storage });
    await sweep.ready;
    expect(idb.dbs.has("page.p.uu1")).toBe(false);
    let done = false;
    void sweep.done.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false); // the other user's copy is still being read: the editor did not wait for it
  });
});

describe("claimCollabLocalCopy (#867, PR 972 review C2)", () => {
  it("takes the name the editor opens off the pending list (and only it), and returns it", () => {
    const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.a.uu1", "page.b.uu1"]) });
    expect(claimCollabLocalCopy("page.a.uu1", storage)).toBe("page.a.uu1");
    expect(pendingList(storage)).toEqual(["page.b.uu1"]);
    expect(claimCollabLocalCopy("page.z.uu1", storage)).toBe("page.z.uu1"); // not pending: nothing changes
    expect(pendingList(storage)).toEqual(["page.b.uu1"]);
    expect(claimCollabLocalCopy("page.b.uu1", null)).toBe("page.b.uu1"); // no storage: never throws
  });

  it("a pending own copy whose delete outlasts the boot gate, once the editor opened it, is never deleted by a later sweep", async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage({ [COLLAB_PURGE_STORAGE_KEY]: JSON.stringify(["page.a.uu1"]) });
      const idb = fakeCopyIdb({ "page.a.uu1": { marker: 0, delete: "hang" } });
      void sweepCollabCopiesAtBoot("u1", { idb, storage }).ready; // its retry never confirms
      await vi.advanceTimersByTimeAsync(BOOT_SWEEP_WAIT_MS); // the gate opens anyway
      claimCollabLocalCopy("page.a.uu1", storage); // the editor opens its copy
      idb.log.length = 0;
      void sweepCollabCopiesAtBoot("u1", { idb, storage }).done; // the next tab's boot
      await vi.advanceTimersByTimeAsync(SIGN_OUT_DELETE_WAIT_MS * 2);
      expect(idb.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("useCollabCopyBootSweep (#867)", () => {
  beforeEach(() => {
    window.localStorage.removeItem(COLLAB_PURGE_STORAGE_KEY);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("false until the sweep for this user retried the pending names; a new user starts over; no user is never swept", async () => {
    window.localStorage.setItem(COLLAB_PURGE_STORAGE_KEY, JSON.stringify(["page.p.uu1"]));
    const idb = fakeCopyIdb({ "page.a.uu2": { marker: 0 }, "page.p.uu1": { marker: 1 } });
    vi.stubGlobal("indexedDB", idb);
    const hook = renderHook(({ id }: { id?: string }) => useCollabCopyBootSweep(id), { initialProps: { id: undefined } });
    expect(hook.result.current).toBe(false);
    hook.rerender({ id: "u1" });
    expect(hook.result.current).toBe(false);
    await act(async () => {});
    await vi.waitFor(() => expect(hook.result.current).toBe(true));
    expect(idb.dbs.has("page.p.uu1")).toBe(false); // the pending name was retried before it said true
    await vi.waitFor(() => expect(idb.dbs.has("page.a.uu2")).toBe(false)); // the rest follows in the background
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

  it("PERF1: a cleanup that never finishes (a listing that hangs) does not hold the tree back at all", async () => {
    vi.stubGlobal("indexedDB", fakeCopyIdb({ "page.a.uu2": { marker: 0 } }, { listing: "hang" }));
    const hook = renderHook(() => useCollabCopyBootSweep("u1"));
    await vi.waitFor(() => expect(hook.result.current).toBe(true), { timeout: BOOT_SWEEP_WAIT_MS / 3 });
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

  it("cannot count: says changes may be lost, under a title that does not claim there are any (UX3)", () => {
    void confirmCollabSignOut(null, t);
    expect(props().children.props.children).toMatch(/could not check for unsaved changes/);
    expect(props().title).toBe("Sign out?");
    void confirmCollabSignOut(3, t);
    expect(props().title).toBe("Sign out with unsaved changes?");
  });

  it("only the two buttons answer it: no Escape, no click outside, no close button (SEC3)", () => {
    void confirmCollabSignOut(1, t);
    expect(props()).toMatchObject({ closeOnEscape: false, closeOnClickOutside: false, withCloseButton: false });
  });
});
