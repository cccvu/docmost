/**
 * CCC realtime integration — NOT upstream Docmost code (wiki-v2 #830, ADR 0036).
 *
 * The bounds on the /socket.io server (socket.io 4.8.3 → engine.io 6.6.13 → ws 8.23.4), the notifications and tree-event
 * socket. With ws's and socket.io's defaults alone (#830):
 * - ws answers every client ping (`autoPong`), and a client that pings without reading queues about 160 B of heap per
 *   6-byte ping (node:22, ws 8.23.4: socket-bytes.sizing.spec.ts), the gap socket-pong.ts closes on /collab (#810);
 * - ws accepts 16,384 fragments per message, its default (engine.io 6.6.13 passes its own 10,000 buffered-chunk bound,
 *   see REALTIME_MAX_BUFFERED_CHUNKS; REALTIME_MAX_FRAGMENTS caps the fragments);
 * - anyone can open a socket: the gateway authenticates only after the namespace CONNECT;
 * - a failed auth (`client.emit('Unauthorized'); client.disconnect()` in ws.gateway.ts) leaves the engine.io connection
 *   open with no time limit, because a bare `disconnect()` leaves only the namespace. A client that then writes `'3'`
 *   (an unsolicited pong refreshes engine.io's ping timer) and never reads stays up indefinitely, and can re-send
 *   CONNECT to rerun the gateway's DB liveness check at will (200 CONNECTs in one write = 200 checks, measured).
 *
 * Everything here goes through documented socket.io / engine.io / ws APIs only. Nothing replaces engine.io's ws server
 * after construction, mutates `engine.opts`, or calls `engine.init()`:
 * - REALTIME_GATEWAY_OPTIONS is spread into the gateway's `@WebSocketGateway({...})` (seam §161), so engine.io receives
 *   `wsEngine` and socket.io receives `connectTimeout` at construction (Nest passes gateway options to
 *   `new Server(httpServer, options)`);
 * - `hardenRealtimeServer` installs an `io.engine.use(...)` middleware (the upgrade gate, with the per-session connection
 *   cap), per-connection listeners on engine.io's documented socket events (`packetCreate`, `flush`, `packet`: the
 *   outbound queue and binary bounds) and an `io.use(...)` namespace middleware (one CONNECT per engine connection,
 *   closing the engine on a server namespace disconnect, and the per-session event rate in `socket.use`). It is called
 *   once, from RealtimeSocketBoundsModule's `onModuleInit`.
 *
 * The specs pin the behaviour itself (realtime-socket-bounds.spec.ts, .wiring.spec.ts), so a library upgrade that
 * changes these semantics fails CI instead of silently weakening the bounds.
 */
