import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { notifications } from "@mantine/notifications";
import { useTranslation } from "react-i18next";
import { COLLAB_EPOCH_PATTERN, CollabAccessState } from "./collab-access";
import type { CollabAccessController } from "./collab-access-controller";

/**
 * CCC fork addition (cccvu/wiki-v2#827) — the page's lineage epoch on the editor side.
 *
 * The server compacts a page whose Yjs history grew past its bounds: it rebuilds the document from its visible content
 * under a new epoch (`__ccc_lineage`), and refuses a copy of any other epoch (`ccc:collab-update-refused:epoch-stale:N`)
 * before it answers anything, because two lineages merged would duplicate the page's content. So the editor:
 *   - remembers each page's epoch in localStorage (every access in try/catch; an in-memory value wins over it, so a
 *     browser without storage still switches once per page view instead of looping);
 *   - keeps one IndexedDB copy per epoch and per signed-in user (#867): `page.<id>.u<userId>` at epoch 0, else
 *     `page.<id>.e<N>.u<userId>`. The Hocuspocus document name stays `page.<id>`;
 *   - claims its epoch on the socket (`?cccEpoch=N`; the server reads absent as 0);
 *   - marks a copy dirty in y-indexeddb's own store (`ccc-unsynced`) from a local edit until the server acknowledged
 *     every frame (the provider's unsynced count reached 0). A clean copy switches to the new epoch with a toast, and
 *     its old databases are deleted best-effort; a dirty (or unreadable) one keeps the old copy read-only and shows the
 *     Discard-first "compacted" notice, because its unsaved changes cannot merge into the new lineage.
 *
 * Residual: a crash between y-indexeddb storing an edit and the marker write can leave a dirty copy marked clean.
 * Wired by page-editor.tsx (seam 169) and collab-access-controller.ts.
 */

export const COLLAB_EPOCH_STORAGE_PREFIX = "ccc:collab-epoch:";
/** The socket URL's query parameter (the server: absent = epoch 0). */
export const COLLAB_EPOCH_QUERY = "cccEpoch";
/** The y-indexeddb custom-store key: 1 while this copy holds a change the server has not acknowledged. */
export const COLLAB_UNSYNCED_KEY = "ccc-unsynced";

/** Epochs this page view switched to: they win over storage, which may be unwritable. */
const switchedEpochs = new Map<string, number>();

function defaultStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** This page's epoch: the one this view switched to, else the stored one, else 0. Never throws. */
export function readCollabEpoch(
  pageId: string,
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): number {
  const switched = switchedEpochs.get(pageId);
  if (switched !== undefined) return switched;
  try {
    const stored = storage?.getItem(COLLAB_EPOCH_STORAGE_PREFIX + pageId);
    return typeof stored === "string" && COLLAB_EPOCH_PATTERN.test(stored)
      ? Number(stored)
      : 0;
  } catch {
    return 0;
  }
}

/** Remember this page's epoch, in memory for this view and in storage when it can be written. Never throws. */
export function writeCollabEpoch(
  pageId: string,
  epoch: number,
  storage: Pick<Storage, "setItem" | "removeItem"> | null = defaultStorage(),
): void {
  switchedEpochs.set(pageId, epoch);
  try {
    if (epoch === 0) storage?.removeItem(COLLAB_EPOCH_STORAGE_PREFIX + pageId);
    else storage?.setItem(COLLAB_EPOCH_STORAGE_PREFIX + pageId, String(epoch));
  } catch {
    // best-effort: the in-memory value covers this view
  }
}

/**
 * cccvu/wiki-v2#867 — a local copy belongs to the user whose editor wrote it, and only that user's editor ever opens
 * it, so the next user of a shared browser can never replay (or see) the previous user's copy, whether or not it was
 * deleted at sign-out. A name without the owner segment (`page.<id>`, `page.<id>.e<N>`, written before #867) has no
 * recorded owner and is quarantined: never opened, deleted at boot when clean, kept when dirty or unreadable
 * (collab-local-copy.ts). Ids are UUIDs; any id this scheme cannot carry unambiguously is refused.
 */
const NAME_SEGMENT = /^[A-Za-z0-9_-]+$/;
const COPY_NAME =
  /^page\.([A-Za-z0-9_-]+)(?:\.e([1-9][0-9]{0,14}))?(?:\.u([A-Za-z0-9_-]+))?$/;

/** A local copy's name, parsed. `owner` is null for a legacy (pre-#867) copy, which no editor may open. */
export interface CollabLocalCopyNameParts {
  pageId: string;
  epoch: number;
  owner: string | null;
}

/**
 * The IndexedDB name of `userId`'s local copy of this page at `epoch`. Throws on an id the name cannot carry (an
 * empty or missing user id among them): the editor never opens an unowned copy.
 */
