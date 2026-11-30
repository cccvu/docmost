// CCC (wiki-v2 #830) — NOT upstream Docmost code.
import { useEffect, useRef } from "react";
import { useAtomValue } from "jotai";
import { socketAtom } from "@/features/websocket/atoms/socket-atom.ts";
import { getMyInfo } from "@/features/user/services/user-service";
import { errorStatus } from "@/features/request-errors/request-error";

/** Consecutive failed reconnect attempts before the tab checks its own session. */
export const SOCKET_AUTH_PROBE_AFTER = 3;

/** wiki-v2 #751: the least time between two redials after a server disconnect (one probe and one dial). */
export const REDIAL_MIN_GAP_MS = 30_000;

/** The reason socket.io-client gives a DISCONNECT packet from the server (it then never reconnects by itself). */
export const SERVER_DISCONNECT_REASON = "io server disconnect";

/** wiki-v2 #751: how soon a deferred redial looks again while another probe is still in flight. */
export const REDIAL_BUSY_RETRY_MS = 1_000;

/** wiki-v2 #751: the longest wait between redials while the session check keeps failing transiently. */
export const REDIAL_BACKOFF_MAX_MS = 5 * 60_000;

/**
 * A failure the session check may recover from by itself: an HTTP error with no answer, a 429 or a 5xx (read with the
 * shared `errorStatus`). Unlike api-client.ts's `isTransientHttpFailure`, an error that is not an HTTP error at all
 * counts as transient too: here that only means one more redial on the bounded backoff, which can bring a live tab
 * back and never keeps a signed-out one, because a session the server refused always arrives as an HTTP 401/403.
 */
export function isTransientProbeFailure(error: unknown): boolean {
  const status = errorStatus(error);
  return status === null || status === 429 || status >= 500;
}

/**
 * The wait before redial number `failures + 1` after `failures` consecutive transient probe failures: the gap,
 * doubled per failure up to REDIAL_BACKOFF_MAX_MS, plus up to 25% jitter (so the tabs a node's sweep closed together
 * do not all come back in the same second). Never below the gap.
 */
export function redialBackoffMs(failures: number, random: () => number = Math.random): number {
  const base = Math.min(REDIAL_BACKOFF_MAX_MS, REDIAL_MIN_GAP_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (1 + 0.25 * random()));
}

/**
 * wiki-v2 #830: the server refuses a /socket.io upgrade (HTTP 400) that carries no valid access token, and
 * socket.io-client then retries every few seconds forever. A tab whose session is gone (signed out in another
 * tab, token lapsed, a #761 clear) would never notice. So after SOCKET_AUTH_PROBE_AFTER consecutive reconnect
 * errors it asks for /users/me once through the app's api client: a 401 there re-mints the wiki session
 * (remote mode) or goes to the login page (lib/api-client.ts). Any other outcome (a deploy, a network blip)
 * leaves socket.io retrying, and the count starts over. At most one probe is in flight.
 *
 * wiki-v2 #751 (and #865): the server also ends a socket itself (the 60 s sweep closing a dead session's socket,
 * a handshake it refuses, a force-disconnect), and socket.io-client does not reconnect after that. So a server
 * disconnect runs the same probe and, only if it resolves (the cookie now carries a live session, possibly
 * re-minted), dials once: the handshake re-runs every connect-time check. At most one redial per
 * REDIAL_MIN_GAP_MS (monotonic clock), so a server that keeps refusing a healthy session costs one probe and one
 * dial per gap. A server disconnect inside the gap, or while another probe is out, is never dropped: it arms ONE
 * deferred attempt (at the end of the gap, or REDIAL_BUSY_RETRY_MS later while a probe is out), so a redial the
 * server refused (a brief DB failure at the handshake) is retried once the gap ends instead of leaving the socket
 * down until a reload. A probe that fails transiently (no answer, 429, 5xx: the fork DB outage that made the sweep
 * close the socket in the first place) never dials either, but arms the next attempt with a doubling, jittered wait
 * (`redialBackoffMs`), so every tab comes back once the outage ends; a probe the session itself refused (the api
 * client has already re-minted or sent the tab to sign-in) arms nothing. Every other reason ("transport close", ...)
 * is left to the manager, which retries by itself.
 */
// socket.io-client 4.8.3 contract (re-verify on a bump): a refused upgrade is the manager's "reconnect_error", and
// a server DISCONNECT is the socket's "disconnect" with reason "io server disconnect" and no manager retry.
export function useSocketAuthProbe(): void {
  const socket = useAtomValue(socketAtom);
  // Refs, not effect state, so the single in-flight slot and the gap also span a socket change or StrictMode re-run.
  const inFlight = useRef(false);
  const lastRedialAt = useRef(-Infinity);

  useEffect(() => {
    if (!socket) return;
    const manager = socket.io;
    let live = true;
    let failures = 0;
    const reset = () => {
      failures = 0;
    };
    /** Consecutive redial probes that failed transiently (reset by a connect). */
    let transientFailures = 0;
    /** The single in-flight /users/me probe; `onOk` runs only when it resolves. False when one is already out. */
    const probe = (onOk?: () => void, onFail?: (error: unknown) => void): boolean => {
      if (inFlight.current) return false;
      inFlight.current = true;
      getMyInfo()
        .then(
          () => onOk?.(),
          (error: unknown) => onFail?.(error), // the api client already acted on a 401
        )
        .finally(() => {
          inFlight.current = false;
          reset();
        });
      return true;
    };
    const onReconnectError = () => {
      if (socket.connected) return;
      failures += 1;
      if (failures < SOCKET_AUTH_PROBE_AFTER) return;
      probe();
    };
    /** The one deferred redial (a server disconnect inside the gap or during a probe); null when none is armed. */
    let deferredRedial: ReturnType<typeof setTimeout> | null = null;
    const clearDeferredRedial = () => {
      if (deferredRedial !== null) clearTimeout(deferredRedial);
      deferredRedial = null;
    };
    const armDeferredRedial = (delayMs: number) => {
      if (deferredRedial !== null) return; // at most one armed
      deferredRedial = setTimeout(() => {
        deferredRedial = null;
        redial();
      }, delayMs);
    };
    const redial = () => {
      if (!live || socket.connected) return;
      const now = performance.now();
      const wait = lastRedialAt.current + REDIAL_MIN_GAP_MS - now;
      if (wait > 0) return armDeferredRedial(wait);
      const started = probe(
        () => {
          transientFailures = 0;
          if (live && !socket.connected) socket.connect();
        },
        (error) => {
          if (!live || socket.connected || !isTransientProbeFailure(error)) return;
          transientFailures += 1;
          armDeferredRedial(redialBackoffMs(transientFailures));
        },
      );
      if (started) lastRedialAt.current = now;
      else armDeferredRedial(REDIAL_BUSY_RETRY_MS); // a probe is already out: look again shortly
    };
    const onDisconnect = (reason: string) => {
      if (reason === SERVER_DISCONNECT_REASON) redial();
    };
    const onConnect = () => {
      reset();
      transientFailures = 0;
      clearDeferredRedial();
    };

    manager.on("reconnect_error", onReconnectError);
    manager.on("reconnect", reset);
    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    return () => {
      live = false;
      clearDeferredRedial();
      manager.off("reconnect_error", onReconnectError);
      manager.off("reconnect", reset);
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
    };
  }, [socket]);
}