import { type IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import * as cookie from 'cookie';
import type { Server, Socket } from 'socket.io';
import { type ServerOptions, type WebSocket, WebSocketServer } from 'ws';
import { JwtType } from '../../core/auth/dto/jwt-payload';
import { COLLAB_WS_SERVER_OPTIONS } from '../collab-ingress/limits';
import { WS_PARTS_ERROR_CODE, wsPartsBound } from '../collab-ingress/socket-limit-log';
import { answerCollabPings } from '../collab-ingress/socket-pong';
import { type AuthCookieEnv, readDocmostAuthCookie } from '../session-cookie/docmost-auth-cookie';

/**
 * /socket.io's ws chunk bound (wiki-v2 #996): equal to engine.io 6.6.13's own `maxBufferedChunks` default, which
 * engine.io passes to its ws server. It counts the TCP reads ws holds for one unfinished frame, not WebSocket fragments
 * (REALTIME_MAX_FRAGMENTS, below). engine.io's `maxPayload` (1e6) arriving in 128-byte reads is about 7,813 reads, so an
 * honest message fits. REALTIME_WS_OPTIONS is spread last in RealtimeWsServer, so without this value /socket.io would
 * take collab's 65,536 (sized for collab's 8 MiB payload) and loosen engine.io's bound 6.5x. Because it overrides
 * engine.io's value, realtime-socket-bounds.spec.ts fails if an engine.io or ws upgrade ships a stock bound below it.
 */
export const REALTIME_MAX_BUFFERED_CHUNKS = 10_000;

/**
 * /socket.io's ws fragment bound (#1728): the frames one message may arrive in. ws holds each non-final fragment as its
 * own buffer (about 496 B resident past its payload, socket-bytes.sizing.spec.ts), so this caps that at about 32 KB a
 * connection.
 * Chromium splits a message into frames of about 64 KiB, so engine.io's `maxPayload` (1e6) arrives in at most 17; the
 * cap is at least twice 1e6 / 64 KiB (collab-ws-fragments.spec.ts). Collab's 256 is sized for its 8 MiB payload.
 */
export const REALTIME_MAX_FRAGMENTS = 64;

/**
 * The ws options /socket.io takes from /collab (limits.ts): no automatic pong (the one-in-flight pong below answers
 * instead) and deflate pinned off. Not `maxPayload`: engine.io passes its own (`maxHttpBufferSize`, 1e6), which stays.
 * The chunk and fragment bounds are /socket.io's own (REALTIME_MAX_BUFFERED_CHUNKS and REALTIME_MAX_FRAGMENTS, above),
 * not collab's 65,536 and 256.
 */
const REALTIME_WS_OPTIONS = {
  autoPong: COLLAB_WS_SERVER_OPTIONS.autoPong,
  maxFragments: REALTIME_MAX_FRAGMENTS,
  maxBufferedChunks: REALTIME_MAX_BUFFERED_CHUNKS,
  perMessageDeflate: COLLAB_WS_SERVER_OPTIONS.perMessageDeflate,
};

/**
 * The ws server engine.io builds for /socket.io (its documented `wsEngine` option: "the WebSocket server implementation
 * to use"). engine.io constructs it with `{ noServer, clientTracking, perMessageDeflate, maxPayload, maxBufferedChunks }`;
 * this merges in REALTIME_WS_OPTIONS and, through ws's public `handleUpgrade`, installs the one-in-flight pong
 * (socket-pong.ts, RFC 6455 §5.5.3) and the part-bound refusal log on each new socket before ws reads a frame from it.
 * It holds no per-server state (the refusal log reads the module-level `admittedUsers` the gate fills), so one
 * module-level class serves every server.
 */
export class RealtimeWsServer extends WebSocketServer {
  constructor(options: ServerOptions = {}, callback?: () => void) {
    super({ ...options, ...REALTIME_WS_OPTIONS } as ServerOptions, callback);
  }

  override handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    upgradeHead: Buffer,
    callback: (client: WebSocket, request: IncomingMessage) => void,
  ): void {
    super.handleUpgrade(request, socket, upgradeHead, (ws, req) => {
      answerCollabPings(ws);
      logPartsRefusal(ws, req);
      callback(ws, req);
    });
  }
}

/** The user each upgrade was admitted for, recorded by `hardenRealtimeServer`'s gate. */
const admittedUsers = new WeakMap<IncomingMessage, string>();

/**
 * One warn line when ws refuses a frame over a part bound and closes the connection (1008), which ws does without a
 * log of its own. ws emits 'error' at most once per socket, so this is one line per connection.
 */
function logPartsRefusal(ws: WebSocket, req: IncomingMessage): void {
  ws.once('error', (err: Error & { code?: string }) => {
    if (err.code !== WS_PARTS_ERROR_CODE) return;
    const bound = wsPartsBound(err);
    logger.warn(
      `WS_SOCKET_BOUND bound=${bound} user=${admittedUsers.get(req) ?? 'unknown'}: ws refused a frame (${err.message}); the /socket.io connection was closed`,
    );
  });
}

/**
 * Spread into ws.gateway.ts's `@WebSocketGateway({...})` (seam §161).
 * - `wsEngine` is engine.io's documented server option (above).
 * - `connectTimeout` is socket.io's documented server option: an engine connection that has joined no namespace by then
 *   is closed. socket.io's default is 45 s; an honest client sends its CONNECT right after the upgrade, so 10 s is ample
 *   and bounds a socket that passed the upgrade gate and then sends nothing.
 */
export const REALTIME_GATEWAY_OPTIONS: { wsEngine: typeof RealtimeWsServer; connectTimeout: number } = {
  wsEngine: RealtimeWsServer,
  connectTimeout: 10_000,
};

/**
 * The per-connection and per-session bounds below keep one authenticated client from holding unbounded server memory
 * or relay work. realtime-frame-sizes.spec.ts measures the largest honest frames against them, so a change to a value
 * here without re-measuring fails CI.
 *
 * REALTIME_OUTBOUND_QUEUE_CHARS: the characters of engine.io packets created for one connection and not yet handed to
 * its transport, past which the connection is destroyed. Above the largest honest frame (a comment event with a 1 MiB
 * request body, about 1.05 M characters), so one honest frame always fits.
 */
