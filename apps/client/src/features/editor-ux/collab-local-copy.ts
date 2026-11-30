import {
  COLLAB_UNSYNCED_KEY,
  COPY_REPLAY_WAIT_MS,
  parseCollabLocalCopyName,
  settlesWithin,
} from "./collab-epoch";

/**
 * CCC fork addition (cccvu/wiki-v2#781) — the "Discard this browser's copy" action of the refusal notice
 * (`collab-refusal-notice.tsx`). Wired by page-editor.tsx (seam 169).
 *
 * Clear this page's local Yjs copy and resolve only once the database is gone. `clearData()` starts the delete
 * without waiting for it, and the delete waits behind any other tab that holds the database open; a reload in
 * that state hangs the new page's own open behind it. So confirm with a second delete (queued after the first,
 * so its success means both completed), and treat `blocked` as a failure the user can fix by closing those tabs.
 */
export async function clearLocalCollabCopy(
  local: { name: string; clearData(): Promise<void> } | undefined,
  idb: Pick<IDBFactory, "deleteDatabase"> = indexedDB,
): Promise<void> {
  if (!local) throw new Error("no local copy");
  await local.clearData();
  await new Promise<void>((resolve, reject) => {
    const request = idb.deleteDatabase(local.name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(new Error("delete failed"));
    request.onblocked = () => reject(new Error("delete blocked"));
  });
}

/*
 * CCC fork addition (cccvu/wiki-v2#867) — this browser's local copies at rest: sign-out and the boot sweep.
 *
 * Copies are owner-scoped (`collabLocalCopyName`, collab-epoch.ts), so no editor ever opens another user's copy
 * whatever happens here; this only keeps copies from staying on disk longer than they must:
 *   - sign-out (use-auth.ts, seam §28) counts the signed-in user's unsaved copies and asks before deleting them
 *     ("Stay signed in" revokes nothing), writes the names to `ccc:collab-purge` BEFORE the revoke, and deletes them
 *     after it with a bounded wait. A failed native logout withdraws the names and deletes nothing;
 *   - every boot (user-provider.tsx) retries the pending names before the signed-in tree mounts (bounded), then, in
 *     the background, deletes every CLEAN copy that is not the signed-in user's: another user's, or a legacy one (no
 *     owner segment, written before #867) once it has been on this browser for LEGACY_COPY_DELETE_GRACE_MS (a
 *     pre-#867 tab may still hold it open, and deleting an open copy wedges that tab's editor). Another user's dirty
 *     copy is kept for that user's next sign-in (the walk-away case), and a dirty or unreadable legacy copy is kept
 *     too: nobody can recover it in the wiki, but deleting it would lose it;
 *   - an editor that opens one of its user's copies takes it off the pending list first (`claimCollabLocalCopy`), so
 *     no later sweep deletes a copy an editor holds open; this load's boot retry already queued its delete ahead of
 *     that open, so a copy a sign-out chose to delete still reopens empty.
 * Only listed names are ever opened (opening a missing name creates an empty database y-indexeddb cannot use), and
 * a read open never creates one either. Dirty follows `trackCollabCopy.isDirty` at rest: marker 1 is dirty; any other
 * stored marker is clean; no marker is dirty when the copy holds content; anything unreadable is dirty.
 * Residual: a browser without `indexedDB.databases()` (Firefox before 126) cannot list copies, so sign-out cannot count
 * them (it warns that changes may be lost) and deletion at rest covers the pending names only.
 */

/** localStorage: the copy names a sign-out decided to delete and that are not confirmed gone yet. */
export const COLLAB_PURGE_STORAGE_KEY = "ccc:collab-purge";
/** How long a sign-out waits, after the revoke, for its deletes. */
export const SIGN_OUT_DELETE_WAIT_MS = 2_000;
/** How long the boot sweep may hold the signed-in tree back. */
export const BOOT_SWEEP_WAIT_MS = 1_500;
/** Pending names kept at most (the oldest go first). */
const PURGE_LIST_MAX = 1_000;
/** localStorage: when this browser first listed each legacy copy (wall-clock ms), for the delete grace. */
export const COLLAB_LEGACY_SEEN_STORAGE_KEY = "ccc:collab-legacy-seen";
/**
 * A clean legacy copy is deleted only once this browser has listed it for this long. A tab still running a pre-#867
 * bundle opens copies by their legacy names, and deleting a copy it holds open closes its database under it: its
 * next edit throws inside the document's update event and never reaches the server (PR 972 review C1). A week
 * outlasts any such tab in practice; a copy written by a rolled-back bundle gets its own week from first sight.
 */
export const LEGACY_COPY_DELETE_GRACE_MS = 7 * 24 * 60 * 60 * 1_000;
/** How many copies the background cleanup opens or deletes at a time. */
const CLEANUP_CONCURRENCY = 4;

/** `Y.encodeStateAsUpdate(new Y.Doc())`: what y-indexeddb stores first for a copy with nothing in it. */
const EMPTY_UPDATE = [0, 0] as const;

export type CollabCopyIdb = Pick<IDBFactory, "open" | "deleteDatabase"> &
  Partial<Pick<IDBFactory, "databases">>;
type PurgeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultIdb(): CollabCopyIdb | null {
  try {
    return typeof indexedDB === "undefined" ? null : indexedDB;
  } catch {
    return null;
  }
}

function defaultStorage(): PurgeStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Every local copy name (owned or legacy) this browser lists; null when it cannot list them. Never throws. */
export async function listCollabLocalCopies(
  idb: CollabCopyIdb | null = defaultIdb(),
  timeoutMs = COPY_REPLAY_WAIT_MS,
): Promise<string[] | null> {
  if (!idb) return [];
  if (typeof idb.databases !== "function") return null;
  try {
    let listed: IDBDatabaseInfo[] | undefined;
    const ok = await settlesWithin(
      Promise.resolve(idb.databases()).then((d) => (listed = d)),
      timeoutMs,
    );
    if (!ok || !Array.isArray(listed)) return null;
    return listed
      .map((d) => d?.name)
      .filter((name): name is string => parseCollabLocalCopyName(name) !== null);
  } catch {
    return null;
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("idb"));
  });
}

