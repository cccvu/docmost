// cccvu/wiki-v2#867 (PR 972 review ARCH1/T4) — a small, generic in-memory IndexedDB for tests that run the REAL
// y-indexeddb (through lib0/indexeddb) and the at-rest reader (collab-local-copy.ts) on the same databases. It models
// only what those two call: IDBFactory.open / deleteDatabase / databases, object stores with keys or autoIncrement,
// get / put / add / delete / count / getAll / openCursor / openKeyCursor over IDBKeyRange bounds, versionchange on a
// delete, and a closed connection refusing new transactions (as a browser does). Every request answers on a later
// macrotask, as the browser does. Not a jest/vitest suite; never shipped (".testkit.ts").

type Key = number | string;
type Range = { lower?: Key; lowerOpen?: boolean; upper?: Key; upperOpen?: boolean } | null | undefined;
type Listener = ((event: { target: MiniRequest }) => void) | null;

interface MiniRequest {
  result?: unknown;
  error?: unknown;
  transaction?: { abort(): void } | null;
  onsuccess: Listener;
  onerror: Listener;
  onblocked?: Listener;
  onupgradeneeded?: Listener;
}

interface Store {
  autoIncrement: boolean;
  next: number;
  records: Map<Key, unknown>;
}

interface Database {
  version: number;
  stores: Map<string, Store>;
  connections: Set<Connection>;
}

interface Connection {
  closed: boolean;
  onversionchange: (() => void) | null;
}

const later = (fn: () => void) => setTimeout(fn, 0);
const cmp = (a: Key, b: Key) => (a < b ? -1 : a > b ? 1 : 0);
const inRange = (key: Key, range: Range | Key) => {
  if (range === null || range === undefined) return true;
  if (typeof range !== "object") return cmp(key, range) === 0;
  const { lower, upper, lowerOpen, upperOpen } = range;
  if (lower !== undefined && (lowerOpen ? cmp(key, lower) <= 0 : cmp(key, lower) < 0)) return false;
  if (upper !== undefined && (upperOpen ? cmp(key, upper) >= 0 : cmp(key, upper) > 0)) return false;
  return true;
};

function request(): MiniRequest {
  return { onsuccess: null, onerror: null };
}

function answer(compute: () => unknown): MiniRequest {
  const req = request();
  later(() => {
    try {
      req.result = compute();
      req.onsuccess?.({ target: req });
    } catch (e) {
      req.error = e;
      req.onerror?.({ target: req });
    }
  });
  return req;
}

export const miniKeyRange = {
  lowerBound: (lower: Key, lowerOpen = false) => ({ lower, lowerOpen }),
  upperBound: (upper: Key, upperOpen = false) => ({ upper, upperOpen }),
  bound: (lower: Key, upper: Key, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }),
};

export function miniIndexedDb() {
  const dbs = new Map<string, Database>();

  const storeApi = (db: Database, name: string) => {
    const store = db.stores.get(name);
    if (!store) throw new DOMException(`no store ${name}`, "NotFoundError");
    const keys = (range: Range | Key, direction = "next") => {
      const ks = [...store.records.keys()].filter((k) => inRange(k, range)).sort(cmp);
      return direction === "prev" ? ks.reverse() : ks;
    };
    const cursor = (range: Range | Key, direction: string | undefined, withValue: boolean) => {
      const req = request();
      const order = keys(range, direction);
      let i = 0;
      const step = () =>
        later(() => {
          const key = order[i++];
          req.result =
            key === undefined
              ? null
              : { key, value: withValue ? store.records.get(key) : undefined, continue: step };
          req.onsuccess?.({ target: req });
        });
      step();
      return req;
    };
    return {
      get: (key: Key) => answer(() => store.records.get(key)),
      put: (value: unknown, key: Key) => answer(() => (store.records.set(key, value), key)),
      add: (value: unknown, key?: Key) =>
        answer(() => {
          const k = key ?? (store.autoIncrement ? ++store.next : undefined);
          if (k === undefined) throw new DOMException("no key", "DataError");
          if (store.records.has(k)) throw new DOMException("exists", "ConstraintError");
          store.records.set(k, value);
          return k;
        }),
      delete: (range: Range | Key) =>
        answer(() => {
          for (const k of keys(range)) store.records.delete(k);
          return undefined;
        }),
      count: (range?: Range | Key) => answer(() => keys(range).length),
      getAll: (range?: Range | Key, limit?: number) =>
        answer(() => keys(range).slice(0, limit ?? undefined).map((k) => store.records.get(k))),
      openCursor: (range?: Range | Key, direction?: string) => cursor(range, direction, true),
      openKeyCursor: (range?: Range | Key, direction?: string) => cursor(range, direction, false),
    };
  };

  const handle = (name: string, db: Database) => {
    const conn: Connection = { closed: false, onversionchange: null };
    db.connections.add(conn);
    const h = {
      name,
      get version() {
        return db.version;
      },
      objectStoreNames: { contains: (s: string) => db.stores.has(s) },
      createObjectStore(store: string, opts: { autoIncrement?: boolean } = {}) {
        db.stores.set(store, { autoIncrement: !!opts.autoIncrement, next: 0, records: new Map() });
        return storeApi(db, store);
      },
      transaction(stores: string | string[]) {
        if (conn.closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
        for (const s of [stores].flat()) if (!db.stores.has(s)) throw new DOMException(`no store ${s}`, "NotFoundError");
        return { objectStore: (s: string) => storeApi(db, s) };
      },
      close() {
        conn.closed = true;
        db.connections.delete(conn);
      },
      set onversionchange(fn: (() => void) | null) {
        conn.onversionchange = fn;
      },
      get onversionchange() {
        return conn.onversionchange;
      },
    };
    return h;
  };

  return {
    dbs,
    open(name: string) {
      const req = request();
      later(() => {
        let db = dbs.get(name);
        if (!db) {
          db = { version: 1, stores: new Map(), connections: new Set() };
          dbs.set(name, db);
          let aborted = false;
          req.transaction = { abort: () => (aborted = true) };
          req.result = handle(name, db);
          req.onupgradeneeded?.({ target: req });
          if (aborted) {
            dbs.delete(name); // nothing created
            req.error = new DOMException("aborted", "AbortError");
            req.onerror?.({ target: req });
            return;
          }
          req.onsuccess?.({ target: req });
          return;
        }
        req.result = handle(name, db);
        req.onsuccess?.({ target: req });
      });
      return req;
    },
    deleteDatabase(name: string) {
      const req = request();
      req.onblocked = null;
      later(() => {
        const db = dbs.get(name);
        for (const c of [...(db?.connections ?? [])]) c.onversionchange?.();
        const finish = () => {
          if (db && db.connections.size > 0) return void later(finish); // waits for the holders to close
          dbs.delete(name);
          req.onsuccess?.({ target: req });
        };
        if (db && db.connections.size > 0) req.onblocked?.({ target: req });
        finish();
      });
      return req;
    },
    databases: async () => [...dbs.entries()].map(([name, db]) => ({ name, version: db.version })),
  };
}
