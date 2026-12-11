import { WebSocketStatus } from "@hocuspocus/provider";
import { jwtDecode } from "jwt-decode";
import {
  CollabAccessEvent,
  CollabAccessState,
  collabAwaitsRetry,
  collabRetryDelay,
  currentCollabToken,
  initialCollabAccess,
  isCollabTokenExpired,
  nextCollabAccess,
} from "./collab-access";
import {
  CollabTokenRefetch,
  ReconnectableSocket,
  refetchCollabTokenAndReopen,
  reopenCollabSocket,
} from "./collab-reconnect";
import {
  CollabCopyTracker,
  CollabLocalCopy,
  trackCollabCopy,
} from "./collab-epoch";
import { watchCollabCopyHealth } from "./collab-copy-health";

/**
 * CCC fork addition (cccvu/wiki-v2#810) — carries out the steps `collab-access.ts` decides for one page editor's
 * provider pair. page-editor.tsx (seam 169) builds the socket and the provider, then hands both to this controller
 * and keeps only the render-side reads (`state`, for editability, the refusal notice and the attach guard).
 *
 * What it does with a step, in order: mark the header disconnected; reopen the socket (on its own `disconnect`
 * event, collab-reconnect.ts); detach the provider (refused); close the socket (refused, lost, try later, an
 * `unresolved` retry after the first (#842), and before every token refetch); start the one retry timer (lost, try
 * later or an unresolved retry, jittered by `collabRetryDelay`); refetch the token and reopen with it.
 *
 * The retry timer only undoes this controller's own close: it opens the socket only while the editor still awaits a
 * retry and the socket is still closed by us (`shouldConnect` false). A socket something else already reopened (the
 * tab becoming visible again) is retrying on its own, with the provider's backoff, and `connect()` would restart that
 * backoff at zero.
 *
 * The one exception is the browser's `online` event: the network just came back, so a socket the provider is still
 * retrying (`shouldConnect` true, disconnected) is dialled once at once instead of waiting out a backoff that may
 * have grown to 30 s while offline. It never touches a socket this controller closed (a refusal, lost, try later, an
 * unresolved retry: their pacing stands) or one the tab closed while idle, and it fires once per network change, not
 * per close.
 *
 * #827: it judges refusals against the epoch its copy claims (`epoch`), feeds the provider's `synced` (which resets
 * the try-later wait), and keeps the local copy's dirty marker (`local`, collab-epoch.ts) for `isCopyDirty`.
 *
 * #847: it also watches the local copy's Y.Doc (`collab-copy-health.ts`): a copy that wedged or failed its replay is
 * refused (`local-copy-broken`), so it stops sending and persisting and the notice offers Reload and Discard.
 *
 * #845: it keeps the provider's awareness on the document's client id. Yjs (13.6.30) gives the document a new random
 * `clientID` when a remote update writes at its current one, inside that transaction's cleanup; y-protocols' (1.0.6)
 * Awareness keeps the id it was built with. Unfollowed, the new id is never announced (the server binds it by its first
 * struct, applied unbound as a relay), the provider's onClose removes the local state (it keeps only
 * `document.clientID`), and no reconnect sends any awareness. On `afterTransactionCleanup` (after the regeneration,
 * before that transaction's `update`, so a document write made by an awareness `change` listener is deferred behind the
 * frames below) and once at bind, when the ids differ: the old id is removed with a null state at its next clock
 * (frame 1), then the awareness takes the new id with the old id's clock, so its state goes out at that clock + 1
 * (frame 2): never 0, which every receiver drops for an id it has never seen. With no local state (after a page hide)
 * it only moves the id and clock.
 */

/** The slice of `HocuspocusProviderWebsocket` the controller drives. */
export interface CollabControllerSocket extends ReconnectableSocket {
  /** False only after `disconnect()`: the provider is not trying to reconnect on its own. */
  shouldConnect: boolean;
}

/** The slice of `HocuspocusProvider` the controller drives and listens to. */
export interface CollabControllerProvider {
  configuration: { token?: unknown };
  detach(): void;
  on(event: string, fn: (...args: any[]) => void): unknown;
  off(event: string, fn: (...args: any[]) => void): unknown;
  /** #845: the document and awareness whose client ids are kept equal (no-op when either is missing). */
  document?: CollabControllerDoc;
  awareness?: CollabControllerAwareness | null;
}

/** #845: the slice of the Y.Doc the client-id follow reads. */
export interface CollabControllerDoc {
  clientID: number;
  on(event: "afterTransactionCleanup", fn: () => void): void;
  off(event: "afterTransactionCleanup", fn: () => void): void;
}

/** #845: the slice of y-protocols' Awareness the client-id follow drives. */
export interface CollabControllerAwareness {
  clientID: number;
  meta: Map<number, { clock: number; lastUpdated: number }>;
  getLocalState(): Record<string, unknown> | null;
  setLocalState(state: Record<string, unknown> | null): void;
}