/** Open an EXISTING database; refuses (and never creates) one that is missing. */
function openExisting(idb: CollabCopyIdb, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(name);
    request.onupgradeneeded = () => {
      request.transaction?.abort(); // it did not exist: abort, so nothing is created
      reject(new Error("missing"));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close(); // never hold up a delete (as lib0's openDB does)
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("open"));
    request.onblocked = () => reject(new Error("blocked"));
  });
}

async function readDirty(db: IDBDatabase): Promise<boolean> {
  const tx = db.transaction(["custom", "updates"], "readonly");
  const marker = await requestResult(tx.objectStore("custom").get(COLLAB_UNSYNCED_KEY));
  if (marker === 1) return true;
  if (marker !== undefined) return false;
  // No marker: dirty when any stored update carries content (trackCollabCopy's "replayed").
  return new Promise<boolean>((resolve, reject) => {
    const cursor = tx.objectStore("updates").openCursor();
    cursor.onerror = () => reject(cursor.error ?? new Error("cursor"));
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) return resolve(false);
      const value = at.value as unknown;
      const empty =
        value instanceof Uint8Array &&
        value.length === EMPTY_UPDATE.length &&
        value.every((b, i) => b === EMPTY_UPDATE[i]);
      if (!empty) return resolve(true); // content, or something this rule cannot read: dirty
      at.continue();
    };
  });
}

/** What a LISTED copy holds at rest: `dirty` (a change the server may never have acknowledged), `clean`, or
 *  `unknown` (it could not be read: an error, a missing store or database, or no answer in time). */
export type StoredCollabCopyState = "dirty" | "clean" | "unknown";

/** Read a LISTED copy's state (`trackCollabCopy.isDirty`'s rule at rest). Never throws, never creates a database. */
export async function readStoredCollabCopyState(
  name: string,
  idb: CollabCopyIdb | null = defaultIdb(),
  timeoutMs = COPY_REPLAY_WAIT_MS,
): Promise<StoredCollabCopyState> {
  if (!idb) return "unknown";
  let state: StoredCollabCopyState = "unknown";
  const read = (async () => {
    const db = await openExisting(idb, name);
    try {
      state = (await readDirty(db)) ? "dirty" : "clean";
    } finally {
      db.close();
    }
  })();
  try {
    return (await settlesWithin(read, timeoutMs)) ? state : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Whether a LISTED copy may hold a change the server never acknowledged. Fails dirty: `unknown` is dirty (the boot
 * sweep keeps what it cannot read). Never throws, never creates a database.
 */
export async function isStoredCollabCopyDirty(
  name: string,
  idb: CollabCopyIdb | null = defaultIdb(),
  timeoutMs = COPY_REPLAY_WAIT_MS,
): Promise<boolean> {
  return (await readStoredCollabCopyState(name, idb, timeoutMs)) !== "clean";
}

/**
 * Delete one copy. True once the database is gone; false on an error, a throw, or no success within `timeoutMs`.
 * `blocked` is never awaited as an outcome (lib0 closes y-indexeddb's connections on versionchange, so a blocked
 * delete usually completes moments later; if not, the name stays pending). Never throws.
 */
export function deleteCollabCopy(
  name: string,
  idb: CollabCopyIdb | null = defaultIdb(),
  timeoutMs = SIGN_OUT_DELETE_WAIT_MS,
): Promise<boolean> {
  if (!idb) return Promise.resolve(false);
  let request: IDBOpenDBRequest;
  try {
    request = idb.deleteDatabase(name);
  } catch {
    return Promise.resolve(false);
  }
  const done = new Promise<void>((resolve, reject) => {
    request.onsuccess = () => resolve();
    request.onerror = () => reject(new Error("delete failed"));
  });
  return settlesWithin(done, timeoutMs);
}

/** The pending purge names (only names that parse as local copies). Never throws. */
export function readCollabPurgeList(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): string[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(COLLAB_PURGE_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter(
          (n): n is string => typeof n === "string" && parseCollabLocalCopyName(n) !== null,
        ),
      ),
    ];
  } catch {
    return [];
  }
}

