// cccvu/wiki-v2#867 (PR 972 review ARCH1/T4) — the at-rest reader (collab-local-copy.ts) against copies the REAL
// y-indexeddb 9.0.12 wrote, with the marker the real `trackCollabCopy` keeps. collab-local-copy.test.ts runs the same
// rules over a hand-written fake whose layout (the `custom`/`updates` stores, the raw marker, the empty first update
// [0, 0]) is an assumption; here nothing is assumed: if a y-indexeddb bump changes how a copy is stored, these go red
// instead of every copy silently reading as dirty (every sign-out warning, the boot cleanup deleting nothing). The
// version pin and the re-validate steps live in collab-copy-health.test.ts ("#847 bump tripwire").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import { trackCollabCopy, type CollabCopyProvider } from "./collab-epoch";
import {
  deleteCollabCopy,
  listCollabLocalCopies,
  readStoredCollabCopyState,
  sweepCollabCopiesAtBoot,
} from "./collab-local-copy";
import { memoryStorage } from "./collab-local-copy.testkit";
import { miniIndexedDb, miniKeyRange } from "./mini-idb.testkit";

type MiniIdb = ReturnType<typeof miniIndexedDb>;
let idb: MiniIdb;

beforeEach(() => {
  idb = miniIndexedDb();
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("IDBKeyRange", miniKeyRange);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The provider slice trackCollabCopy listens to; `acked()` is "the server applied every frame". */
function fakeProvider() {
  const fns = new Set<(e: { number?: number }) => void>();
  const provider: CollabCopyProvider = {
    on: (_e, fn) => void fns.add(fn),
    off: (_e, fn) => void fns.delete(fn),
  };
  return { provider, acked: () => fns.forEach((fn) => fn({ number: 0 })) };
}

/** Open `name` with the real y-indexeddb, run `use`, then close it as an unmounting editor does. */
async function withCopy(name: string, body: (doc: Y.Doc, local: IndexeddbPersistence) => Promise<void> | void) {
  const doc = new Y.Doc();
  const local = new IndexeddbPersistence(name, doc);
  await local.whenSynced;
  await body(doc, local);
  await local.destroy();
}

const state = (name: string) => readStoredCollabCopyState(name, idb as never);

describe("the at-rest reader on copies the real y-indexeddb wrote (#867)", () => {
  it("a copy opened and left untouched reads clean (y-indexeddb's first stored update is the empty one)", async () => {
    await withCopy("page.a.uu1", () => undefined);
    expect(idb.dbs.has("page.a.uu1")).toBe(true); // anti-vacuity: the real library created and stored it
    expect(await state("page.a.uu1")).toBe("clean");
  });

  it("an edit the server has not acknowledged reads dirty (trackCollabCopy's marker 1)", async () => {
    const { provider } = fakeProvider();
    await withCopy("page.a.uu1", async (doc, local) => {
      const tracker = trackCollabCopy(local, provider);
      doc.getText("t").insert(0, "typed offline");
      expect(await tracker.isDirty()).toBe(true); // the marker write has landed
      tracker.destroy();
    });
    expect(await state("page.a.uu1")).toBe("dirty");
  });

  it("once the server acknowledged every frame the copy reads clean (marker 0), though it holds content", async () => {
    const { provider, acked } = fakeProvider();
    await withCopy("page.a.uu1", async (doc, local) => {
      const tracker = trackCollabCopy(local, provider);
      doc.getText("t").insert(0, "typed online");
      acked();
      expect(await tracker.isDirty()).toBe(false);
      tracker.destroy();
    });
    expect(await state("page.a.uu1")).toBe("clean");
  });

  it("a copy with content and no marker (written before #827 kept one) reads dirty", async () => {
    await withCopy("page.a.uu1", (doc) => {
      doc.getText("t").insert(0, "old bundle");
    });
    expect(await state("page.a.uu1")).toBe("dirty");
  });

  it("the reader never creates a database, and lists, reads and deletes only real copies", async () => {
    await withCopy("page.a.uu1", () => undefined);
    await withCopy("excalidraw-lib", () => undefined);
    expect(await state("page.gone.uu1")).toBe("unknown");
    expect(idb.dbs.has("page.gone.uu1")).toBe(false);
    expect(await listCollabLocalCopies(idb as never)).toEqual(["page.a.uu1"]);
    expect(await deleteCollabCopy("page.a.uu1", idb as never)).toBe(true);
    expect(await listCollabLocalCopies(idb as never)).toEqual([]);
  });

  it("the boot sweep deletes another user's clean copy and keeps their unsaved one, both written for real", async () => {
    const { provider } = fakeProvider();
    await withCopy("page.a.uu2", () => undefined);
    await withCopy("page.b.uu2", async (doc, local) => {
      const tracker = trackCollabCopy(local, provider);
      doc.getText("t").insert(0, "walked away");
      await tracker.isDirty();
      tracker.destroy();
    });
    await sweepCollabCopiesAtBoot("u1", { idb: idb as never, storage: memoryStorage() }).done;
    expect([...idb.dbs.keys()]).toEqual(["page.b.uu2"]);
  });
});
