import { EventEmitter } from 'node:events';
import {
  Agent,
  createServer,
  get as httpGet,
  type IncomingMessage,
  request as httpRequest,
  type Server as HttpServer,
} from 'node:http';
import { connect, type AddressInfo, type Socket as NetSocket } from 'node:net';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Server, type Socket } from 'socket.io';
import { WebSocket, WebSocketServer } from 'ws';
import { TokenService } from '../../core/auth/services/token.service';
import {
  hardenRealtimeServer,
  REALTIME_GATEWAY_OPTIONS,
  REALTIME_MAX_BUFFERED_CHUNKS,
  REALTIME_MAX_FRAGMENTS,
  REALTIME_OUTBOUND_QUEUE_CHARS,
  REALTIME_RELAY_BURST,
  REALTIME_RELAY_REFILL_PER_SEC,
  REALTIME_SESSION_LINGER_MS,
  REALTIME_SOCKETS_PER_SESSION,
  type RealtimeAccessVerifier,
  realtimeAccessVerifier,
  RealtimeSessionBounds,
  RealtimeWsServer,
} from './realtime-socket-bounds';

/**
 * CCC spec (#830, ADR 0036) — NOT upstream Docmost code.
 *
 * The /socket.io bounds against a REAL socket.io 4.8.3 server (engine.io 6.6.13, ws 8.23.4) on a node http server, driven
 * by raw TCP and ws clients that behave as an attacker would (never read, ping-flood, fragment, re-send CONNECT). Each
 * case runs once on the hardened server (REALTIME_GATEWAY_OPTIONS + hardenRealtimeServer, as the gateway and
 * RealtimeSocketBoundsModule build it) and, where it is meaningful, once on a stock server as a control that reproduces
 * the bug, so a spec that stopped exercising the bound would show it.
 *
 * The test reaches into engine.io internals (`transport.socket`, the server's ws) only to OBSERVE: the code under test
 * uses documented options and middlewares only.
 */
const SECRET = 'realtime-spec-secret';
const env = {
  isHttps: () => false, // the cookie is `authToken` (docmost-auth-cookie.ts)
  getCookieExpiresIn: () => new Date(Date.now() + 60_000),
  getAppSecret: () => SECRET,
};
const jwt = new JwtService({ secret: SECRET });
const verifier = realtimeAccessVerifier(new TokenService(jwt, env as any), env);
const accessToken = (over: Record<string, unknown> = {}) =>
  jwt.sign({ sub: 'u1', workspaceId: 'w1', type: 'access', sessionId: 's1', ...over });
const VALID_COOKIE = `theme=dark; authToken=${accessToken()}`;