export interface CollabAccessControllerOptions {
  socket: CollabControllerSocket;
  /** The collab token the provider was built with (the expiry check prefers the provider's current one). */
  initialToken: string | undefined;
  /** The collab-token query's refetch (TanStack Query). */
  refetchToken: CollabTokenRefetch["refetch"];
  /** Every new state (render it: editability, the refusal notice). */
  onState: (state: CollabAccessState) => void;
  /** Show the connection-lost status in the header. */
  markDisconnected: () => void;
  /** For tests: the jitter source (default Math.random) and the clock (default Date.now). */
  random?: () => number;
  now?: () => number;
  /** Where the browser's `online` event fires (default `window`; none outside a browser). */
  network?: CollabNetworkEvents | null;
  /** #827: the lineage epoch this editor's copy and socket claim (default 0). */
  epoch?: number;
  /** #827: the page's local copy (y-indexeddb), whose dirty marker decides how an epoch change is met. */
  local?: CollabLocalCopy;
  /**
   * wiki-v2 #867: the user whose local copy this editor holds (the copy's owner segment, from this load's /users/me).
   * A collab token minted for anyone else (a stale tab re-minting after another user signed in on this browser) is
   * never used: the controller closes the socket and calls `onOwnerMismatch`, so nothing that user types lands in
   * this user's copy. Absent: no check.
   */
  ownerId?: string;
  /** What a token for another user does (default: reload the page, so it starts over as the signed-in user). */
  onOwnerMismatch?: () => void;
}

const reloadPage = () => {
  if (typeof window !== "undefined") window.location.reload();
};

/** wiki-v2 #867: the user a collab token was minted for (its `sub`), or null when it cannot be read. */
export function collabTokenSubject(token: string | undefined): string | null {
  if (!token) return null;
  try {
    const { sub } = jwtDecode(token);
    return typeof sub === "string" && sub ? sub : null;
  } catch {
    return null;
  }
}

/** The slice of `window` the controller listens to. */
export interface CollabNetworkEvents {
  addEventListener(type: "online", fn: () => void): void;
  removeEventListener(type: "online", fn: () => void): void;
}

export interface CollabAccessController {
  /** The current access state. */
  readonly state: CollabAccessState;
  /** Listen to this editor's provider. Call once, right after constructing it with the controller's socket. */
  bind(provider: CollabControllerProvider): void;
  /** Feed one event (exported for tests; the bound provider's events arrive here). */
  handle(event: CollabAccessEvent): void;
  /** #827: whether the local copy may hold a change the server never acknowledged (no local copy: dirty). */
  isCopyDirty(): Promise<boolean>;
  /** The editor unmounted or moved to another page: stop the timer, and let late results change nothing. */
  destroy(): void;
}