export const REALTIME_OUTBOUND_QUEUE_CHARS = 2 * 1024 * 1024;
/** Concurrent /socket.io connections one session (token `sub` + `sessionId`) may hold on one process. */
export const REALTIME_SOCKETS_PER_SESSION = 32;
/** One session's client events: a bucket of REALTIME_RELAY_BURST, refilled at REALTIME_RELAY_REFILL_PER_SEC. */
export const REALTIME_RELAY_BURST = 20;
export const REALTIME_RELAY_REFILL_PER_SEC = 5;
/**
 * How long a session's record outlives its last connection: the time an empty bucket takes to refill, so closing every
 * connection and reconnecting never starts a fresh burst early.
 */
export const REALTIME_SESSION_LINGER_MS = (REALTIME_RELAY_BURST / REALTIME_RELAY_REFILL_PER_SEC) * 1000;
/** A dropped-event or refused-connection line is logged at most once per this interval per key (here a session). */
export const REALTIME_DROP_LOG_INTERVAL_MS = 60_000;

const logger = new Logger('RealtimeSocketBounds');

/** The ACCESS token claims the per-session bounds key on. */
export interface RealtimeSessionClaims {
  sub: string;
  sessionId: string;
}

/**
 * Resolves with the claims when the upgrade's Cookie header carries a signature-valid ACCESS JWT that names a user and
 * a session; rejects (or throws) otherwise.
 */
export type RealtimeAccessVerifier = (cookieHeader: string | undefined) => Promise<RealtimeSessionClaims>;

export interface RealtimeHardeningDeps {
  verifyAccessToken: RealtimeAccessVerifier;
}

/** The error a refused second CONNECT ends in (the engine is closing, so socket.io sends the client no CONNECT_ERROR). */
const REALTIME_ONE_CONNECT_ERROR = 'one_connect_per_connection';
/** The error a CONNECT on an engine connection the upgrade gate never admitted ends in (fail closed). */
const REALTIME_UNGATED_ERROR = 'ungated_connection';

interface SessionRecord {
  readonly key: string;
  readonly userId: string;
  connections: number;
  tokens: number;
  refilledAt: number;
  dropped: number;
  rateLoggedAt: number;
  capLoggedAt: number;
  linger: NodeJS.Timeout | null;
}

/**
 * One server's per-session state: the connection count (the gate) and the event bucket (`socket.use`) share one record
 * per (sub, sessionId). Per session, not per user, so one token can never use up the user's other sessions' share.
 * Times read the `now` clock, `performance.now()` by default (a spec injects a fake one).
 */
export class RealtimeSessionBounds {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly byRequest = new WeakMap<IncomingMessage, SessionRecord>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Records held, lingering ones included. */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * At the gate's verdict for an upgrade: count the connection (released on its raw socket's 'close') and return
   * undefined, or return the refusal. A socket already destroyed (the client went away while the verifier ran) is
   * refused and never counted, since no 'close' is left to release it.
   */
  admit(req: IncomingMessage, claims: RealtimeSessionClaims): Error | undefined {
    const socket = req.socket;
    if (socket.destroyed) return new Error('closed');
    const key = JSON.stringify([claims.sub, claims.sessionId]);
    let rec = this.sessions.get(key);
    if (!rec) {
      rec = {
        key,
        userId: claims.sub,
        connections: 0,
        tokens: REALTIME_RELAY_BURST,
        refilledAt: this.now(),
        dropped: 0,
        rateLoggedAt: -Infinity,
        capLoggedAt: -Infinity,
        linger: null,
      };
      this.sessions.set(key, rec);
    }
    if (rec.connections >= REALTIME_SOCKETS_PER_SESSION) {
      const now = this.now();
      if (now - rec.capLoggedAt >= REALTIME_DROP_LOG_INTERVAL_MS) {
        rec.capLoggedAt = now;
        logger.warn(
          `WS_SOCKET_BOUND bound=per_session user=${rec.userId} connections=${rec.connections}: the session holds the most concurrent /socket.io connections; the upgrade was refused`,
        );
      }
      return new Error('per_session');
    }
    if (rec.linger) {
      clearTimeout(rec.linger);
      rec.linger = null;
    }
    rec.connections++;
    this.byRequest.set(req, rec);
    const counted = rec;
    socket.once('close', () => this.release(counted));
    return undefined;
  }

  /** The record of a connection the gate admitted. */
  recordOf(req: IncomingMessage): SessionRecord | undefined {
    return this.byRequest.get(req);
  }

  /** One client event against its session's bucket: true to deliver it. */
  take(rec: SessionRecord): boolean {
    const now = this.now();
    rec.tokens = Math.min(
      REALTIME_RELAY_BURST,
      rec.tokens + ((now - rec.refilledAt) * REALTIME_RELAY_REFILL_PER_SEC) / 1000,
    );
    rec.refilledAt = now;
    if (rec.tokens >= 1) {
      rec.tokens -= 1;
      return true;
    }
    rec.dropped++;
    if (now - rec.rateLoggedAt >= REALTIME_DROP_LOG_INTERVAL_MS) {
      logger.warn(
        `WS_EVENT_DROPPED reason=rate user=${rec.userId} dropped=${rec.dropped}: the session sent client events past its rate; the events were dropped`,
      );
      rec.rateLoggedAt = now;
      rec.dropped = 0;
    }
    return false;
  }

  private release(rec: SessionRecord): void {
    rec.connections--;
    if (rec.connections > 0) return;
    rec.linger = setTimeout(() => {
      if (rec.connections === 0 && this.sessions.get(rec.key) === rec) this.sessions.delete(rec.key);
    }, REALTIME_SESSION_LINGER_MS);
    rec.linger.unref();
  }
}

