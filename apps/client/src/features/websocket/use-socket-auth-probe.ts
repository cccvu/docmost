// CCC (wiki-v2 #830) — NOT upstream Docmost code.
import { useEffect, useRef } from "react";
import { useAtomValue } from "jotai";
import { socketAtom } from "@/features/websocket/atoms/socket-atom.ts";
import { getMyInfo } from "@/features/user/services/user-service";

/** Consecutive failed reconnect attempts before the tab checks its own session. */
export const SOCKET_AUTH_PROBE_AFTER = 3;

/** wiki-v2 #751: the least time between two redials after a server disconnect (one probe and one dial). */
export const REDIAL_MIN_GAP_MS = 30_000;

/** The reason socket.io-client gives a DISCONNECT packet from the server (it then never reconnects by itself). */
export const SERVER_DISCONNECT_REASON = "io server disconnect";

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
 * dial per gap. A rejected probe never dials. Every other reason ("transport close", ...) is left to the manager,
 * which retries by itself.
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
    /** The single in-flight /users/me probe; `onOk` runs only when it resolves. False when one is already out. */
    const probe = (onOk?: () => void): boolean => {
      if (inFlight.current) return false;
      inFlight.current = true;
      getMyInfo()
        .then(
          () => onOk?.(),
          () => undefined, // the api client already acted on a 401; anything else: no change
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
    const onDisconnect = (reason: string) => {
      if (reason !== SERVER_DISCONNECT_REASON) return;
      const now = performance.now();
      if (now - lastRedialAt.current < REDIAL_MIN_GAP_MS) return;
      const started = probe(() => {
        if (live && !socket.connected) socket.connect();
      });
      if (started) lastRedialAt.current = now;
    };

    manager.on("reconnect_error", onReconnectError);
    manager.on("reconnect", reset);
    socket.on("connect", reset);
    socket.on("disconnect", onDisconnect);
    return () => {
      live = false;
      manager.off("reconnect_error", onReconnectError);
      manager.off("reconnect", reset);
      socket.off("connect", reset);
      socket.off("disconnect", onDisconnect);
    };
  }, [socket]);
}