const MiB = 1024 * 1024;
const PING_PAYLOAD = 125;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 2000, what = 'condition'): Promise<void> {
  const end = performance.now() + ms;
  while (!pred()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** One masked client frame (mask 0: the payload as is). */
function frame(opcode: number, payload: Buffer | string, fin = true): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const b0 = (fin ? 0x80 : 0) | opcode;
  let head: Buffer;
  if (data.length < 126) head = Buffer.from([b0, 0x80 | data.length]);
  else if (data.length < 0x10000) head = Buffer.from([b0, 0x80 | 126, data.length >> 8, data.length & 0xff]);
  else {
    head = Buffer.alloc(10);
    head[0] = b0;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([head, Buffer.alloc(4), data]);
}
const text = (s: string) => frame(0x1, s);
const pingFrame = () => frame(0x9, Buffer.alloc(PING_PAYLOAD, 0x61));

// --- process-level errors: nothing may escape the gate ------------------------------------------------------------
const escaped: unknown[] = [];
const onEscape = (e: unknown) => escaped.push(e);
beforeAll(() => {
  process.on('uncaughtException', onEscape);
  process.on('unhandledRejection', onEscape);
});
afterAll(() => {
  process.off('uncaughtException', onEscape);
  process.off('unhandledRejection', onEscape);
});

// --- the server rig -------------------------------------------------------------------------------------------------
interface RigOptions {
  hardened: boolean;
  connectTimeout?: number;
  pingInterval?: number;
  pingTimeout?: number;
  onConnection?: (socket: Socket) => unknown;
  /** engine.io transports (default: websocket only, as ws.gateway.ts sets) */
  transports?: Array<'polling' | 'websocket'>;
  /** the hardened gate's verifier (default: the production verifier) */
  verify?: RealtimeAccessVerifier;
  /** a control's own engine middleware in place of the hardening's gate */
  gate?: (req: IncomingMessage, res: unknown, next: (err?: Error) => void) => void;
}
interface Rig {
  io: Server;
  http: HttpServer;
  port: number;
  url: string;
  engineSockets: any[];
  upgradeSockets: NetSocket[];
  connectionErrors: number;
  handlerRuns: number;
  /** every argument the hardened gate passed to engine.io's real `next` */
  gateNext: Array<Error | undefined>;
}
const rigs: Rig[] = [];
const clients: Array<NetSocket | WebSocket> = [];

const closeClient = (c: NetSocket | WebSocket): void => {
  if (c instanceof WebSocket) c.terminate();
  else c.destroy();
};
const timers: NodeJS.Timeout[] = [];

async function rig(o: RigOptions): Promise<Rig> {
  const http = createServer();
  const io = new Server(http, {
    cors: { origin: '*' },
    transports: o.transports ?? ['websocket'],
    ...(o.hardened ? REALTIME_GATEWAY_OPTIONS : {}),
    ...(o.connectTimeout ? { connectTimeout: o.connectTimeout } : {}),
    pingInterval: o.pingInterval ?? 10_000,
    pingTimeout: o.pingTimeout ?? 10_000,
  });
  const r: Rig = { io, http, port: 0, url: '', engineSockets: [], upgradeSockets: [], connectionErrors: 0, handlerRuns: 0, gateNext: [] };
  if (o.hardened) {
    // observation only: the gate is registered on the real engine, and each `next` it calls is recorded on its way there
    const engine = io.engine as any;
    engine.use = (fn: (req: unknown, res: unknown, next: (err?: Error) => void) => void) =>
      engine.constructor.prototype.use.call(engine, (req: unknown, res: unknown, next: (err?: Error) => void) =>
        fn(req, res, (err?: Error) => {
          r.gateNext.push(err);
          next(err);
        }),
      );
    hardenRealtimeServer(io, { verifyAccessToken: o.verify ?? verifier });
    delete engine.use;
  }
  if (o.gate) io.engine.use(o.gate as any);
  // observation and cleanup only: an upgrade socket is outside the http server's connection tracking (and half-open)
  http.on('upgrade', (_req, socket: NetSocket) => r.upgradeSockets.push(socket));
  io.engine.on('connection', (s: unknown) => r.engineSockets.push(s));
  io.engine.on('connection_error', () => r.connectionErrors++);
  io.on('connection', (s) => {
    r.handlerRuns++;
    o.onConnection?.(s);
  });
  await new Promise<void>((res) => http.listen(0, '127.0.0.1', () => res()));
  r.port = (http.address() as AddressInfo).port;
  r.url = `ws://127.0.0.1:${r.port}/socket.io/?EIO=4&transport=websocket`;
  rigs.push(r);
  return r;
}

afterEach(async () => {
  for (const t of timers.splice(0)) clearInterval(t);
  for (const c of clients.splice(0)) closeClient(c);
  for (const r of rigs.splice(0)) {
    for (const s of r.upgradeSockets) s.destroy();
    r.http.closeAllConnections?.();
    await r.io.close();
  }
  expect(escaped).toEqual([]);
});

/** A raw TCP client that sends a socket.io websocket upgrade and records every byte it reads. */
interface RawClient {
  sock: NetSocket;
  rx: () => string;
  status: () => string;
  closed: Promise<number>; // ms after the upgrade request was written
}
function rawUpgrade(port: number, cookieHeader?: string, path = '/socket.io/'): RawClient {
  const sock = connect(port, '127.0.0.1');
  clients.push(sock);
  sock.on('error', () => undefined);
  let rx = Buffer.alloc(0);
  sock.on('data', (d: Buffer) => (rx = Buffer.concat([rx, d])));
  const start = performance.now();
  const closed = new Promise<number>((r) => sock.once('close', () => r(performance.now() - start)));
  sock.write(
    `GET ${path}?EIO=4&transport=websocket HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
      (cookieHeader === undefined ? '' : `Cookie: ${cookieHeader}\r\n`) +
      '\r\n',
  );
  return {
    sock,
    rx: () => rx.toString('latin1'),
    status: () => rx.toString('latin1').split('\r\n')[0],
    closed,
  };
}
/** Upgrade, then wait for engine.io's open packet. */
async function openedRaw(r: Rig, cookieHeader = VALID_COOKIE): Promise<RawClient> {
  const c = rawUpgrade(r.port, cookieHeader);
  await until(() => c.rx().includes('0{"sid"'), 2000, 'the engine.io open packet');
  expect(c.status()).toBe('HTTP/1.1 101 Switching Protocols');
  return c;
}
/** A reading ws client; resolves once engine.io's open packet arrived. */
async function openedWs(r: Rig, cookieHeader = VALID_COOKIE) {
  const ws = new WebSocket(r.url, { headers: { cookie: cookieHeader } });
  clients.push(ws);
  ws.on('error', () => undefined);
  const messages: string[] = [];
  let closeCode: number | null = null;
  ws.on('message', (d) => messages.push(d.toString()));
  ws.on('close', (code) => (closeCode = code));
  await until(() => messages.some((m) => m.startsWith('0{')), 2000, 'the engine.io open packet');
  return { ws, messages, closeCode: () => closeCode };
}

// A gateway-style failed auth (ws.gateway.ts handleConnection's catch), after an async verify.
const gatewayRejectAsync = async (s: Socket) => {
  await sleep(5);
  s.emit('Unauthorized');
  s.disconnect();
};

describe('#830 the engine middleware gate on a real engine (exactly one next per request)', () => {
  const throwsSync: RealtimeAccessVerifier = () => {
    throw new TypeError('boom');
  };
  const rejects: RealtimeAccessVerifier = async () => {
    throw new Error('bad');
  };

  it('the production verifier rejects a request with no Cookie header (cookie.parse(undefined) throws)', async () => {
    await expect(verifier(undefined)).rejects.toBeInstanceOf(TypeError); // the hazard the gate must contain
  });

  it.each([
    ['a verifier that throws synchronously', throwsSync, 'a=b'],
    ['a verifier that rejects', rejects, 'a=b'],
    ['the production verifier with no Cookie header', verifier, undefined],
  ])('%s: the gate calls next(err) once, and engine.io answers 400 and destroys the socket', async (_name, verify, cookieHeader) => {
    const r = await rig({ hardened: true, verify });
    const c = rawUpgrade(r.port, cookieHeader);
    await c.closed;
    await sleep(20); // room for a late second call
    expect(r.gateNext).toHaveLength(1);
    expect(r.gateNext[0]).toBeInstanceOf(Error);
    expect(c.status()).toBe('HTTP/1.1 400 Bad Request');
    expect(r.connectionErrors).toBe(1);
    expect(r.engineSockets).toHaveLength(0);
  });

  it('a verifier that resolves: the gate calls next() once, and engine.io upgrades (101)', async () => {
    const r = await rig({ hardened: true, verify: async () => ({ sub: 'u1', sessionId: 's1' }) });
    const c = await openedRaw(r, 'a=b');
    await sleep(20);
    expect(r.gateNext).toHaveLength(1);
    expect(r.gateNext[0]).toBeUndefined();
    expect(c.status()).toBe('HTTP/1.1 101 Switching Protocols');
    expect(r.io.engine.clientsCount).toBe(1);
  });
});

describe('#830 the upgrade gate on a real socket.io server', () => {
  const refused: Array<[string, string | undefined]> = [
    ['no Cookie header', undefined],
    ['a Cookie header without the auth cookie', 'theme=dark'],
    ['a bad signature', `authToken=${new JwtService({ secret: 'not-the-secret' }).sign({ sub: 'u1', type: 'access' })}`],
    ['a wrong token type (collab)', `authToken=${accessToken({ type: 'collab' })}`],
  ];

  it.each(refused)('%s: 400 within 1 s, the raw socket destroyed, no engine connection', async (_name, cookieHeader) => {
    const r = await rig({ hardened: true });
    const c = rawUpgrade(r.port, cookieHeader);
    const ms = await c.closed;
    expect(ms).toBeLessThan(1000);
    expect(c.status()).toBe('HTTP/1.1 400 Bad Request');
    expect(c.sock.destroyed).toBe(true);
    expect(r.io.engine.clientsCount).toBe(0);
    expect(r.engineSockets).toHaveLength(0);
    expect(r.connectionErrors).toBe(1);
    expect(r.handlerRuns).toBe(0);
  });

  it('control: the stock server upgrades a request with no Cookie header (101, an engine connection)', async () => {
    const r = await rig({ hardened: false });
    const c = await openedRaw(r, undefined);
    expect(c.status()).toBe('HTTP/1.1 101 Switching Protocols');
    expect(r.io.engine.clientsCount).toBe(1);
  });

  it('control: a gate that does not catch the rejection never answers (the socket hangs)', async () => {
    const naiveEscapes: unknown[] = [];
    const r = await rig({
      hardened: false,
      gate: (req, _res, next) => {
        verifier(req.headers.cookie).then(() => next(), (e) => naiveEscapes.push(e)); // rejection dropped: next never runs
      },
    });
    const c = rawUpgrade(r.port, undefined);
    await sleep(1000);
    expect(c.rx()).toBe('');
    expect(c.sock.destroyed).toBe(false);
    expect(naiveEscapes).toHaveLength(1);
  });

  it('a valid ACCESS cookie: 101, and the namespace connection handler runs once', async () => {
    const r = await rig({ hardened: true });
    const c = await openedRaw(r);
    c.sock.write(text('40'));
    await until(() => c.rx().includes('40{"sid"'), 2000, 'the CONNECT ack');
    expect(r.handlerRuns).toBe(1);
    await sleep(100);
    expect(r.io.engine.clientsCount).toBe(1);
  });

  // engine.io before 6.6.12: an upgrade engine.io does not serve waits for its destroy timer,
  // and before the fix nothing listened for 'error' on it meanwhile, so a client's TCP reset was an uncaughtException.
  it('an upgrade outside /socket.io that the client resets raises no uncaughtException', async () => {
    const r = await rig({ hardened: true });
    for (let i = 0; i < 20; i++) {
      const c = rawUpgrade(r.port, VALID_COOKIE, '/elsewhere/');
      await until(() => r.upgradeSockets.length === i + 1, 2000, 'the server to take the upgrade');
      const serverClosed = new Promise<void>((res) => r.upgradeSockets[i].once('close', () => res()));
      c.sock.resetAndDestroy();
      await serverClosed;
    }
    await sleep(50);
    expect(escaped).toEqual([]);
    expect(r.engineSockets).toHaveLength(0);
  });
});

describe('#830 ws transport bounds (RealtimeWsServer)', () => {
  it('engine.io builds its ws server from RealtimeWsServer: one-in-flight pong, its own fragment cap, engine.io chunk cap and maxPayload', async () => {
    const r = await rig({ hardened: true });
    const wss = (r.io.engine as any).ws as WebSocketServer;
    expect(wss).toBeInstanceOf(RealtimeWsServer);
    expect(REALTIME_MAX_BUFFERED_CHUNKS).toBe(10_000); // engine.io 6.6.13's own default (#996), not collab's 65,536
    expect(REALTIME_MAX_FRAGMENTS).toBe(64); // #1728: sized for engine.io's 1e6 maxPayload, not collab's 256
    expect(wss.options).toMatchObject({
      autoPong: false,
      maxFragments: REALTIME_MAX_FRAGMENTS,
      maxBufferedChunks: REALTIME_MAX_BUFFERED_CHUNKS,
      perMessageDeflate: false,
      maxPayload: 1e6, // engine.io's maxHttpBufferSize, not collab's 8 MiB
      noServer: true,
      clientTracking: false,
    });
    expect(REALTIME_GATEWAY_OPTIONS).toEqual({ wsEngine: RealtimeWsServer, connectTimeout: 10_000 });
    expect(r.io.connectTimeout()).toBe(10_000);
  });

  // RealtimeWsServer spreads REALTIME_MAX_BUFFERED_CHUNKS over what engine.io passes, so an engine.io or ws upgrade that
  // tightened the stock bound would be loosened back with every other case green. ws reads the option as `n | 0` and
  // treats 0 as no bound, so the stock bound is read the same way (never a bare Math.min, where 0 would win).
  it("the chunk bound is at most the installed engine.io's own (its default, as its ws server reads it)", async () => {
    const r = await rig({ hardened: false });
    const stockWs = (r.io.engine as any).ws as WebSocketServer;
    expect(stockWs).not.toBeInstanceOf(RealtimeWsServer); // anti-vacuity: engine.io's own wsEngine and options
    const stock = (stockWs.options as { maxBufferedChunks?: number }).maxBufferedChunks! | 0;
    const stockBound = stock > 0 ? stock : Infinity;
    expect(REALTIME_MAX_BUFFERED_CHUNKS).toBeGreaterThan(0);
    expect(REALTIME_MAX_BUFFERED_CHUNKS).toBeLessThanOrEqual(stockBound);
  });

  const PINGS = 10_000;
  async function pingFlood(hardened: boolean) {
    const r = await rig({ hardened });
    const c = await openedRaw(r);
    c.sock.pause(); // never reads again
    const serverWs = r.engineSockets[0].transport.socket as WebSocket;
    serverWs.send(Buffer.alloc(16 * MiB)); // the client stopped reading: the server's socket is backed up
    await sleep(50);
    const backlog = serverWs.bufferedAmount;
    expect(backlog).toBeGreaterThan(0);
    const pong = jest.spyOn(serverWs, 'pong');
    let seen = 0;
    serverWs.on('ping', () => seen++);
    const batch = Buffer.concat(Array.from({ length: 500 }, pingFrame));
    for (let i = 0; i < PINGS / 500; i++) c.sock.write(batch);
    // every ping read, or the engine connection gone (the stock engine's ws terminates the socket, below)
    await until(() => seen >= PINGS || r.io.engine.clientsCount === 0, 10_000, 'the server to read every ping or close');
    return { r, serverWs, seen, pongs: pong.mock.calls.length, growth: serverWs.bufferedAmount - backlog };
  }

  it('a non-reading client ping-flooding holds at most one pong in flight, and stays connected', async () => {
    const { r, serverWs, seen, pongs, growth } = await pingFlood(true);
    expect(seen).toBe(PINGS);
    expect(pongs).toBe(1);
    expect(growth).toBeLessThanOrEqual(2 + PING_PAYLOAD);
    expect(serverWs.readyState).toBe(WebSocket.OPEN);
    expect(r.io.engine.clientsCount).toBe(1);
    expect(r.engineSockets[0].readyState).toBe('open');
  }, 15_000);

  // ws 8.23.0 added `maxPendingAutoPongs` (default 60): with autoPong on, a ping that finds 60 automatic pongs not yet
  // written terminates the socket. So the stock engine no longer queues one pong per ping; it queues 60 and then drops
  // the connection, a bound that also ends an honest-but-slow client. The hardened server answers the same flood with
  // one pong and keeps the socket (above), which is what makes that assertion non-vacuous.
  it("control: the stock engine queues 60 pongs (ws 8.23's maxPendingAutoPongs default), then terminates the connection", async () => {
    const { r, serverWs, seen, pongs } = await pingFlood(false);
    expect(pongs).toBe(60);
    expect(seen).toBeGreaterThan(60); // ws read the 61st ping, the one that terminated
    expect(seen).toBeLessThan(PINGS);
    await until(() => serverWs.readyState === WebSocket.CLOSED, 2000, 'the server ws to close');
    expect(r.io.engine.clientsCount).toBe(0);
    expect(r.engineSockets[0].readyState).toBe('closed');
  }, 15_000);

  /** A connected client sends one socket.io event `e` whose message is split into `fragments` ws frames. */
  async function sendFragments(hardened: boolean, fragments: number) {
    const received: string[] = [];
    const r = await rig({ hardened, onConnection: (s) => s.on('e', (d: string) => received.push(d)) });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => c.messages.some((m) => m.startsWith('40{')), 1000, 'the CONNECT ack');
    c.ws.send('42["e","', { fin: false });
    for (let i = 1; i < fragments - 1; i++) c.ws.send('x', { fin: false });
    c.ws.send('"]', { fin: true });
    await until(() => c.closeCode() !== null || received.length > 0, 2000, 'the server to close or receive');
    return { closeCode: c.closeCode(), received };
  }

  const MAX = REALTIME_MAX_FRAGMENTS;

  it(`a message in ${MAX + 1} fragments is refused (ws closes 1008, nothing delivered, one warn line); ${MAX} is received`, async () => {
    const log = warnings();
    try {
      const over = await sendFragments(true, MAX + 1);
      expect(over.closeCode).toBe(1008); // ws's code for WS_ERR_TOO_MANY_BUFFERED_PARTS
      expect(over.received).toEqual([]);
      expect(log.lines('WS_SOCKET_BOUND')).toEqual([
        expect.stringMatching(/^WS_SOCKET_BOUND bound=fragments user=u1: ws refused a frame \(Too many message fragments\)/),
      ]);
      const at = await sendFragments(true, MAX);
      expect(at.closeCode).toBeNull();
      expect(at.received).toEqual(['x'.repeat(MAX - 2)]);
      expect(log.lines('WS_SOCKET_BOUND')).toHaveLength(1);
    } finally {
      log.restore();
    }
  });

  it('a frame ws refuses for another reason (invalid UTF-8, closed 1007) logs no WS_SOCKET_BOUND line', async () => {
    const log = warnings();
    try {
      const r = await rig({ hardened: true });
      const c = await openedWs(r);
      c.ws.send('40');
      await until(() => c.messages.some((m) => m.startsWith('40{')), 1000, 'the CONNECT ack');
      c.ws.send(Buffer.from([0x34, 0x32, 0xff, 0xfe]), { binary: false }); // a text frame that is not UTF-8
      await until(() => c.closeCode() !== null, 2000, 'the server to close');
      expect(c.closeCode()).toBe(1007); // ws's code for WS_ERR_INVALID_UTF8
      await until(() => r.io.engine.clientsCount === 0, 2000, 'the engine connection to close');
      expect(log.lines('WS_SOCKET_BOUND')).toEqual([]);
    } finally {
      log.restore();
    }
  });

  it(`control: the stock engine accepts a message in ${MAX + 1} fragments`, async () => {
    const over = await sendFragments(false, MAX + 1);
    expect(over.closeCode).toBeNull();
    expect(over.received).toEqual(['x'.repeat(MAX - 1)]);
  });

  /**
   * #996: a connected client sends one socket.io event `e` as ONE text frame of exactly engine.io's maxPayload (1e6 B,
   * the largest message the ws server takes), cut into TCP writes of `chunk` bytes. Nagle is off and each write is read
   * by the server (its own TCP socket's 'data', counted after ws's listener) before the next is sent, so ws holds exactly
   * one buffered chunk per write for the unfinished frame: the quantity `maxBufferedChunks` bounds.
   */
  const ENGINE_MAX_PAYLOAD = 1e6;
  async function sendFrameInWrites(chunk: number) {
    const received: string[] = [];
    const r = await rig({ hardened: true, pingInterval: 60_000, onConnection: (s) => s.on('e', (d: string) => received.push(d)) });
    const c = await openedRaw(r);
    c.sock.setNoDelay(true);
    c.sock.write(text('40'));
    await until(() => c.rx().includes('40{"sid"'), 2000, 'the CONNECT ack');
    const serverWs = r.engineSockets[0].transport.socket as WebSocket;
    expect((serverWs as any)._socket).toBe(r.upgradeSockets[0]); // the TCP socket ws reads from
    const errors: Array<Error & { code?: string }> = [];
    let reads = 0;
    let readsAtError: number | null = null;
    serverWs.on('error', (e) => {
      errors.push(e);
      readsAtError ??= reads;
    });
    let readBytes = 0;
    let waiting: { bytes: number; resolve: () => void } | null = null;
    let serverClosed = false;
    const release = (): void => {
      const w = waiting;
      waiting = null;
      w?.resolve();
    };
    r.upgradeSockets[0].on('data', (d: Buffer) => {
      reads++;
      readBytes += d.length;
      if (waiting && readBytes >= waiting.bytes) release();
    });
    r.upgradeSockets[0].once('close', () => {
      serverClosed = true; // a refused frame: stop writing instead of waiting for a read that never comes
      release();
    });
    const body = 'x'.repeat(ENGINE_MAX_PAYLOAD - '42["e",""]'.length);
    const bytes = frame(0x1, `42["e","${body}"]`);
    expect(bytes.length).toBe(14 + ENGINE_MAX_PAYLOAD); // 64-bit length + mask
    let writes = 0;
    for (let at = 0; at < bytes.length && !serverClosed; at += chunk) {
      const part = bytes.subarray(at, at + chunk);
      const want = readBytes + part.length;
      const read = new Promise<void>((resolve) => (waiting = { bytes: want, resolve }));
      c.sock.write(part);
      writes++;
      await read;
    }
    await until(() => received.length > 0 || r.io.engine.clientsCount === 0, 2000, 'the server to receive or close');
    return { r, c, serverWs, errors, received, writes, reads, readsAtError, body };
  }

  it('the largest message engine.io takes (1e6 B) in 128-byte reads (7,813 held chunks) is received, and the socket stays open', async () => {
    const log = warnings();
    let bounds: string[] = [];
    const { r, serverWs, errors, received, writes, reads, body } = await sendFrameInWrites(128).finally(() => {
      bounds = log.lines('WS_SOCKET_BOUND');
      log.restore();
    });
    expect(bounds).toEqual([]);
    expect(errors).toEqual([]);
    expect(received).toEqual([body]);
    expect(serverWs.readyState).toBe(WebSocket.OPEN);
    expect(r.io.engine.clientsCount).toBe(1);
    expect(writes).toBe(7_813);
    expect(reads).toBe(writes); // one read per write: the held-chunk count is exact
    expect(writes).toBeLessThan(REALTIME_MAX_BUFFERED_CHUNKS);
  }, 30_000);

  it('the same frame in 10,001 reads is refused at read 10,001: ws closes 1008 (Too many buffered chunks), nothing delivered, one warn line', async () => {
    const log = warnings();
    let bounds: string[] = [];
    const { r, c, errors, received, writes, reads, readsAtError } = await sendFrameInWrites(100).finally(() => {
      bounds = log.lines('WS_SOCKET_BOUND');
      log.restore();
    });
    expect(bounds).toEqual([
      expect.stringMatching(/^WS_SOCKET_BOUND bound=buffered_chunks user=u1: ws refused a frame \(Too many buffered chunks\)/),
    ]);
    expect(writes).toBe(10_001);
    expect(reads).toBe(writes);
    expect(received).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'WS_ERR_TOO_MANY_BUFFERED_PARTS', message: 'Too many buffered chunks' });
    await c.closed;
    expect(c.rx()).toContain('\x88\x02\x03\xf0'); // the server's close frame, code 1008
    await until(() => r.io.engine.clientsCount === 0, 2000, 'the engine connection to close');
    expect(writes).toBe(REALTIME_MAX_BUFFERED_CHUNKS + 1);
    // the error fires on the read that finds the bound full, not earlier (writes alone would allow any earlier read)
    expect(readsAtError).toBe(10_001);
    expect(readsAtError).toBe(REALTIME_MAX_BUFFERED_CHUNKS + 1);
  }, 30_000);
});

describe('#830 a failed namespace auth closes the engine connection', () => {
  it('a reading client gets Unauthorized and DISCONNECT, then the engine closes', async () => {
    const r = await rig({ hardened: true, onConnection: gatewayRejectAsync });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => c.closeCode() !== null, 2000, 'the client to see the close');
    expect(c.messages).toEqual(expect.arrayContaining(['42["Unauthorized"]', '41']));
    expect(c.messages.indexOf('41')).toBeGreaterThan(c.messages.indexOf('42["Unauthorized"]'));
    await until(() => r.io.engine.clientsCount === 0, 1000, 'the engine connection to close');
  });

  async function pongOnlyClient(hardened: boolean) {
    const r = await rig({ hardened, onConnection: gatewayRejectAsync, pingInterval: 100, pingTimeout: 100 });
    const c = await openedRaw(r);
    c.sock.write(text('40'));
    await until(() => r.handlerRuns === 1, 1000, 'the gateway handler');
    c.sock.pause(); // never reads again; keeps writing unsolicited pongs, which refresh engine.io's ping timer
    timers.push(setInterval(() => c.sock.writable && c.sock.write(text('3')), 50));
    return r;
  }

  it('a client that only writes "3" and never reads is closed', async () => {
    const r = await pongOnlyClient(true);
    await until(() => r.io.engine.clientsCount === 0, 1000, 'the engine connection to close');
    expect(r.engineSockets[0].readyState).toBe('closed');
  });

  it('control: on the stock server it outlives five ping windows', async () => {
    const r = await pongOnlyClient(false);
    await sleep(1000);
    expect(r.io.engine.clientsCount).toBe(1);
    expect(r.engineSockets[0].readyState).toBe('open');
  });

  const syncReject = (s: Socket) => {
    s.emit('Unauthorized');
    s.disconnect();
  };
  const throwAfterUserId = async (s: Socket) => {
    try {
      s.data.userId = 'u1';
      await Promise.reject(new Error('the PDP listing threw'));
    } catch {
      s.emit('Unauthorized');
      s.disconnect();
    }
  };

  it.each([
    ['a synchronous gateway reject', syncReject],
    ['a throw after data.userId is set', throwAfterUserId],
  ])('%s closes the engine', async (_name, onConnection) => {
    const r = await rig({ hardened: true, onConnection });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => r.handlerRuns === 1, 1000, 'the gateway handler');
    await until(() => r.io.engine.clientsCount === 0, 1000, 'the engine connection to close');
  });

  it.each([
    ['a synchronous gateway reject', syncReject],
    ['a throw after data.userId is set', throwAfterUserId],
  ])('control: on the stock server %s leaves the engine open', async (_name, onConnection) => {
    const r = await rig({ hardened: false, onConnection });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => r.handlerRuns === 1, 1000, 'the gateway handler');
    await sleep(300);
    expect(r.io.engine.clientsCount).toBe(1);
  });

  it('a client that authenticates stays connected', async () => {
    const r = await rig({ hardened: true, onConnection: (s) => s.join('user-u1') });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => c.messages.some((m) => m.startsWith('40{"sid"')), 1000, 'the CONNECT ack');
    await sleep(300);
    expect(r.io.engine.clientsCount).toBe(1);
    expect(c.closeCode()).toBeNull();
  });
});

describe('#830 one CONNECT per engine connection', () => {
  async function burst(hardened: boolean) {
    const r = await rig({ hardened, onConnection: gatewayRejectAsync });
    const c = await openedRaw(r);
    c.sock.write(Buffer.concat(Array.from({ length: 200 }, () => text('40')))); // one write
    await sleep(300);
    return { r, c };
  }

  it('200 CONNECTs in one write run the gateway handler at most once, and the engine closes', async () => {
    const { r, c } = await burst(true);
    expect(r.handlerRuns).toBeLessThanOrEqual(1);
    await until(() => r.io.engine.clientsCount === 0, 1000, 'the engine connection to close');
    // the engine closes (a ws close frame). Whether the first CONNECT was acked first depends on how the kernel
    // splits the write into reads, so only the bound is asserted (#865).
    expect(c.rx()).toContain('\x88');
  });

  it.each([true, false])('a CONNECT after a client namespace disconnect (hardened: %s)', async (hardened) => {
    const r = await rig({ hardened, onConnection: (s) => s.join('user-u1') });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => c.messages.some((m) => m.startsWith('40{')), 1000, 'the CONNECT ack');
    c.ws.send('41'); // the client leaves the namespace, keeping its engine connection
    await sleep(50);
    // #865: a client namespace leave is not a server namespace disconnect, so even the hardened server keeps the
    // engine connection open until the second CONNECT (pins the reason check in installRealtimeSocketBounds)
    expect(r.io.engine.clientsCount).toBe(1);
    c.ws.send('40'); // and asks to be authenticated again
    await sleep(200);
    if (hardened) {
      expect(r.handlerRuns).toBe(1);
      expect(r.io.engine.clientsCount).toBe(0);
    } else {
      expect(r.handlerRuns).toBe(2); // control: every CONNECT reruns the gateway's auth
      expect(r.io.engine.clientsCount).toBe(1);
    }
  });

  it('control: on the stock server they run it 200 times', async () => {
    const { r } = await burst(false);
    expect(r.handlerRuns).toBe(200);
  });
});

describe('a CONNECT on an engine connection the upgrade gate never counted', () => {
  /** One engine.io polling request; resolves with its status and body. */
  const poll = (port: number, method: 'GET' | 'POST', query: string, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method, path: `/socket.io/?EIO=4&transport=polling${query}`, headers: { cookie: VALID_COOKIE } },
        (res) => {
          let data = '';
          res.setEncoding('latin1');
          res.on('data', (d: string) => (data += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });

  // ws.gateway.ts allows only websocket, so this path is the backstop: a polling handshake passes the gate as an HTTP
  // request, which is never counted, so its engine connection has no session record
  it('is refused: the handler never runs and the engine connection closes', async () => {
    const r = await rig({ hardened: true, transports: ['polling', 'websocket'] });
    const open = await poll(r.port, 'GET', '');
    expect(open.status).toBe(200);
    const sid = (JSON.parse(open.body.slice(open.body.indexOf('{'))) as { sid: string }).sid;
    expect(r.io.engine.clientsCount).toBe(1);
    const pending = poll(r.port, 'GET', `&sid=${sid}`); // held open until the server writes
    expect((await poll(r.port, 'POST', `&sid=${sid}`, '40')).status).toBe(200);
    const reply = await pending;
    await until(() => r.io.engine.clientsCount === 0, 2000, 'the engine connection to close');
    expect(r.handlerRuns).toBe(0);
    expect(reply.body).not.toContain('40{');
  });
});

describe('#830 connectTimeout bounds a socket that never joins a namespace', () => {
  it('a silent socket closes at the configured connectTimeout', async () => {
    const r = await rig({ hardened: true, connectTimeout: 300 });
    const start = performance.now();
    await openedRaw(r);
    await until(() => r.io.engine.clientsCount === 0, 2000, 'the engine connection to close');
    const ms = performance.now() - start;
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(1000);
  });

  it("control: socket.io's default (45 s) keeps it open", async () => {
    const r = await rig({ hardened: false });
    expect(r.io.connectTimeout()).toBe(45_000);
    await openedRaw(r);
    await sleep(800);
    expect(r.io.engine.clientsCount).toBe(1);
  });
});

// --- per-connection and per-session bounds ------------------------------------------------------------------------
const warnings = () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  return {
    lines: (token: string) => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(token)),
    restore: () => warn.mockRestore(),
  };
};
const sessionCookie = (sessionId: string, sub = 'u1') => `authToken=${accessToken({ sub, sessionId })}`;

describe('the upgrade gate holds an error listener while the verifier runs', () => {
  /** A verifier that waits for `release()` before it answers like the production one. */
  function slowVerifier() {
    let started = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const verify: RealtimeAccessVerifier = async (cookieHeader) => {
      started++;
      await held;
      return verifier(cookieHeader);
    };
    return { verify, started: () => started, release: () => release() };
  }

  /**
   * Observation only: every 'error' the server's raw socket emits, with the listeners it had. Node turns an 'error'
   * with no listener into an uncaughtException, which jest reports as the running test's failure; `swallowUnheard`
   * (the control) keeps that one from reaching the process so the control can assert it.
   */
  function probeErrors(socket: NetSocket, swallowUnheard: boolean) {
    const seen: Array<{ code?: string; listeners: number }> = [];
    const emit = socket.emit.bind(socket);
    socket.emit = ((event: string | symbol, ...args: unknown[]) => {
      if (event === 'error') {
        const listeners = socket.listenerCount('error');
        seen.push({ code: (args[0] as { code?: string } | undefined)?.code, listeners });
        if (listeners === 0 && swallowUnheard) return false;
      }
      return emit(event, ...args);
    }) as typeof socket.emit;
    return seen;
  }

  /** The client resets its TCP connection while the verifier still runs, then the verifier answers. */
  async function resetDuringVerifier(r: Rig, slow: ReturnType<typeof slowVerifier>, swallowUnheard: boolean) {
    const c = rawUpgrade(r.port, VALID_COOKIE);
    await until(() => slow.started() === 1 && r.upgradeSockets.length === 1, 2000, 'the verifier to start');
    const serverSocket = r.upgradeSockets[0];
    const errors = probeErrors(serverSocket, swallowUnheard);
    c.sock.resetAndDestroy();
    await until(() => errors.length > 0, 2000, 'the server socket to emit the reset');
    slow.release();
    await sleep(50);
    return { serverSocket, errors };
  }

  it('no allowRequest is set: nothing async runs between the gate verdict and ws taking the socket', async () => {
    const r = await rig({ hardened: true });
    expect(r.io.engine.opts.allowRequest).toBeUndefined();
  });

  it('a client reset while a slow verifier runs raises no uncaughtException, and the gate refuses without counting it', async () => {
    const slow = slowVerifier();
    const r = await rig({ hardened: true, verify: slow.verify });
    const { serverSocket, errors } = await resetDuringVerifier(r, slow, false);
    expect(errors).toEqual([{ code: 'ECONNRESET', listeners: 1 }]); // the gate's listener heard it
    expect(serverSocket.destroyed).toBe(true);
    expect(serverSocket.listenerCount('error')).toBe(1); // abortUpgrade's own; the gate removed its listener at the verdict
    expect(escaped).toEqual([]);
    expect(r.gateNext).toHaveLength(1);
    expect(r.gateNext[0]).toBeInstanceOf(Error); // destroyed at the verdict: refused, never handed to ws
    expect(r.engineSockets).toHaveLength(0);
    // not counted: the session still opens its full share
    for (let i = 0; i < REALTIME_SOCKETS_PER_SESSION; i++) await openedRaw(r);
    expect(r.io.engine.clientsCount).toBe(REALTIME_SOCKETS_PER_SESSION);
  });

  it('control: the same reset under a gate without the listener is an uncaughtException', async () => {
    const slow = slowVerifier();
    const r = await rig({
      hardened: false,
      gate: (req, _res, next) => {
        slow.verify(req.headers.cookie).then(
          () => next(),
          () => next(new Error('unauthorized')),
        );
      },
    });
    const { errors } = await resetDuringVerifier(r, slow, true);
    expect(errors).toEqual([{ code: 'ECONNRESET', listeners: 0 }]); // unheard: Node raises it as an uncaughtException
  });
});

describe('the outbound queue bound (per connection)', () => {
  /** An authenticated client that keeps writing pongs (so the ping timeout never ends it) and never reads. */
  async function nonReadingClient(hardened: boolean) {
    const sockets: Socket[] = [];
    const r = await rig({ hardened, pingInterval: 100, pingTimeout: 100, onConnection: (s) => sockets.push(s) });
    const c = await openedRaw(r);
    c.sock.write(text('40'));
    await until(() => c.rx().includes('40{"sid"'), 2000, 'the CONNECT ack');
    c.sock.pause();
    timers.push(setInterval(() => c.sock.writable && c.sock.write(text('3')), 50));
    return { r, c, socket: sockets[0], conn: r.engineSockets[0] };
  }
  const CHUNK = 'x'.repeat(256 * 1024);
  const CEILING = 64 * MiB;
  /** Emit 256 KiB events to it until the engine connection closes or CEILING characters were sent. */
  async function flood(r: Rig, socket: Socket): Promise<number> {
    let sent = 0;
    while (sent < CEILING && r.io.engine.clientsCount === 1) {
      socket.emit('message', CHUNK);
      sent += CHUNK.length;
      await sleep(1);
    }
    return sent;
  }
  const queuedChars = (conn: any) =>
    (conn.writeBuffer as Array<{ data?: string }>).reduce((n, p) => n + 1 + (p.data?.length ?? 0), 0);

  it('a client that writes pongs and never reads is destroyed once its queue passes the cap', async () => {
    const log = warnings();
    try {
      const { r, socket, conn } = await nonReadingClient(true);
      const sent = await flood(r, socket);
      await until(() => r.io.engine.clientsCount === 0, 2000, 'the engine connection to close');
      expect(conn.request.socket).toBe(r.upgradeSockets[0]); // the raw socket the bound destroys
      expect(r.upgradeSockets[0].destroyed).toBe(true);
      expect(sent).toBeLessThan(CEILING);
      const lines = log.lines('WS_SOCKET_BOUND');
      expect(lines).toEqual([expect.stringMatching(/^WS_SOCKET_BOUND bound=outbound user=u1 queued=\d+:/)]);
      // destroyed by the packet that crossed the cap: the queue never held more than the cap plus that one packet
      const queued = Number(/queued=(\d+)/.exec(lines[0])![1]);
      expect(queued).toBeGreaterThan(REALTIME_OUTBOUND_QUEUE_CHARS);
      expect(queued).toBeLessThanOrEqual(REALTIME_OUTBOUND_QUEUE_CHARS + 1 + `2["message","${CHUNK}"]`.length);
    } finally {
      log.restore();
    }
  }, 15_000);

  it('control: on the stock server the queue grows past the ceiling and the connection stays open', async () => {
    const { r, socket, conn } = await nonReadingClient(false);
    const sent = await flood(r, socket);
    expect(sent).toBe(CEILING);
    expect(queuedChars(conn)).toBeGreaterThan(16 * REALTIME_OUTBOUND_QUEUE_CHARS);
    expect(r.io.engine.clientsCount).toBe(1);
  }, 15_000);

  it('a reading client receives far more than the cap in total and stays connected (the count resets on each flush)', async () => {
    const sockets: Socket[] = [];
    const r = await rig({ hardened: true, onConnection: (s) => sockets.push(s) });
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => c.messages.some((m) => m.startsWith('40{')), 2000, 'the CONNECT ack');
    const frame = 'y'.repeat(1024 * 1024);
    for (let i = 0; i < 8; i++) {
      const before = c.messages.length;
      sockets[0].emit('message', frame);
      await until(() => c.messages.length > before, 2000, 'the client to read the event');
    }
    expect(8 * frame.length).toBeGreaterThan(3 * REALTIME_OUTBOUND_QUEUE_CHARS);
    expect(c.closeCode()).toBeNull();
    expect(r.io.engine.clientsCount).toBe(1);
  });
});

describe('the client event rate (per session)', () => {
  const event = (n: number) => `42["message",{"n":${n}}]`;
  const BACKSTOP_MS = 30_000;
  /** A waiter whose polls share one performance.now() backstop from its creation, failing by name past it. */
  const backstop = () => {
    const end = performance.now() + BACKSTOP_MS;
    return async (pred: () => boolean, what: string): Promise<void> => {
      while (!pred()) {
        if (performance.now() > end) throw new Error(`no ${what} within the ${BACKSTOP_MS} ms backstop`);
        await sleep(5);
      }
    };
  };
  async function connected(r: Rig, wait: ReturnType<typeof backstop>, cookieHeader = VALID_COOKIE) {
    const c = await openedWs(r, cookieHeader);
    c.ws.send('40');
    await wait(() => c.messages.some((m) => m.startsWith('40{')), 'CONNECT ack');
    return c;
  }
  /**
   * Every bucket decision, per session id, as `socket.use` asked `take` for it. The only path to a handler is
   * `deliver()` after a true `take()`, so once every sent event has its decision and the handler holds exactly the
   * admitted ones, the set is closed: a late or extra delivery would break `receipts === admitted`.
   */
  function decisions() {
    const take = jest.spyOn(RealtimeSessionBounds.prototype, 'take');
    // Reads admit()'s private key encoding, JSON.stringify([sub, sessionId]); a change fails loudly at the backstop.
    const of = (sessionId: string) =>
      take.mock.calls.flatMap(([rec], i) => (JSON.parse(rec.key)[1] === sessionId ? [take.mock.results[i].value as boolean] : []));
    return {
      made: (sessionId: string) => of(sessionId).length,
      admitted: (sessionId: string) => of(sessionId).filter(Boolean).length,
      restore: () => take.mockRestore(),
    };
  }

  // Real sockets and the real clock: these check the wiring, so they assert only what the bucket guarantees at any
  // speed (a full bucket at admission, at most REALTIME_RELAY_REFILL_PER_SEC more per elapsed second). The exact
  // counts are pinned on RealtimeSessionBounds with a fake clock below.
  const sent = 200;
  const ceiling = (since: number) =>
    REALTIME_RELAY_BURST + Math.floor(((performance.now() - since) / 1000) * REALTIME_RELAY_REFILL_PER_SEC) + 1;

  it('events past the bucket are dropped before the handler (logged once), the socket stays open, and a later event is delivered', async () => {
    const log = warnings();
    const decided = decisions();
    try {
      const wait = backstop();
      const received: number[] = [];
      const r = await rig({ hardened: true, onConnection: (s) => s.on('message', (d: { n: number }) => received.push(d.n)) });
      const since = performance.now(); // before the gate admits the session, so before its bucket exists
      const c = await connected(r, wait);
      for (let i = 0; i < sent; i++) c.ws.send(event(i));
      await wait(() => decided.made('s1') === sent, `bucket decision for each of the ${sent} events`);
      await wait(() => received.length === decided.admitted('s1'), 'delivery of every admitted event');
      expect(received.slice(0, REALTIME_RELAY_BURST)).toEqual(Array.from({ length: REALTIME_RELAY_BURST }, (_, i) => i));
      expect(received.length).toBeLessThanOrEqual(ceiling(since));
      expect(received.length).toBeLessThan(sent); // anti-vacuity: events were dropped
      expect(log.lines('WS_EVENT_DROPPED')).toEqual([expect.stringMatching(/^WS_EVENT_DROPPED reason=rate user=u1 dropped=1:/)]);
      await sleep(1000 / REALTIME_RELAY_REFILL_PER_SEC); // every decision is in, so this refill is the next event's
      c.ws.send(event(1000));
      await wait(() => received.includes(1000), 'delivery of the event after the refill');
      expect(received.length).toBe(decided.admitted('s1'));
      expect(log.lines('WS_EVENT_DROPPED')).toHaveLength(1); // at most once a minute per session
      expect(c.closeCode()).toBeNull(); // dropping events never closes the socket
    } finally {
      decided.restore();
      log.restore();
    }
  }, BACKSTOP_MS + 15_000);

  it("one session's connections share one bucket; another session has its own", async () => {
    const decided = decisions();
    try {
      const wait = backstop();
      const received: string[] = [];
      const [s1, s2] = [sessionCookie('s1'), sessionCookie('s2')]; // signed once: a token re-signed a second later differs
      const r = await rig({
        hardened: true,
        onConnection: (s) => s.on('message', (d: { n: number }) => received.push(`${s.request.headers.cookie === s2 ? 's2' : 's1'}:${d.n}`)),
      });
      const since = performance.now();
      const a = await connected(r, wait, s1);
      const b = await connected(r, wait, s1);
      const other = await connected(r, wait, s2);
      for (let i = 0; i < sent; i++) {
        a.ws.send(event(i));
        b.ws.send(event(i));
        other.ws.send(event(i));
      }
      const of = (session: string) => received.filter((x) => x.startsWith(`${session}:`)).length;
      await wait(() => decided.made('s1') === 2 * sent && decided.made('s2') === sent, `bucket decision for each of the ${3 * sent} events`);
      await wait(() => of('s1') === decided.admitted('s1') && of('s2') === decided.admitted('s2'), 'delivery of every admitted event');
      for (const session of ['s1', 's2']) {
        expect(of(session)).toBeGreaterThanOrEqual(REALTIME_RELAY_BURST);
        expect(of(session)).toBeLessThanOrEqual(ceiling(since)); // for s1, two buckets would deliver about twice the burst
        expect(of(session)).toBe(decided.admitted(session));
      }
    } finally {
      decided.restore();
    }
  }, BACKSTOP_MS + 15_000);
});

describe('the event bucket (RealtimeSessionBounds, fake clock)', () => {
  const fakeRequest = () =>
    ({ socket: Object.assign(new EventEmitter(), { destroyed: false }) }) as unknown as IncomingMessage;
  let t = 1_000;
  const clock = () => t;
  beforeEach(() => {
    t = 1_000;
  });
  const takeAll = (bounds: RealtimeSessionBounds, rec: Parameters<RealtimeSessionBounds['take']>[0], max = 100) => {
    let n = 0;
    while (n < max && bounds.take(rec)) n++;
    return n;
  };

  it('a full bucket delivers REALTIME_RELAY_BURST, then one event per 1/REALTIME_RELAY_REFILL_PER_SEC s, capped at the burst', () => {
    const log = warnings();
    try {
      const bounds = new RealtimeSessionBounds(clock);
      const req = fakeRequest();
      expect(bounds.admit(req, { sub: 'u1', sessionId: 's1' })).toBeUndefined();
      const rec = bounds.recordOf(req)!;
      expect(takeAll(bounds, rec)).toBe(REALTIME_RELAY_BURST);
      const step = 1000 / REALTIME_RELAY_REFILL_PER_SEC;
      t += step - 1;
      expect(bounds.take(rec)).toBe(false);
      t += 1;
      expect(bounds.take(rec)).toBe(true);
      expect(bounds.take(rec)).toBe(false);
      t += 3 * step;
      expect(takeAll(bounds, rec)).toBe(3);
      t += 60_000; // far past a full refill
      expect(takeAll(bounds, rec)).toBe(REALTIME_RELAY_BURST);
      expect(log.lines('WS_EVENT_DROPPED')).toEqual([
        expect.stringMatching(/^WS_EVENT_DROPPED reason=rate user=u1 dropped=1:/),
        expect.stringMatching(/^WS_EVENT_DROPPED reason=rate user=u1 dropped=4:/), // a minute later: the drops since
      ]);
    } finally {
      log.restore();
    }
  });

  it('logs drops at most once a minute per session, carrying the count since the last line', () => {
    const log = warnings();
    try {
      const bounds = new RealtimeSessionBounds(clock);
      const req = fakeRequest();
      bounds.admit(req, { sub: 'u1', sessionId: 's1' });
      const rec = bounds.recordOf(req)!;
      const drain = () => {
        for (let i = 0; i < REALTIME_RELAY_BURST; i++) expect(bounds.take(rec)).toBe(true);
      };
      drain();
      for (let i = 0; i < 5; i++) expect(bounds.take(rec)).toBe(false);
      expect(log.lines('WS_EVENT_DROPPED')).toHaveLength(1);
      t += 59_999; // refills the whole bucket
      drain();
      for (let i = 0; i < 2; i++) expect(bounds.take(rec)).toBe(false);
      expect(log.lines('WS_EVENT_DROPPED')).toHaveLength(1);
      t += 1;
      expect(bounds.take(rec)).toBe(false);
      expect(log.lines('WS_EVENT_DROPPED')).toEqual([
        expect.stringMatching(/dropped=1:/),
        expect.stringMatching(/dropped=7:/), // 4 + 2 + 1 since the first line
      ]);
    } finally {
      log.restore();
    }
  });

  it("one session's connections share one record; another session or another user has its own", () => {
    const bounds = new RealtimeSessionBounds(clock);
    const [a, b, otherSession, otherUser] = [fakeRequest(), fakeRequest(), fakeRequest(), fakeRequest()];
    bounds.admit(a, { sub: 'u1', sessionId: 's1' });
    bounds.admit(b, { sub: 'u1', sessionId: 's1' });
    bounds.admit(otherSession, { sub: 'u1', sessionId: 's2' });
    bounds.admit(otherUser, { sub: 'u2', sessionId: 's1' });
    expect(bounds.recordOf(b)).toBe(bounds.recordOf(a));
    expect(takeAll(bounds, bounds.recordOf(a)!)).toBe(REALTIME_RELAY_BURST);
    expect(bounds.take(bounds.recordOf(b)!)).toBe(false); // the second connection did not refill the bucket
    expect(takeAll(bounds, bounds.recordOf(otherSession)!)).toBe(REALTIME_RELAY_BURST);
    expect(takeAll(bounds, bounds.recordOf(otherUser)!)).toBe(REALTIME_RELAY_BURST);
    expect(bounds.size).toBe(3);
  });
});

describe('the session record lingers after its last connection', () => {
  /** A stand-in request whose raw socket the test closes. */
  const fakeRequest = () => {
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    return { req: { socket } as unknown as IncomingMessage, close: () => socket.emit('close') };
  };
  const claims = { sub: 'u1', sessionId: 's1' };
  afterEach(() => jest.useRealTimers());

  it('a reconnect within the linger gets the drained bucket back, not a fresh burst; the record goes after the linger', () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'Date', 'hrtime', 'nextTick', 'queueMicrotask'] });
    const bounds = new RealtimeSessionBounds();
    const first = fakeRequest();
    expect(bounds.admit(first.req, claims)).toBeUndefined();
    const rec = bounds.recordOf(first.req)!;
    for (let i = 0; i < REALTIME_RELAY_BURST; i++) expect(bounds.take(rec)).toBe(true);
    first.close();
    expect(REALTIME_SESSION_LINGER_MS).toBe((REALTIME_RELAY_BURST / REALTIME_RELAY_REFILL_PER_SEC) * 1000);
    jest.advanceTimersByTime(REALTIME_SESSION_LINGER_MS - 1);
    expect(bounds.size).toBe(1);
    const second = fakeRequest();
    expect(bounds.admit(second.req, claims)).toBeUndefined();
    expect(bounds.recordOf(second.req)).toBe(rec);
    expect(bounds.take(rec)).toBe(false); // still drained: the reconnect did not refill it
    jest.advanceTimersByTime(REALTIME_SESSION_LINGER_MS * 2);
    expect(bounds.size).toBe(1); // the reconnect cancelled the linger
    second.close();
    jest.advanceTimersByTime(REALTIME_SESSION_LINGER_MS - 1);
    expect(bounds.size).toBe(1);
    jest.advanceTimersByTime(1);
    expect(bounds.size).toBe(0);
  });

  it('a request whose socket is already destroyed is refused and never counted', () => {
    const bounds = new RealtimeSessionBounds();
    const gone = fakeRequest();
    (gone.req.socket as unknown as { destroyed: boolean }).destroyed = true;
    expect(bounds.admit(gone.req, claims)).toBeInstanceOf(Error);
    expect(bounds.recordOf(gone.req)).toBeUndefined();
    expect(bounds.size).toBe(0);
  });
});

describe('a binary client message destroys the connection', () => {
  async function connected(r: Rig) {
    const c = await openedWs(r);
    c.ws.send('40');
    await until(() => c.messages.some((m) => m.startsWith('40{')), 2000, 'the CONNECT ack');
    return c;
  }
  it.each([
    ['a BINARY_EVENT and its attachment', ['451-["message",{"_placeholder":true,"num":0}]', Buffer.from([1, 2, 3])]],
    ['a BINARY_EVENT header with no attachments', ['450-["message",{"n":1}]']],
    ['a bare binary frame', [Buffer.from([1, 2, 3])]],
  ])('%s: nothing is delivered and the raw socket is destroyed', async (_name, frames: Array<string | Buffer>) => {
    const log = warnings();
    try {
      const received: unknown[] = [];
      const r = await rig({ hardened: true, onConnection: (s) => s.on('message', (d: unknown) => received.push(d)) });
      const c = await connected(r);
      for (const f of frames) c.ws.send(f);
      await until(() => r.io.engine.clientsCount === 0, 2000, 'the engine connection to close');
      await sleep(50);
      expect(received).toEqual([]);
      expect(r.upgradeSockets[0].destroyed).toBe(true);
      expect(log.lines('WS_SOCKET_BOUND')).toEqual([expect.stringMatching(/^WS_SOCKET_BOUND bound=binary user=u1:/)]);
    } finally {
      log.restore();
    }
  });

  it('control: the stock server delivers a binary event', async () => {
    const received: unknown[] = [];
    const r = await rig({ hardened: false, onConnection: (s) => s.on('message', (d: unknown) => received.push(d)) });
    const c = await connected(r);
    c.ws.send('451-["message",{"_placeholder":true,"num":0}]');
    c.ws.send(Buffer.from([1, 2, 3]));
    await until(() => received.length === 1, 2000, 'the binary event');
    expect(Buffer.isBuffer(received[0])).toBe(true);
    expect(r.io.engine.clientsCount).toBe(1);
  });
});

describe('concurrent connections per session', () => {
  it('the session opens REALTIME_SOCKETS_PER_SESSION; the next is refused 400 (logged) while another session connects, and a close frees a slot', async () => {
    const log = warnings();
    try {
      const r = await rig({ hardened: true });
      const own: RawClient[] = [];
      for (let i = 0; i < REALTIME_SOCKETS_PER_SESSION; i++) own.push(await openedRaw(r, sessionCookie('s1')));
      const over = rawUpgrade(r.port, sessionCookie('s1'));
      await over.closed;
      expect(over.status()).toBe('HTTP/1.1 400 Bad Request');
      expect(log.lines('WS_SOCKET_BOUND')).toEqual([
        `WS_SOCKET_BOUND bound=per_session user=u1 connections=${REALTIME_SOCKETS_PER_SESSION}: the session holds the most concurrent /socket.io connections; the upgrade was refused`,
      ]);
      await openedRaw(r, sessionCookie('s2')); // the same user's other session is unaffected
      own[0].sock.destroy();
      await until(() => r.io.engine.clientsCount === REALTIME_SOCKETS_PER_SESSION, 2000, 'the server to see the close');
      await openedRaw(r, sessionCookie('s1'));
      expect(r.io.engine.clientsCount).toBe(REALTIME_SOCKETS_PER_SESSION + 1);
    } finally {
      log.restore();
    }
  });

  it('HTTP requests through the gate are never counted (only upgrades hold a connection)', async () => {
    const r = await rig({ hardened: true });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (let i = 0; i < REALTIME_SOCKETS_PER_SESSION + 1; i++) {
        const status = await new Promise<number>((resolve, reject) => {
          httpGet(`http://127.0.0.1:${r.port}/socket.io/?EIO=4&transport=polling`, { agent, headers: { cookie: VALID_COOKIE } }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }).on('error', reject);
        });
        expect(status).toBe(400); // engine.io's transport check (websocket only), after the gate passed it
      }
      expect(r.gateNext.filter((e) => e === undefined)).toHaveLength(REALTIME_SOCKETS_PER_SESSION + 1);
      for (let i = 0; i < REALTIME_SOCKETS_PER_SESSION; i++) await openedRaw(r);
      expect(r.io.engine.clientsCount).toBe(REALTIME_SOCKETS_PER_SESSION);
    } finally {
      agent.destroy();
    }
  });

  it('a token without a sessionId is refused at the gate', async () => {
    const r = await rig({ hardened: true });
    const c = rawUpgrade(r.port, `authToken=${jwt.sign({ sub: 'u1', workspaceId: 'w1', type: 'access' })}`);
    await c.closed;
    expect(c.status()).toBe('HTTP/1.1 400 Bad Request');
  });

  it.each([
    ['no sessionId', { sessionId: undefined }],
    ['an empty sessionId', { sessionId: '' }],
    ['a non-string sessionId', { sessionId: 7 }],
    ['no sub', { sub: undefined }],
    ['an empty sub', { sub: '' }],
    ['a non-string sub', { sub: 7 }],
  ])('the verifier refuses a signature-valid ACCESS token with %s', async (_name, over) => {
    await expect(verifier(`authToken=${accessToken(over)}`)).rejects.toThrow('the token names no user or session');
  });

  it('the verifier returns the claims of a token naming a user and a session', async () => {
    await expect(verifier(VALID_COOKIE)).resolves.toEqual({ sub: 'u1', sessionId: 's1' });
  });
});