/** The engine.io socket members the bounds use (its documented `request` and events). */
interface EngineConnection {
  request: IncomingMessage;
  on(event: 'packetCreate' | 'packet', fn: (packet: { type: string; data?: unknown }) => void): unknown;
  on(event: 'flush', fn: () => void): unknown;
}

/** An engine.io packet's serialized size: the type character plus its data. */
const packetChars = (data: unknown): number =>
  1 + (typeof data === 'string' ? data.length : ((data as { byteLength?: number } | undefined)?.byteLength ?? 0));

/**
 * A client message the server never takes: binary data, or a socket.io BINARY_EVENT (5) / BINARY_ACK (6) header whose
 * attachments would follow. The SPA sends JSON only.
 */
const isBinaryMessage = (packet: { type: string; data?: unknown }): boolean =>
  packet.type === 'message' && (typeof packet.data !== 'string' || packet.data[0] === '5' || packet.data[0] === '6');

/**
 * Install the upgrade gate and the connection and namespace bounds on a constructed socket.io server. Call once per
 * server.
 *
 * (a) `io.engine.use`: engine.io runs its middlewares on every request and upgrade before ws builds a socket; a
 * `next(err)` aborts an upgrade with `400 Bad Request` and destroys the raw socket. The gate runs the gateway's own first
 * step (cookie parse, resolved cookie name, `verifyJwt(…, ACCESS)`: an HMAC, no DB), so no socket exists without a
 * signature-valid ACCESS JWT. Liveness (DB) and the PDP listing stay in the gateway. The verifier's result, a
 * synchronous throw included (`cookie.parse(undefined)` throws), ends in exactly one `next`: a verdict that never
 * reached `next` would leave the raw socket hanging, the very hold this gate exists to prevent. engine.io (6.6.12 and
 * later) runs its middlewares in its own promise chain: `next` only settles this middleware's promise and never
 * throws, and the upgrade continues in a later microtask, outside anything this function could catch.
 * - Node's http server removes its own 'error' listener from an upgrade's raw socket before it emits 'upgrade', and ws
 *   adds one only in `handleUpgrade`, after the verdict. So while the verifier runs, a client reset would be an
 *   uncaughtException. The gate holds an 'error' listener (destroy) from entry to the verdict and removes it just
 *   before `next`; from `next` to ws's listener runs in one microtask drain, where no socket I/O happens. Sound only
 *   while no async engine.io `allowRequest` runs after the middlewares (none is set; the spec pins it).
 * - At the verdict for an upgrade (an HTTP request carries a real ServerResponse; an upgrade carries engine.io's
 *   stand-in), the session's connection is counted, or refused past REALTIME_SOCKETS_PER_SESSION.
 *
 * (b) On each engine connection (engine.io's documented socket events):
 * - outbound: every packet created is charged on `packetCreate` and the count resets on `flush`, when the queued
 *   packets go to the transport. engine.io flushes only while the ws transport is writable, which it becomes again only
 *   when ws reports the previous batch written to the TCP socket, so a client that stops reading grows the count. Past
 *   REALTIME_OUTBOUND_QUEUE_CHARS the raw socket is destroyed at once (a graceful `conn.close()` would wait out the
 *   ping timeout with the queue held).
 * - a binary client message destroys the raw socket.
 *
 * (c) `io.use` (the main namespace, the only one the SPA uses):
 * - one CONNECT per engine connection. An honest socket.io client sends one, and after a server disconnect it closes
 *   its engine and opens a new one. A second CONNECT closes the engine connection and is refused, so a client cannot
 *   rerun the gateway's DB liveness check on one connection.
 * - every client event passes the session's bucket in `socket.use`, before any handler; one over the rate is dropped
 *   (never passed to `next` with an error: socket.io emits that as the socket's 'error' event, which has no listener).
 * - a server namespace disconnect (the gateway's failed-auth `client.disconnect()`) closes the engine connection too.
 *   The listener is registered here, before socket.io emits `connection`, so it is in place even when the gateway
 *   rejects synchronously. `conn.close()` flushes the queued `Unauthorized` and DISCONNECT packets first; a client that
 *   never reads is still ended by the ping timeout, because a closing engine socket ignores pongs.
 */
