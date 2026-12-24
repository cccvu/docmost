// CCC (issue #309): reload-once recovery for lazy chunks.
//
// After a deploy, a tab that was already open still holds the OLD chunk hashes. The server answers a
// missing `/assets/<oldhash>.js` with `200 text/html` (the SPA fallback), the browser rejects the module
// (wrong MIME type), and React.lazy caches that rejection for the life of the document, so the screen can
// never render again in this tab. One reload fetches the new index.html and hashes; a sessionStorage stamp
// caps it at once per CHUNK_RELOAD_WINDOW_MS so it can never loop. When the browser reports itself offline
// it does not reload (a reload would only show the browser's offline page and spend the stamp).
//
// No `vite:preloadError` listener: Vite's preload helper dispatches that event and then RETHROWS when
// nobody calls preventDefault, so the rejection reaches the factory's catch below anyway. Catching at
// the factory is independent of Vite's helper and also covers a plain `import()` MIME rejection (a
// chunk with no CSS/preload deps never goes through the helper).
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export const CHUNK_RELOAD_KEY = "ccc:chunk-reload-at";
export const CHUNK_RELOAD_WINDOW_MS = 60_000;

export interface ChunkReloadEnv {
  now(): number;
  /** null = no usable storage → no loop guard is possible → never auto-reload. */
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  reload(): void;
}

/** The chunk-recovery env: the reload guard's env plus the browser's online signal. */
export interface ChunkRecoveryEnv extends ChunkReloadEnv {
  /** false only when the browser says it is offline (`navigator.onLine === false`); true is not a promise. */
  online(): boolean;
}

/** The browser env. Resolved lazily (per call) so importing this module touches no browser global. */
export function defaultChunkRecoveryEnv(): ChunkRecoveryEnv {
  let storage: ChunkReloadEnv["storage"] = null;
  try {
    // The accessor itself throws in some private/blocked-storage modes.
    storage = typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    storage = null;
  }
  return {
    now: Date.now,
    storage,
    reload: () => window.location.reload(),
    online: () => typeof navigator === "undefined" || navigator.onLine !== false,
  };
}

/**
 * Reload the document once per window. Returns true iff it triggered a reload. Offline returns false
 * without reloading or stamping. Every "cannot guard" branch (no storage, unreadable or unwritable
 * stamp) returns false WITHOUT reloading: a reload we cannot record is a reload we cannot stop repeating.
 */
export function recoverFromChunkLoadError(
  env: ChunkRecoveryEnv = defaultChunkRecoveryEnv(),
): boolean {
  if (!env.online()) return false;
  return reloadOncePerWindow(CHUNK_RELOAD_KEY, env);
}

/**
 * The guard behind {@link recoverFromChunkLoadError}, keyed so another reload reason (wiki-v2 #761: the
 * identity reconcile) keeps its OWN once-per-window stamp. Same contract: true iff it reloaded, and every
 * "cannot guard" branch returns false without reloading.
 */
export function reloadOncePerWindow(
  key: string,
  env: ChunkReloadEnv = defaultChunkRecoveryEnv(),
  windowMs: number = CHUNK_RELOAD_WINDOW_MS,
): boolean {
  const { storage } = env;
  if (!storage) return false;

  let last: number;
  try {
    last = Number(storage.getItem(key));
  } catch {
    return false;
  }
  const now = env.now();
  if (Number.isFinite(last) && last > 0 && now - last < windowMs) {
    return false;
  }

  try {
    storage.setItem(key, String(now));
  } catch {
    return false;
  }
  env.reload();
  return true;
}

/**
 * `React.lazy` whose chunk-load failure reloads the document once (see above). On the reload path the
 * returned promise never settles, so React keeps the <Suspense> fallback up while the reload takes over
 * instead of caching a rejection or flashing an error. When it does not reload (offline, or a reload
 * already happened inside the window) the original error propagates to the nearest error boundary:
 * `RouteBoundary` (route-boundary.tsx) shows a Reload screen for a route; a wrapper's own boundary, or
 * the one above it, handles a non-route lazy.
 */
export function lazyWithReload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  env?: ChunkRecoveryEnv,
): LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((err: unknown) => {
      // Resolve the env HERE, not at definition time: module evaluation must not read browser globals,
      // and tests inject their own env.
      if (recoverFromChunkLoadError(env ?? defaultChunkRecoveryEnv())) {
        return new Promise<never>(() => {});
      }
      throw err;
    }),
  );
}