export function createCollabAccessController(
  options: CollabAccessControllerOptions,
): CollabAccessController {
  const { socket } = options;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const network =
    options.network !== undefined
      ? options.network
      : typeof window !== "undefined"
        ? window
        : null;
  let state: CollabAccessState = initialCollabAccess;
  let provider: CollabControllerProvider | null = null;
  let destroyed = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let copy: CollabCopyTracker | null = null;
  let unwatchCopy: (() => void) | null = null;
  const epoch = options.epoch ?? 0;

  let ownerMismatched = false;
  // False once destroyed, and once refused: a token refetch already in flight never reopens a refused socket.
  const isCurrent = () => !destroyed && !state.refused && !ownerMismatched;
  /**
   * wiki-v2 #867: true when `token` may be used by this editor. A READABLE subject other than `ownerId` closes the
   * socket, detaches the provider and hands over to `onOwnerMismatch` (once); an unreadable token is left to the
   * server, which refuses it.
   */
  const acceptToken = (token: string | undefined): boolean => {
    const owner = options.ownerId;
    const sub = collabTokenSubject(token);
    if (!owner || sub === null || sub === owner) return true;
    if (!ownerMismatched) {
      ownerMismatched = true;
      clearTimeout(retryTimer);
      socket.disconnect();
      provider?.detach();
      // Final, like a refusal: not editable, and page-editor.tsx never re-attaches a refused provider.
      state = { ...state, lost: true, refused: true };
      options.onState(state);
      (options.onOwnerMismatch ?? reloadPage)();
    }
    return false;
  };

  const handle = (event: CollabAccessEvent) => {
    if (destroyed) return;
    const step = nextCollabAccess(state, event, epoch);
    if (step.state !== state) {
      state = step.state;
      options.onState(state);
    }
    if (step.markDisconnected) options.markDisconnected();
    if (step.reconnect) reopenCollabSocket(socket, isCurrent);
    if (step.detach) provider?.detach();
    if (step.disconnectSocket) socket.disconnect();
    if (step.retryAfterMs) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(
        () => {
          retryTimer = undefined;
          if (
            isCurrent() &&
            collabAwaitsRetry(state) &&
            !socket.shouldConnect
          ) {
            socket.connect();
          }
        },
        collabRetryDelay(step.retryAfterMs, random, step.retryMinMs),
      );
    }
    if (step.refreshToken) {
      void refetchCollabTokenAndReopen({
        refetch: options.refetchToken,
        setToken: (token) => {
          if (provider) provider.configuration.token = token;
        },
        reopen: () => reopenCollabSocket(socket, isCurrent),
        onFailed: () => handle({ kind: "refresh-failed" }),
        isCurrent,
        accept: acceptToken,
      });
    }
  };

  const onAuthenticationFailed = ({ reason }: { reason?: string } = {}) => {
    // Judge the token the provider actually sent: a refresh updates `configuration.token`, and the mount-time token
    // would read every later refusal as an expiry (a refetch loop).
    const token = currentCollabToken(
      provider?.configuration.token,
      options.initialToken,
    );
    handle({
      kind: "auth-failed",
      tokenExpired: isCollabTokenExpired(token, now()),
      reason,
    });
  };
  // #536: while demoted, re-read the copy's dirty marker after each authentication and acknowledgement count. Deferred
  // a microtask so the copy tracker's own listener on the same event has run; only the latest read is applied.
  let dirtyRead = 0;
  const readDirtyIfDemoted = () => {
    if (!state.demoted || !copy) return;
    const tracker = copy;
    const read = ++dirtyRead;
    void Promise.resolve()
      .then(() => tracker.isDirty())
      .then((dirty) => {
        if (read === dirtyRead) handle({ kind: "copy-dirty", dirty });
      });
  };
  const onAuthenticated = ({ scope }: { scope?: string } = {}) => {
    handle({ kind: "authenticated", scope });
    readDirtyIfDemoted();
  };
  // The provider's `close` carries both a raw socket close (its own code) and a per-document CLOSE (always 1000; the
  // reason is the signal). The socket's status tells them apart: a document CLOSE leaves it connected.
  const onClose = ({
    event,
  }: { event?: { code?: number; reason?: string } } = {}) =>
    handle({
      kind: "server-close",
      socketConnected: socket.status === WebSocketStatus.Connected,
      reason: event?.reason,
      code: event?.code,
    });
  const onUnsyncedChanges = ({ number }: { number?: number } = {}) => {
    if (number === 0) handle({ kind: "sync-acked" });
    readDirtyIfDemoted();
  };
  // #827: the page loaded and the server answered: the try-later wait (and a compaction) is over.
  const onSynced = ({ state: synced }: { state?: boolean } = {}) => {
    if (synced) handle({ kind: "synced" });
  };
  // #845: put the awareness on the document's (regenerated) client id; see the header for the two frames it sends.
  const followClientId = () => {
    const doc = provider?.document;
    const awareness = provider?.awareness;
    if (!doc || !awareness || doc.clientID === awareness.clientID) return;
    const state = awareness.getLocalState();
    if (state !== null) awareness.setLocalState(null); // frame 1: the old id, null, at its next clock
    const old = awareness.meta.get(awareness.clientID);
    awareness.clientID = doc.clientID;
    awareness.meta.set(doc.clientID, {
      clock: Math.max(old?.clock ?? 0, awareness.meta.get(doc.clientID)?.clock ?? 0),
      lastUpdated: Date.now(), // y-protocols' clock: lib0 `time.getUnixTime`, which is Date.now (ms)
    });
    if (state !== null) awareness.setLocalState(state); // frame 2: the new id, the state, at that clock + 1
  };
  // The network is back: skip the provider's remaining backoff, only for a socket the provider itself is retrying.
  const onOnline = () => {
    if (
      isCurrent() &&
      socket.shouldConnect &&
      socket.status === WebSocketStatus.Disconnected
    ) {
      socket.connect();
    }
  };

  return {
    get state() {
      return state;
    },
    bind(next) {
      if (provider)
        throw new Error("collab access controller is already bound");
      provider = next;
      if (!acceptToken(options.initialToken)) return; // wiki-v2 #867: a token for another user is never sent
      next.on("authenticationFailed", onAuthenticationFailed);
      next.on("authenticated", onAuthenticated);
      next.on("close", onClose);
      next.on("unsyncedChanges", onUnsyncedChanges);
      next.on("synced", onSynced);
      if (options.local) {
        copy = trackCollabCopy(options.local, next);
        // #847: a broken copy (wedged, or a replay that threw) is refused like a server refusal
        unwatchCopy = watchCollabCopyHealth(options.local, () =>
          handle({ kind: "local-copy-broken" }),
        );
      }
      network?.addEventListener("online", onOnline);
      next.document?.on("afterTransactionCleanup", followClientId);
      followClientId();
    },
    handle,
    isCopyDirty() {
      return copy ? copy.isDirty() : Promise.resolve(true);
    },
    destroy() {
      destroyed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      network?.removeEventListener("online", onOnline);
      if (provider) {
        provider.off("authenticationFailed", onAuthenticationFailed);
        provider.off("authenticated", onAuthenticated);
        provider.off("close", onClose);
        provider.off("unsyncedChanges", onUnsyncedChanges);
        provider.off("synced", onSynced);
        provider.document?.off("afterTransactionCleanup", followClientId);
      }
      copy?.destroy();
      unwatchCopy?.();
    },
  };
}
