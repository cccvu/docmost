import { createElement, type ElementType, useEffect, useState } from "react";
import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import type { TFunction } from "i18next";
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
 *   - every boot (user-provider.tsx, before the signed-in tree mounts, bounded) retries the pending names and deletes
 *     every CLEAN copy that is not the signed-in user's: another user's, or a legacy one (no owner segment, written
 *     before #867). Another user's dirty copy is kept for that user's next sign-in (the walk-away case), and a dirty
 *     or unreadable legacy copy is kept too: nobody can recover it in the wiki, but deleting it would lose it.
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

/**
 * Whether a LISTED copy may hold a change the server never acknowledged. Fails dirty: an error, a missing store, a
 * missing database or no answer within `timeoutMs` is dirty. Never throws, never creates a database.
 */
export async function isStoredCollabCopyDirty(
  name: string,
  idb: CollabCopyIdb | null = defaultIdb(),
  timeoutMs = COPY_REPLAY_WAIT_MS,
): Promise<boolean> {
  if (!idb) return true;
  let dirty = true;
  const read = (async () => {
    const db = await openExisting(idb, name);
    try {
      dirty = await readDirty(db);
    } finally {
      db.close();
    }
  })();
  try {
    return (await settlesWithin(read, timeoutMs)) ? dirty : true;
  } catch {
    return true;
  }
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
 * when they cannot be counted, and write the copies to delete to the pending list. Null means the user chose to stay
 * signed in. Never throws (a failure counts as "cannot count").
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
      const dirty = await Promise.all(names.map((n) => isStoredCollabCopyDirty(n, idb)));
      unsaved = dirty.filter(Boolean).length;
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

/**
 * The boot sweep, for the user THIS load's /users/me answered: retry every pending name, then delete every clean
 * copy that is not `userId`'s (another user's or a legacy one). Keeps `userId`'s own copies and every dirty or
 * unreadable copy that is not on the pending list. Never throws; the caller bounds the wait.
 */
export async function sweepCollabCopiesAtBoot(
  userId: string,
  { idb = defaultIdb(), storage = defaultStorage() }: CollabCopyDeps = {},
): Promise<void> {
  if (!idb) return;
  try {
    const pending = readCollabPurgeList(storage);
    const pendingSet = new Set(pending);
    const retry = deleteAndForget(pending, idb, storage, SIGN_OUT_DELETE_WAIT_MS);
    const listed = (await listCollabLocalCopies(idb)) ?? [];
    const foreign = listed.filter(
      (n) => !pendingSet.has(n) && parseCollabLocalCopyName(n)?.owner !== userId,
    );
    const cleanup = Promise.all(
      foreign.map(async (n) => {
        if (await isStoredCollabCopyDirty(n, idb)) return; // kept: another user's unsaved work, or quarantined
        await deleteCollabCopy(n, idb);
      }),
    );
    await Promise.all([retry, cleanup]);
  } catch {
    // best-effort: no copy here is ever opened by this user's editor
  }
}

/**
 * user-provider.tsx (seam §167): true once the boot sweep for `userId` finished or ran out of BOOT_SWEEP_WAIT_MS,
 * so the signed-in tree (and every editor) mounts only after it. A new user id starts over.
 */
export function useCollabCopyBootSweep(userId: string | null | undefined): boolean {
  const [sweptFor, setSweptFor] = useState<string | null>(null);
  useEffect(() => {
    if (!userId) return;
    let live = true;
    void settlesWithin(sweepCollabCopiesAtBoot(userId), BOOT_SWEEP_WAIT_MS).then(() => {
      if (live) setSweptFor(userId);
    });
    return () => {
      live = false;
    };
  }, [userId]);
  return !!userId && sweptFor === userId;
}

/** use-auth.ts (seam §28): the sign-out confirm. Resolves true for "Sign out anyway", false otherwise. */
export function confirmCollabSignOut(
  unsaved: number | null,
  t: TFunction | ((key: string, options?: Record<string, unknown>) => string),
): Promise<boolean> {
  const tr = t as (key: string, options?: Record<string, unknown>) => string;
  // Mantine calls onClose after onConfirm as well: the first answer wins (a promise settles once).
  return new Promise((settle) => {
    modals.openConfirmModal({
      title: tr("Sign out with unsaved changes?"),
      children: createElement(
        Text as ElementType, // Mantine's polymorphic Text does not fit createElement's overloads
        { size: "sm" },
        unsaved === null
          ? tr(
              "This browser could not check for unsaved changes. If a page has changes that are not saved to the server yet, signing out deletes them from this browser.",
            )
          : tr("{{count}} pages have unsaved changes in this browser", { count: unsaved }),
      ),
      centered: true,
      labels: { confirm: tr("Sign out anyway"), cancel: tr("Stay signed in") },
      confirmProps: { color: "red" },
      onConfirm: () => settle(true),
      onCancel: () => settle(false),
      onClose: () => settle(false),
    });
  });
}
