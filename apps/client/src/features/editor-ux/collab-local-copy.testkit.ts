// cccvu/wiki-v2#867 — a fake IDBFactory for the local-copy tests: just the slice collab-local-copy.ts uses
// (`databases`, `open` of an existing database, read-only `custom.get` and `updates.openCursor`, `deleteDatabase`).
// Every request answers on a microtask, like a real one answers on a later task.
import { COLLAB_UNSYNCED_KEY } from "./collab-epoch";

export interface FakeCopy {
  /** `ccc-unsynced` in the custom store; absent = no marker. */
  marker?: unknown;
  /** The `updates` store's values (y-indexeddb stores the empty update [0,0] first). */
  updates?: Uint8Array[];
  /** No `custom`/`updates` stores (a database something else created). */
  noStores?: boolean;
  /** How an open of this database answers. */
  open?: "ok" | "error" | "hang";
  /** How a delete of this database answers. */
  delete?: "success" | "error" | "blocked" | "blocked-then-success" | "hang" | "throw";
}

export const EMPTY = () => new Uint8Array([0, 0]);
export const CONTENT = () => new Uint8Array([1, 1, 7, 0, 4, 1, 1, 116, 1, 120, 0]);

export function fakeCopyIdb(
  copies: Record<string, FakeCopy>,
  { listing = "ok" }: { listing?: "ok" | "absent" | "error" | "hang" } = {},
) {
  const dbs = new Map(Object.entries(copies));
  const log: string[] = [];
  const opened: string[] = [];
  const created: string[] = [];
  let openConnections = 0;
  const later = (fn: () => void) => queueMicrotask(fn);

  const request = <T>() => {
    const req = {
      result: undefined as T | undefined,
      error: null as unknown,
      transaction: null as unknown,
      onsuccess: null as null | (() => void),
      onerror: null as null | (() => void),
      onblocked: null as null | (() => void),
      onupgradeneeded: null as null | (() => void),
    };
    return req;
  };

  const makeDb = (name: string, copy: FakeCopy) => {
    openConnections += 1;
    const store = (storeName: string) => ({
      get(key: string) {
        const req = request<unknown>();
        later(() => {
          req.result = key === COLLAB_UNSYNCED_KEY ? copy.marker : undefined;
          req.onsuccess?.();
        });
        return req;
      },
      openCursor() {
        const req = request<unknown>();
        const values = storeName === "updates" ? (copy.updates ?? []) : [];
        let i = 0;
        const step = () =>
          later(() => {
            req.result =
              i < values.length
                ? {
                    value: values[i],
                    continue() {
                      i += 1;
                      step();
                    },
                  }
                : null;
            req.onsuccess?.();
          });
        step();
        return req;
      },
    });
    let closed = false;
    return {
      name,
      onversionchange: null as null | (() => void),
      objectStoreNames: { contains: (s: string) => !copy.noStores && (s === "custom" || s === "updates") },
      transaction(stores: string[]) {
        if (copy.noStores) throw new DOMException("NotFoundError", "NotFoundError");
        for (const s of stores) if (s !== "custom" && s !== "updates") throw new Error("no store " + s);
        return { objectStore: (s: string) => store(s) };
      },
      close() {
        if (!closed) openConnections -= 1;
        closed = true;
      },
    };
  };

  const idb = {
    log,
    opened,
    created,
    dbs,
    connections: () => openConnections,
    open(name: string) {
      log.push(`open:${name}`);
      opened.push(name);
      const req = request<unknown>();
      const copy = dbs.get(name);
      if (copy?.open === "hang") return req as unknown as IDBOpenDBRequest;
      later(() => {
        if (!copy) {
          // A real open of a missing name creates it unless the upgrade is aborted.
          let aborted = false;
          req.transaction = { abort: () => (aborted = true) };
          req.onupgradeneeded?.();
          if (!aborted) created.push(name);
          req.error = new DOMException("AbortError", "AbortError");
          req.onerror?.();
          return;
        }
        if (copy.open === "error") {
          req.error = new Error("open failed");
          req.onerror?.();
          return;
        }
        req.result = makeDb(name, copy);
        req.onsuccess?.();
      });
      return req as unknown as IDBOpenDBRequest;
    },
    deleteDatabase(name: string) {
      log.push(`delete:${name}`);
      const outcome = dbs.get(name)?.delete ?? "success";
      if (outcome === "throw") throw new Error("SecurityError");
      const req = request<unknown>();
      later(() => {
        if (outcome === "success") {
          dbs.delete(name);
          req.onsuccess?.();
        } else if (outcome === "error") {
          req.onerror?.();
        } else if (outcome === "blocked") {
          req.onblocked?.();
        } else if (outcome === "blocked-then-success") {
          req.onblocked?.();
          later(() => {
            dbs.delete(name);
            req.onsuccess?.();
          });
        }
        // "hang": never answers
      });
      return req as unknown as IDBOpenDBRequest;
    },
    ...(listing === "absent"
      ? {}
      : {
          databases: () => {
            log.push("databases");
            if (listing === "error") return Promise.reject(new Error("no listing"));
            if (listing === "hang") return new Promise<IDBDatabaseInfo[]>(() => undefined);
            return Promise.resolve([...dbs.keys()].map((name) => ({ name, version: 1 })));
          },
        }),
  };
  return idb;
}

/** An in-memory localStorage. */
export function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}