export function collabLocalCopyName(
  pageId: string,
  epoch: number,
  userId: string,
): string {
  if (
    typeof pageId !== "string" ||
    typeof userId !== "string" ||
    !NAME_SEGMENT.test(pageId) ||
    !NAME_SEGMENT.test(userId) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0
  ) {
    throw new Error("collab local copy needs a page, an epoch and an owner");
  }
  return `page.${pageId}${epoch === 0 ? "" : `.e${epoch}`}.u${userId}`;
}

/** Parse a database name as a local copy (owned or legacy); null when it is not one. */
export function parseCollabLocalCopyName(
  name: string,
): CollabLocalCopyNameParts | null {
  const match = typeof name === "string" ? COPY_NAME.exec(name) : null;
  if (!match) return null;
  return {
    pageId: match[1],
    epoch: match[2] === undefined ? 0 : Number(match[2]),
    owner: match[3] ?? null,
  };
}

/** Whether `name` is one of `userId`'s copies of this page, of any epoch. A legacy (unowned) copy never is. */
export function isCollabLocalCopyOf(
  pageId: string,
  userId: string,
  name: string,
): boolean {
  const parts = parseCollabLocalCopyName(name);
  return (
    parts !== null &&
    parts.owner !== null &&
    parts.pageId === pageId &&
    parts.owner === userId
  );
}

/** The collab socket URL claiming `epoch`. */
export function withCollabEpoch(url: string, epoch: number): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set(COLLAB_EPOCH_QUERY, String(epoch));
    return parsed.toString();
  } catch {
    return `${url}${url.includes("?") ? "&" : "?"}${COLLAB_EPOCH_QUERY}=${epoch}`;
  }
}

/**
 * CCC (wiki-v2 #999): this bundle never normalizes a remote table (packages/editor-ext `ccc/table/table-sequencing.ts`),
 * so the collab server may pad tables while it is connected. A socket without the flag is an older bundle: the server
 * pads none of that page's tables while one is writing, and admits at most one such writer per page.
 */
export const COLLAB_TABLES_QUERY = "cccTables";

/** The collab socket URL declaring the #999 table capability (`?cccTables=1`). */
export function withCollabTables(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set(COLLAB_TABLES_QUERY, "1");
    return parsed.toString();
  } catch {
    return `${url}${url.includes("?") ? "&" : "?"}${COLLAB_TABLES_QUERY}=1`;
  }
}

/**
 * Delete `userId`'s local copies of this page of every epoch but `keepEpoch`, best-effort: the names
 * `indexedDB.databases()` lists (where it exists), plus `known`. Never another user's copy or a legacy one (#867).
 * Never awaits a delete: one another tab holds open completes when it closes.
 */
export async function deleteStaleCollabCopies(
  pageId: string,
  userId: string,
  keepEpoch: number,
  known: readonly string[] = [],
  idb: Pick<IDBFactory, "deleteDatabase"> &
    Partial<Pick<IDBFactory, "databases">> = indexedDB,
): Promise<void> {
  const keep = collabLocalCopyName(pageId, keepEpoch, userId);
  const names = new Set(known);
  try {
    for (const { name } of (await idb.databases?.()) ?? []) {
      if (name) names.add(name);
    }
  } catch {
    // no listing: delete the known names only
  }
  for (const name of names) {
    if (name === keep || !isCollabLocalCopyOf(pageId, userId, name)) continue;
    try {
      idb.deleteDatabase(name);
    } catch {
      // best-effort
    }
  }
}

/** The slice of `IndexeddbPersistence` the dirty marker (and #847's broken-copy detector) uses. */
export interface CollabLocalCopy {
  /** The page's Y.Doc: its `update` (the marker) and its transaction events (`collab-copy-health.ts`, #847). */
  doc: Pick<Y.Doc, "on" | "off">;
  get(key: string): Promise<unknown>;
  set(key: string, value: number): Promise<unknown>;
  /** Resolves once the stored copy has been replayed into `doc` (y-indexeddb's `whenSynced`). */
  whenSynced?: Promise<unknown>;
  /** #847: y-indexeddb's flag, set synchronously after a successful replay of the stored copy. */
  synced?: boolean;
}

/** The slice of `HocuspocusProvider` the dirty marker listens to. */
export interface CollabCopyProvider {
  on(event: "unsyncedChanges", fn: (e: { number?: number }) => void): unknown;
  off(event: "unsyncedChanges", fn: (e: { number?: number }) => void): unknown;
}

export interface CollabCopyTracker {
  /** Whether this copy may hold a change the server never acknowledged. An unreadable marker is dirty. */
  isDirty(): Promise<boolean>;
  destroy(): void;
}

/**
 * Keep `ccc-unsynced` current. A local edit (any update not from the local copy's own replay or from the provider)
 * marks the copy dirty; the provider's unsynced count reaching 0 (the server applied every frame it was sent, including
 * the Step2 that carries changes from before this session) marks it clean. The marker is written on each change of
 * state only, in order, and this session's own state also counts (a failed write cannot hide this session's edit).
 * A copy that holds content but no marker at all was written by a bundle older than #827, which kept no marker: its
 * offline edits are unknown, so it counts as dirty (the Discard-first notice, never a silent clear).
 */