export function hardenRealtimeServer(io: Server, deps: RealtimeHardeningDeps): void {
  const sessions = new RealtimeSessionBounds();
  io.engine.use((req: IncomingMessage, res: unknown, next: (err?: Error) => void) => {
    const upgrade = !(res instanceof ServerResponse);
    const socket = req.socket;
    const onError = (): void => {
      socket.destroy();
    };
    if (upgrade) socket.on('error', onError);
    // the verifier runs inside a then, so a synchronous throw becomes the rejection; the catch takes a throw in either
    // branch, so the last then calls next exactly once
    void Promise.resolve()
      .then(() => deps.verifyAccessToken(req.headers?.cookie))
      .then(
        (claims) => {
          if (!upgrade) return undefined;
          const refused = sessions.admit(req, claims);
          if (!refused) admittedUsers.set(req, claims.sub);
          return refused;
        },
        () => new Error('unauthorized'),
      )
      .catch(() => new Error('unauthorized'))
      .then((err) => {
        if (upgrade) socket.removeListener('error', onError);
        next(err);
      });
  });

  const bounded = new WeakSet<EngineConnection>();
  const bound = (conn: EngineConnection, kind: 'outbound' | 'binary', detail: string): void => {
    if (bounded.has(conn)) return;
    bounded.add(conn);
    logger.warn(
      `WS_SOCKET_BOUND bound=${kind} user=${sessions.recordOf(conn.request)?.userId ?? 'unknown'}${detail}: the /socket.io connection was destroyed`,
    );
    conn.request.socket.destroy();
  };
  io.engine.on('connection', (conn: EngineConnection) => {
    let queued = 0;
    conn.on('packetCreate', (packet) => {
      queued += packetChars(packet.data);
      if (queued > REALTIME_OUTBOUND_QUEUE_CHARS) bound(conn, 'outbound', ` queued=${queued}`);
    });
    conn.on('flush', () => {
      queued = 0;
    });
    conn.on('packet', (packet) => {
      if (isBinaryMessage(packet)) bound(conn, 'binary', '');
    });
  });

  const connects = new WeakMap<object, number>();
  io.use((socket: Socket, next: (err?: Error) => void) => {
    const conn = socket.conn;
    const seen = (connects.get(conn) ?? 0) + 1;
    connects.set(conn, seen);
    if (seen > 1) {
      conn.close();
      next(new Error(REALTIME_ONE_CONNECT_ERROR));
      return;
    }
    const rec = sessions.recordOf(socket.request);
    if (!rec) {
      conn.close();
      next(new Error(REALTIME_UNGATED_ERROR));
      return;
    }
    socket.use((_event, deliver) => {
      if (bounded.has(conn as unknown as EngineConnection) || !sessions.take(rec)) return;
      deliver();
    });
    socket.once('disconnect', (reason: string) => {
      if (reason === 'server namespace disconnect') conn.close();
    });
    next();
  });
}

/**
 * The production verifier: exactly the gateway's first step (ws.gateway.ts `handleConnection`), with the same `cookie`
 * import, the resolved cookie name (`__Host-authToken` over https, #310), and the ACCESS token type. A parity fitness
 * (realtime-socket-bounds.fitness.spec.ts) pins that the gateway still authenticates this way. A token without a
 * string `sub` and `sessionId` is refused: the gateway refuses it too (`isSessionLive` needs the session), and the
 * per-session bounds key on both.
 */
export function realtimeAccessVerifier(
  tokenService: { verifyJwt(token: string, tokenType: string): Promise<unknown> },
  env: AuthCookieEnv,
): RealtimeAccessVerifier {
  return async (cookieHeader) => {
    const cookies = cookie.parse(cookieHeader);
    const payload = await tokenService.verifyJwt(readDocmostAuthCookie(cookies, env), JwtType.ACCESS);
    const { sub, sessionId } = (payload ?? {}) as { sub?: unknown; sessionId?: unknown };
    if (typeof sub !== 'string' || !sub || typeof sessionId !== 'string' || !sessionId) {
      throw new Error('the token names no user or session');
    }
    return { sub, sessionId };
  };
}