/** Rewrite the pending list: add `add`, drop `drop`. Re-reads first (another tab may have written). Never throws. */
function updateCollabPurgeList(
  storage: PurgeStorage | null,
  add: readonly string[],
  drop: readonly string[],
): void {
  try {
    const gone = new Set(drop);
    const next = [...new Set([...readCollabPurgeList(storage), ...add])]
      .filter((n) => !gone.has(n))
      .slice(-PURGE_LIST_MAX);
    if (next.length === 0) storage?.removeItem(COLLAB_PURGE_STORAGE_KEY);
    else storage?.setItem(COLLAB_PURGE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // best-effort: the boot sweep still deletes every clean copy it can list
  }
}

/** Delete `names` in parallel under one wait; the confirmed ones leave the pending list. */
async function deleteAndForget(
  names: readonly string[],
  idb: CollabCopyIdb | null,
  storage: PurgeStorage | null,
  timeoutMs: number,
): Promise<void> {
  const results = await Promise.all(names.map((n) => deleteCollabCopy(n, idb, timeoutMs)));
  const gone = names.filter((_, i) => results[i]);
  if (gone.length) updateCollabPurgeList(storage, [], gone);
}

export interface CollabCopyDeps {
  idb?: CollabCopyIdb | null;
  storage?: PurgeStorage | null;
}

/** What the sign-out asks about: the number of unsaved copies, or null when this browser cannot count them. */
export type CollabSignOutConfirm = (unsaved: number | null) => Promise<boolean>;

export interface CollabSignOutPurge {
  /** The copies this sign-out deletes (already written to `ccc:collab-purge`). */
  readonly names: readonly string[];
  /** After the revoke: delete them with a bounded wait. Never throws. */
  run(): Promise<void>;
  /** The revoke failed (still signed in): take this sign-out's names back off the pending list; delete nothing. */
  withdraw(): void;
}

/**
 * Before a sign-out revokes anything: count `userId`'s unsaved copies (other tabs' too), ask when there are any or
 * when they cannot be counted (the list, or any one copy, could not be read), and write the copies to delete to the
 * pending list. Null means the user chose to stay signed in. Never throws (a failure counts as "cannot count").
 */
export async function prepareCollabSignOut(
  userId: string | null | undefined,
  confirm: CollabSignOutConfirm,
  { idb = defaultIdb(), storage = defaultStorage() }: CollabCopyDeps = {},
): Promise<CollabSignOutPurge | null> {
  let names: string[] = [];
  let unsaved: number | null = 0;
  try {
    const listed = await listCollabLocalCopies(idb);
    if (listed === null) {
      unsaved = null;
    } else {
      names = listed.filter((n) => {
        const owner = parseCollabLocalCopyName(n)?.owner;
        return !!userId && owner === userId; // legacy and other users' copies: never counted, never deleted here
      });
      // All in parallel, each bounded, so the whole count takes one read's wait at most. A copy that could not be
      // read is never counted as unsaved: any such copy makes the question "could not check" instead (null).
      const states = await Promise.all(names.map((n) => readStoredCollabCopyState(n, idb)));
      unsaved = states.includes("unknown") ? null : states.filter((st) => st === "dirty").length;
    }
  } catch {
    unsaved = null;
  }
  if (unsaved !== 0) {
    let ok = false;
    try {
      ok = await confirm(unsaved);
    } catch {
      ok = false;
    }
    if (!ok) return null;
  }
  const already = new Set(readCollabPurgeList(storage));
  const added = names.filter((n) => !already.has(n));
  updateCollabPurgeList(storage, names, []);
  return {
    names,
    run: () => deleteAndForget(names, idb, storage, SIGN_OUT_DELETE_WAIT_MS).catch(() => undefined),
    withdraw: () => updateCollabPurgeList(storage, [], added),
  };
}

/** Run `fn` over `items`, at most `limit` at a time. Never rejects (each item's failure is its own). */
async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** The legacy names this browser has listed, with when it first listed each. Never throws. */
function readLegacySeen(storage: Pick<Storage, "getItem"> | null): Map<string, number> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(COLLAB_LEGACY_SEEN_STORAGE_KEY) ?? "{}");
    const seen = new Map<string, number>();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      for (const [name, at] of Object.entries(parsed as Record<string, unknown>))
        if (typeof at === "number" && Number.isFinite(at) && parseCollabLocalCopyName(name)?.owner === null)
          seen.set(name, at);
    return seen;
  } catch {
    return new Map();
  }
}