/** How long `isDirty` waits for the stored copy's replay before it fails dirty (a stuck IndexedDB). */
export const COPY_REPLAY_WAIT_MS = 2_000;

/** True when `p` resolves within `ms`; false when it rejects or is still pending then. */
export function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    p.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

export function trackCollabCopy(
  local: CollabLocalCopy,
  provider: CollabCopyProvider,
): CollabCopyTracker {
  let dirty = false;
  let replayed = false;
  let clearedThisSession = false;
  let writes: Promise<unknown> = Promise.resolve();
  const write = (value: 0 | 1) => {
    writes = writes
      .then(() => local.set(COLLAB_UNSYNCED_KEY, value))
      .catch(() => undefined);
  };
  const onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (origin === local) replayed = true;
    if (origin === local || origin === provider || dirty) return;
    dirty = true;
    write(1);
  };
  const onUnsynced = ({ number }: { number?: number } = {}) => {
    if (number !== 0 || (!dirty && clearedThisSession)) return;
    dirty = false;
    clearedThisSession = true;
    write(0);
  };
  local.doc.on("update", onUpdate);
  provider.on("unsyncedChanges", onUnsynced);
  return {
    async isDirty() {
      if (dirty) return true;
      try {
        if (local.whenSynced && !(await settlesWithin(local.whenSynced, COPY_REPLAY_WAIT_MS))) return true; // fail dirty
        await writes;
        const marker = await local.get(COLLAB_UNSYNCED_KEY);
        return marker === 1 || dirty || (marker === undefined && replayed);
      } catch {
        return true;
      }
    },
    destroy() {
      local.doc.off("update", onUpdate);
      provider.off("unsyncedChanges", onUnsynced);
    },
  };
}

export interface CollabEpochControl {
  /** The epoch this editor's copy and socket claim. */
  epoch: number;
  /** A dirty copy refused for a stale epoch: the epoch the "compacted" notice opens after Discard, else null. */
  compactedTo: number | null;
  /** After the Discard confirm cleared the old copy: switch to `compactedTo` (the editor remounts its providers). */
  openCurrentVersion(): void;
}

/**
 * The page editor's epoch. `beforeSwitch` runs in the same update as the switch (page-editor.tsx clears its
 * `providersReady`, so the editor is rebuilt on the new providers the provider effect makes for the new epoch).
 */
export function useCollabEpoch(
  pageId: string,
  access: CollabAccessState,
  controllerRef: { readonly current: Pick<CollabAccessController, "state" | "isCopyDirty"> | null },
  beforeSwitch: () => void,
  userId: string, // #867: the copies a switch deletes are this user's only
): CollabEpochControl {
  const { t } = useTranslation();
  const [current, setCurrent] = useState(() => ({
    pageId,
    epoch: readCollabEpoch(pageId),
  }));
  const epoch =
    current.pageId === pageId ? current.epoch : readCollabEpoch(pageId);
  const [compactedTo, setCompactedTo] = useState<number | null>(null);
  const beforeSwitchRef = useRef(beforeSwitch);
  const epochRef = useRef(epoch);
  // Kept current after every render, before the effect below reads them (effects run in order).
  useEffect(() => {
    beforeSwitchRef.current = beforeSwitch;
    epochRef.current = epoch;
  });

  const switchTo = useCallback(
    (next: number, from: number) => {
      writeCollabEpoch(pageId, next);
      setCompactedTo(null);
      beforeSwitchRef.current();
      setCurrent({ pageId, epoch: next });
      void Promise.resolve()
        .then(() =>
          deleteStaleCollabCopies(pageId, userId, next, [
            collabLocalCopyName(pageId, from, userId),
          ]),
        )
        .catch(() => undefined);
    },
    [pageId, userId],
  );

  // Once per refusal: keyed on the refusal's epoch alone (a switch changes `epoch`, not this, so it never re-runs it).
  useEffect(() => {
    // Read the controller, not the render's state: after a page change its state may still be the old page's.
    const controller = controllerRef.current;
    const to = controller?.state.epochChangedTo ?? null;
    if (!controller || to === null || to === epochRef.current) return;
    let live = true;
    controller.isCopyDirty().then(
      (dirty) => {
        if (!live) return;
        if (dirty) {
          setCompactedTo(to);
          return;
        }
        switchTo(to, epochRef.current);
        notifications.show({
          message: t(
            "This page was optimized on the server. You are now editing its current version.",
          ),
        });
      },
      () => live && setCompactedTo(to),
    );
    return () => {
      live = false;
    };
  }, [access.epochChangedTo, controllerRef, switchTo]);

  const openCurrentVersion = useCallback(() => {
    if (compactedTo !== null) switchTo(compactedTo, epoch);
  }, [compactedTo, epoch, switchTo]);

  return { epoch, compactedTo, openCurrentVersion };
}