function writeLegacySeen(storage: PurgeStorage | null, seen: Map<string, number>): void {
  try {
    const entries = [...seen.entries()].slice(-PURGE_LIST_MAX);
    if (entries.length === 0) storage?.removeItem(COLLAB_LEGACY_SEEN_STORAGE_KEY);
    else storage?.setItem(COLLAB_LEGACY_SEEN_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // best-effort: an unrecorded copy is only kept longer
  }
}

/** The boot sweep's two parts: `ready` once the pending names were retried (the gate), `done` once all is done. */
export interface CollabBootSweep {
  ready: Promise<void>;
  done: Promise<void>;
}

/**
 * The boot sweep, for the user THIS load's /users/me answered. `ready`: every pending name retried (the only part an
 * editor depends on: a pending name may be this user's). Then, in the background and a few at a time, every clean
 * copy that is not `userId`'s is deleted: another user's at once, a legacy one only once LEGACY_COPY_DELETE_GRACE_MS
 * after this browser first listed it. Keeps `userId`'s own copies and every dirty or unreadable copy that is not on the
 * pending list. Never rejects; the caller bounds the wait for `ready`.
 */
export function sweepCollabCopiesAtBoot(
  userId: string,
  { idb = defaultIdb(), storage = defaultStorage(), now = Date.now }: CollabCopyDeps & { now?: () => number } = {},
): CollabBootSweep {
  if (!idb) return { ready: Promise.resolve(), done: Promise.resolve() };
  const pending = readCollabPurgeList(storage);
  const ready = deleteAndForget(pending, idb, storage, SIGN_OUT_DELETE_WAIT_MS).catch(() => undefined);
  const cleanup = (async () => {
    const pendingSet = new Set(pending);
    const listed = await listCollabLocalCopies(idb);
    if (listed === null) return; // cannot list: only the pending names are handled
    const seen = readLegacySeen(storage);
    const at = now();
    const listedLegacy = new Set<string>();
    const due: string[] = [];
    for (const n of listed) {
      if (pendingSet.has(n)) continue;
      const owner = parseCollabLocalCopyName(n)?.owner;
      if (owner === userId) continue;
      if (owner === null) {
        listedLegacy.add(n);
        const first = seen.get(n);
        if (first === undefined) seen.set(n, at);
        if (first === undefined || at - first < LEGACY_COPY_DELETE_GRACE_MS) continue; // a pre-#867 tab may hold it
      }
      due.push(n);
    }
    for (const n of [...seen.keys()]) if (!listedLegacy.has(n)) seen.delete(n); // gone: forget it
    writeLegacySeen(storage, seen);
    await forEachLimited(due, CLEANUP_CONCURRENCY, async (n) => {
      if (await isStoredCollabCopyDirty(n, idb)) return; // kept: another user's unsaved work, or quarantined
      if (await deleteCollabCopy(n, idb)) {
        const latest = readLegacySeen(storage);
        if (latest.delete(n)) writeLegacySeen(storage, latest);
      }
    });
  })().catch(() => undefined); // best-effort: no copy here is ever opened by this user's editor
  return { ready, done: Promise.all([ready, cleanup]).then(() => undefined) };
}

/**
 * page-editor.tsx (seam §169): the editor is about to open `name`, one of its user's copies. Take it off the pending
 * list first, so no later boot sweep deletes it while this editor holds it open (a delete closes an open copy under
 * its editor). Any delete of it this load's boot retry issued is already queued ahead of the open, which IndexedDB
 * runs in order, so a copy a sign-out chose to delete still opens empty. Returns `name`. Never throws.
 */
export function claimCollabLocalCopy(name: string, storage: PurgeStorage | null = defaultStorage()): string {
  if (readCollabPurgeList(storage).includes(name)) updateCollabPurgeList(storage, [], [name]);
  return name;
}
