// Two real gateways (each a real Hocuspocus 4.7.1 + RedisSync, with the CCC extensions and bounds) on one in-memory
// Redis bus (redis-bus.testkit.ts).
import { FakeRedisBus, type FakeRedisClient, turn } from './redis-bus.testkit';

const mockBus: { current: FakeRedisBus | null } = { current: null };
jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {
    if (!mockBus.current) throw new Error('no FakeRedisBus for this test');
    return mockBus.current.client();
  }),
}));
let mockNanoid = 0;
jest.mock('nanoid', () => ({ nanoid: () => `n${++mockNanoid}`, customAlphabet: () => () => 'x' }));
jest.mock('../../common/helpers', () => ({
  createRetryStrategy: jest.fn(),
  parseRedisUrl: jest.fn(() => ({ host: 'h', port: 6379, password: '', db: 0 })),
}));

import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import { AuthMessageType } from '@hocuspocus/common';
import { pack, unpack } from 'msgpackr';
import { HttpException, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { CollaborationGateway } from '../../collaboration/collaboration.gateway';
import { authFrame, DOC_NAME, FakeSocket, MSG, readServerFrame, RemoteClient, step1Frame, syncFrame } from './collab-ingress.testkit';
import { authReplyOf } from './bounded-socket';
import { COLLAB_PREAUTH_DEADLINE_MS } from './limits';
import { CollabSocketBounds } from './socket-bounds';
import { CollabUpdateGuardExtension } from './collab-update-guard.extension';
import { CollabProxySocket } from '../../collaboration/extensions/redis-sync/collab-proxy-socket';
import * as registry from '../page-write/compaction-registry';
import { SocketLimitLog } from './socket-limit-log';
import { CollabQuiescedException } from './collab-quiesce';

/**
 * #810 T1 (and N3, the drain across nodes, F3): RedisSync between two collab nodes. CI boots no Redis for the fork, so
 * the bus is an in-memory model of the eight commands RedisSync uses (redis-bus.testkit.ts); the live compose run uses
 * real Redis 8. jest's fake clock, so the lock TTL, the 30 s custom-event TTL and Hocuspocus's 60 s timeout are exact.
 *
 * Scenarios, each with its control or anti-vacuity arm:
 * - a socket on B for a document A owns authenticates through A, and edits travel both ways;
 * - closes are relayed: B's socket close ends A's proxied connection; A's document close reaches B's client;
 * - N3: the Authenticated reply relayed from A frees B's pre-auth slot (B's gateway hands RedisSync the bounded socket);
 *   a relayed PermissionDenied closes B's socket 4401;
 * - a custom event to an owner whose subscription is gone rejects TIMEOUT at 30 s and leaves no pending reply; one whose
 *   owner handler throws rejects at once with the owner's error (an HttpException keeps its status and body; #650,
 *   the backport of upstream 0556f504), never TIMEOUT;
 * - the drain: during A's drain a B socket for A's document is closed 1013; after A unloads, B claims the lock and
 *   authenticates locally; no `collabLock:*` key is left once A's destroy resolves. The proxied reload case (a proxied
 *   Auth that completes after A's destroy resolved) leaves no lock either: see its case;
 * - F3, the owner's idle reap of a proxied connection: unreachable while the origin node's own ~60-120 s pre-auth cut
 *   (Hocuspocus's, on a socket that never authenticates there) always fires first; and when reached, the origin is told
 *   at the document level (a relayed CLOSE "Connection Timeout"), never by a socket close.
 */
type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
/** Run the timers due by `ms` from now, then let the bus deliveries (real-time immediates) and the hooks they start settle. */
const advance = async (ms = 0) => {
  await jest.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) {
    await turn();
    await jest.advanceTimersByTimeAsync(0);
  }
};
const paragraph = (t: string) => (f: Y.XmlFragment) => {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(t)]);
  f.insert(f.length, [p]);
};
const LOCK = `collabLock:${DOC_NAME}`;
/** The timeout of a test measured heavy (its solo time, ×10, floored at 30 s), so a loaded host does not time it out. */
const HEAVY_TEST_MS = 30_000;
const types = (s: FakeSocket) => s.sent.map(readServerFrame).map((f) => f.type);
const authReplies = (s: FakeSocket) => s.sent.map(authReplyOf).filter((r) => r !== null);

/** A socket whose pings are answered, like a browser's (the keepalive touches its connection). */
class PongingSocket extends FakeSocket {
  override ping(): void {
    setImmediate(() => this.emit('pong', Buffer.alloc(0)));
  }
}

function node(bus: FakeRedisBus, name: string) {
  const bounds = new CollabSocketBounds({ limitLog: new SocketLimitLog({ warn: () => undefined }), drainLog: { log: () => undefined } });
  const authHolds = new Map<string, Deferred>();
  const auth = {
    async onAuthenticate({ token }: { token: string }) {
      await authHolds.get(token)?.promise;
      if (token === 'deny') throw new Error('denied');
      return { user: { id: `u-${token}` } };
    },
  };
  const storeHolds: Deferred[] = [];
  let stores = 0;
  let loads = 0;
  const persistence = {
    extensionName: 'StubPersistence',
    async onLoadDocument() {
      loads++;
    },
    async onStoreDocument() {
      await storeHolds[stores++]?.promise;
    },
  };
  const gateway = new CollaborationGateway(
    auth as never,
    persistence as never,
    {} as never,
    { getRedisUrl: () => 'redis://h:6379', isCollabDisableRedis: () => false } as never,
    {
      getHandlers: () => ({
        ping: async (_doc: string, payload: unknown) => ({ pong: payload, from: name }),
        // #650: the owner's handler refuses (a real 503 the deploy overlap's quiesce throws) or fails outright.
        busy: async () => {
          throw new CollabQuiescedException();
        },
        boom: async () => {
          throw new Error(`owner ${name} failed`);
        },
        refused: async () => {
          throw new UnprocessableEntityException({ message: 'refused', code: 'content_too_complex' });
        },
      }),
    } as never,
    bounds,
  );
  const internals = gateway as unknown as {
    hocuspocus: { documents: Map<string, Y.Doc>; getDocumentsCount(): number; getConnectionsCount(): number; closeConnections(): void };
    redisSync: {
      serverId: string;
      sub: { disconnect(): void };
      pendingReplies: Map<number, unknown>;
      // #999
      pub: FakeRedisClient;
      lockPromises: Record<string, Promise<string | null>>;
      holdsLease(documentName: string): boolean;
      releaseLock(documentName: string): Promise<number>;
    };
  };
  const connect = (token: string, opts: { holdSlot?: boolean; sock?: FakeSocket } = {}) => {
    const sock = opts.sock ?? new FakeSocket();
    if (opts.holdSlot) bounds.preAuth.hold(sock as never); // what the ws adapter does at the upgrade (seam §226)
    // #999: a fixed (`cccTables=1`) editor: the old-bundle writer cap would refuse a second editor without it
    gateway.handleConnection(sock as never, { method: 'GET', url: '/collab?cccTables=1', headers: {}, socket: { remoteAddress: '10.0.0.1' } } as never);
    sock.deliver(authFrame(token));
    return sock;
  };
  let destroyed = false;
  const destroy = () =>
    gateway.destroy({ close: () => undefined } as never).then(() => {
      destroyed = true;
    });
  return {
    name,
    bounds,
    gateway,
    hp: internals.hocuspocus,
    sync: internals.redisSync,
    connect,
    authHolds,
    storeHolds,
    stores: () => stores,
    loads: () => loads,
    destroy,
    destroyed: () => destroyed,
  };
}

describe('#810 T1 RedisSync between two collab nodes', () => {
  let bus: FakeRedisBus;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    bus = mockBus.current = new FakeRedisBus();
  });
  afterEach(() => {
    mockBus.current = null;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** A owns the document (a local editor on it); B's socket for it is proxied to A. */
  const owned = async () => {
    const a = node(bus, 'A');
    const b = node(bus, 'B');
    const editorA = a.connect('a', { sock: new PongingSocket() }); // a live browser: never idle-reaped
    await advance();
    expect(bus.read(LOCK)).toBe(`v2:${a.sync.serverId}`); // #999: the lease value carries the protocol
    return { a, b, editorA };
  };

  it('a socket on B for a document A owns authenticates through A, and an edit travels both ways', async () => {
    const { a, b, editorA } = await owned();
    const sockB = b.connect('b');
    await advance();
    expect(authReplies(sockB)).toEqual(['authenticated']); // Authenticated, relayed from A
    expect(b.hp.getDocumentsCount()).toBe(0); // B never loaded it
    expect(a.hp.getConnectionsCount()).toBe(2); // the proxied connection is on A

    const clientB = new RemoteClient(a.hp.documents.get(DOC_NAME)!);
    sockB.deliver(syncFrame(clientB.edit(a.hp.documents.get(DOC_NAME)!, paragraph('from B'))));
    await advance();
    expect(a.hp.documents.get(DOC_NAME)!.getXmlFragment('default').toString()).toContain('from B');
    expect(types(editorA)).toContain(MSG.Sync); // broadcast to A's own editor

    const before = sockB.sent.length;
    editorA.deliver(syncFrame(new RemoteClient(a.hp.documents.get(DOC_NAME)!).edit(a.hp.documents.get(DOC_NAME)!, paragraph('from A'))));
    await advance();
    expect(sockB.sent.slice(before).map(readServerFrame).some((f) => f.type === MSG.Sync)).toBe(true); // relayed to B's client
  });

  it('#847: a frame proxied from B reaches A\'s live only through A\'s update guard, so a wedged live refuses it there (1013, never integrated)', async () => {
    const { a, b } = await owned();
    jest.spyOn(console, 'error').mockImplementation(() => undefined); // Hocuspocus logs the refusal it closes on
    const sockB = b.connect('b');
    await advance();
    const live = a.hp.documents.get(DOC_NAME)!;
    const ext = (a.hp as unknown as { configuration: { extensions: unknown[] } }).configuration.extensions.find(
      (e): e is CollabUpdateGuardExtension => e instanceof CollabUpdateGuardExtension,
    )!;
    const seen: Array<{ document: unknown; proxied: boolean; integrated: boolean }> = [];
    const check = ext.guard.check.bind(ext.guard);
    jest.spyOn(ext.guard, 'check').mockImplementation((frame) => {
      const proxied = (frame.connection as { webSocket?: unknown }).webSocket instanceof CollabProxySocket;
      seen.push({ document: frame.document, proxied, integrated: live.getXmlFragment('default').toString().includes('from B') });
      return check(frame);
    });
    // control: not wedged, the proxied edit is checked by A's guard first, then integrated
    sockB.deliver(syncFrame(new RemoteClient(live).edit(live, paragraph('from B'))));
    await advance();
    expect(live.getXmlFragment('default').toString()).toContain('from B');
    expect(seen.filter((x) => x.proxied)).toEqual([expect.objectContaining({ document: live, integrated: false })]);
    // wedged (the predicate the guard reads, as a wedge reads to it): A's guard refuses the proxied frame 1013
    const wedged = jest.spyOn(registry, 'liveWedged').mockImplementation((d) => d === live);
    try {
      sockB.deliver(syncFrame(new RemoteClient(live).edit(live, paragraph('after wedge'))));
      await advance();
    } finally {
      wedged.mockRestore();
    }
    expect(seen.filter((x) => x.proxied)).toHaveLength(2);
    expect(live.getXmlFragment('default').toString()).not.toContain('after wedge');
    expect(sockB.closed).toMatchObject({ code: 1013 }); // A's refusal (a try-later close) relayed to B's socket
  });

  it('anti-vacuity: with the bus delivering nothing, B\'s socket never gets an Authenticated reply', async () => {
    const { b } = await owned();
    bus.deliver = false;
    const sockB = b.connect('b');
    await advance();
    expect(authReplies(sockB)).toEqual([]);
  });

  it('closes are relayed both ways', async () => {
    const { a, b } = await owned();
    const sockB = b.connect('b');
    await advance();
    expect(a.hp.getConnectionsCount()).toBe(2);
    sockB.close(1000, 'tab closed'); // B's ws close -> closeProxy -> A ends the proxied connection
    await advance();
    expect(a.hp.getConnectionsCount()).toBe(1);

    const sockB2 = b.connect('b2');
    await advance();
    a.hp.closeConnections(); // A's document close (as a revalidator or the drain does) reaches B's client
    await advance();
    expect(sockB2.closeReasons()).toEqual(['Reset Connection']);
  });

  it('N3: the Authenticated reply relayed from A frees B\'s pre-auth slot, and nothing cuts the socket at the deadline', async () => {
    const { b } = await owned();
    const sockB = b.connect('b', { holdSlot: true });
    expect(b.bounds.preAuth.holds(sockB as never)).toBe(true);
    await advance();
    expect(b.bounds.preAuth.holds(sockB as never)).toBe(false);
    await advance(COLLAB_PREAUTH_DEADLINE_MS + 1_000);
    expect(sockB.closed).toBeNull();
    expect(sockB.terminated).toBe(false);
  });

  it('N3 control: a refused Auth relayed from A closes B\'s socket 4401, and a socket the reply never reaches is cut at the deadline', async () => {
    const { b } = await owned();
    jest.spyOn(console, 'error').mockImplementation(() => undefined); // Hocuspocus logs the refused onAuthenticate
    const denied = b.connect('deny', { holdSlot: true });
    await advance();
    expect(denied.closed).toEqual({ code: 4401, reason: 'permission-denied' });

    bus.deliver = false;
    const unanswered = b.connect('b', { holdSlot: true });
    await advance(COLLAB_PREAUTH_DEADLINE_MS + 1_000);
    expect(unanswered.terminated).toBe(true); // the slot the relayed reply frees in the case above
  });

  it('a custom event reaches the owner and back; to an owner whose subscription is gone it rejects TIMEOUT at 30 s', async () => {
    const { a, b } = await owned();
    await expect(b.gateway.handleYjsEvent('ping' as never, DOC_NAME, 1 as never)).resolves.toEqual({ pong: 1, from: 'A' });

    a.sync.sub.disconnect(); // the owner crashed: its lock lives on until the TTL
    let outcome: unknown = 'pending';
    b.gateway.handleYjsEvent('ping' as never, DOC_NAME, 2 as never)!.then(
      (v) => (outcome = v),
      (e: Error) => (outcome = e.message),
    );
    await advance(29_000);
    expect(outcome).toBe('pending');
    await advance(1_000);
    expect(outcome).toBe('TIMEOUT');
    expect(b.sync.pendingReplies.size).toBe(0);
  });

  it('#650: an owner handler that throws answers the caller at once with its error, never TIMEOUT', async () => {
    const { b } = await owned();
    const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const settle = (eventName: string) => {
      const box: { outcome: 'pending' | 'resolved' | 'rejected'; value?: unknown } = { outcome: 'pending' };
      b.gateway.handleYjsEvent(eventName as never, DOC_NAME, 1 as never)!.then(
        (value) => Object.assign(box, { outcome: 'resolved', value }),
        (value: unknown) => Object.assign(box, { outcome: 'rejected', value }),
      );
      return box;
    };
    const busy = settle('busy');
    const boom = settle('boom');
    const refused = settle('refused');
    await advance(); // no clock movement: the reply is the only way either settles
    expect(busy.outcome).toBe('rejected');
    // A ServiceUnavailableException, not a bare HttpException(…, 503): the fork's RetryAfterFilter matches that class,
    // so a cross-node 503 leaves with `Retry-After` like a same-node one.
    expect(busy.value).toBeInstanceOf(ServiceUnavailableException);
    const http = busy.value as HttpException;
    expect(http.getStatus()).toBe(503);
    expect(http.getResponse()).toEqual(new CollabQuiescedException().getResponse()); // code engine_busy survives the hop
    // Any other status keeps the plain HttpException with its status and body.
    expect(refused.outcome).toBe('rejected');
    expect(refused.value).toBeInstanceOf(HttpException);
    expect(refused.value).not.toBeInstanceOf(ServiceUnavailableException);
    expect((refused.value as HttpException).getStatus()).toBe(422);
    expect((refused.value as HttpException).getResponse()).toEqual({ message: 'refused', code: 'content_too_complex' });
    expect(boom.outcome).toBe('rejected');
    expect(boom.value).toBeInstanceOf(Error);
    expect(boom.value).not.toBeInstanceOf(HttpException);
    expect((boom.value as Error).message).toBe('owner A failed');
    expect(b.sync.pendingReplies.size).toBe(0);
    // The owner logs the non-HTTP failure (once, named); an HttpException is a refusal, answered without a log line.
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: 'boom', documentName: DOC_NAME }),
      'Collaboration operation failed on owner',
    );
    // A late timer finds nothing: the settled calls cleared theirs.
    await advance(30_000);
    expect(busy.outcome).toBe('rejected');
    expect((boom.value as Error).message).toBe('owner A failed');
  });

  it('the drain: a B socket for A\'s document is closed 1013 during A\'s drain; after A unloads B authenticates locally; no lock is left', async () => {
    const { a, b, editorA } = await owned();
    editorA.deliver(syncFrame(new RemoteClient(a.hp.documents.get(DOC_NAME)!).edit(a.hp.documents.get(DOC_NAME)!, paragraph('pending'))));
    await advance();
    a.storeHolds[0] = deferred();
    void a.destroy();
    await advance();
    expect(a.stores()).toBe(1); // the drain's store, held: the document is still resident on A, with A's lock

    const late = b.connect('late'); // the editor reconnects through B, which still sees A's lock
    await advance();
    expect(late.closed).toEqual({ code: 1013, reason: 'Try Again Later' }); // relayed from A's drain rule
    expect(late.closeReasons()).toEqual([]); // no document CLOSE (it would reopen at once)
    expect(a.hp.getConnectionsCount()).toBe(0);

    a.storeHolds[0].resolve();
    await advance();
    expect(a.destroyed()).toBe(true);
    expect(bus.keysMatching('collabLock:')).toEqual([]); // released before A disconnected
    expect(bus.dropped.filter(([c]) => c === 'del' || c === 'set' || c === 'eval')).toEqual([]);

    await advance();
    const next = b.connect('next');
    await advance();
    expect(authReplies(next)).toEqual(['authenticated']);
    expect(b.hp.getDocumentsCount()).toBe(1); // local on B now: the 'unload' broadcast cleared B's cached owner
    expect(bus.read(LOCK)).toBe(`v2:${b.sync.serverId}`);
  });

  it('the proxied reload case: a proxied Auth that completes after A\'s destroy resolved does not re-load the document (#919) and leaves no lock', async () => {
    const { a, b } = await owned();
    a.authHolds.set('late', deferred());
    const late = b.connect('late', { holdSlot: true }); // reaches A, whose onAuthenticate is still in flight
    await advance();
    expect(a.hp.getConnectionsCount()).toBe(1);

    void a.destroy(); // the local editor closes, nothing to store: A unloads and disconnects at once
    await advance();
    expect(a.destroyed()).toBe(true);
    expect(bus.keysMatching('collabLock:')).toEqual([]);

    expect(a.loads()).toBe(1);
    a.authHolds.get('late')!.resolve(); // ...then the late Auth completes on A
    await advance(10_000); // past a lock refresh
    expect(a.loads()).toBe(1); // #919: A is draining, so the load is refused before the row is read (was: a re-load)
    expect(a.hp.getDocumentsCount()).toBe(0);
    // A's Redis clients are gone, so nothing it did reached Redis: no lock, and no reply or close for B's socket.
    expect(bus.keysMatching('collabLock:')).toEqual([]);
    expect(bus.dropped.map(([c]) => c)).toEqual(expect.arrayContaining(['publish']));
    // B's socket is left to its pre-auth deadline (the CCC slot, 10 s from the upgrade), then B's next one is local.
    expect(late.terminated).toBe(true);
    const next = b.connect('next');
    await advance();
    expect(authReplies(next)).toEqual(['authenticated']);
    expect(bus.read(LOCK)).toBe(`v2:${b.sync.serverId}`);
  });

  describe('F3: the owner\'s idle reap of a proxied connection', () => {
    it('is unreachable: the origin node cuts its never-authenticated socket first, and A then ends the proxied connection', async () => {
      const { a, b } = await owned();
      const sockB = b.connect('b', { sock: new PongingSocket() }); // a live browser: pings answered
      await advance();
      expect(authReplies(sockB)).toEqual(['authenticated']);
      const publishedBefore = bus.published.length;
      await advance(130_000); // no frames from the client at all
      expect(sockB.closed?.code).toBe(4408); // B's Hocuspocus: the socket never authenticated on B (proxied frames only touch())
      expect(a.hp.getConnectionsCount()).toBe(1); // B's closeProxy ended it on A before A's own reap
      const relayedToB = bus.published.slice(publishedBefore).filter((m) => m.channel === `collabMsg:${b.sync.serverId}`);
      const closeFrames = relayedToB
        .map((m) => unpack(m.message) as { type: string; message?: Uint8Array })
        .filter((m) => m.type === 'send' && readServerFrame(new Uint8Array(m.message!)).type === MSG.Close);
      expect(closeFrames).toEqual([]); // A never reaped it
    });

    const ownerOnly = async (keepSending: boolean) => {
      const a = node(bus, 'A');
      const origin = bus.client(); // a stand-in origin node: only its reply channel
      const replies: Array<{ type: string; message?: Uint8Array; code?: number }> = [];
      await origin.subscribe('collabMsg:origin');
      origin.on('messageBuffer', (_c: Buffer, m: Buffer) => replies.push(unpack(m)));
      const proxy = (message: Uint8Array) =>
        origin.publish(
          `collabMsg:${a.sync.serverId}`,
          pack({
            type: 'proxy',
            replyTo: 'collabMsg:origin',
            message,
            serializedHTTPRequest: { method: 'GET', url: '/collab', headers: { 'sec-websocket-key': 'sock-f3', 'sec-websocket-protocol': '' }, socket: { remoteAddress: '' } },
          }),
        );
      await proxy(authFrame('f3'));
      await advance();
      expect(replies.map((r) => r.type)).toContain('send'); // Authenticated
      const before = replies.length;
      for (let t = 0; t < 130; t += 20) {
        if (keepSending) await proxy(step1Frame(new Y.Doc()));
        await advance(20_000);
      }
      return replies.slice(before);
    };
    const closeFrameReasons = (rs: Array<{ type: string; message?: Uint8Array }>) =>
      rs.filter((r) => r.type === 'send').map((r) => readServerFrame(new Uint8Array(r.message!))).filter((f) => f.type === MSG.Close).map((f) => f.reason);

    it('when reached, the origin is told at the document level (a relayed CLOSE "Connection Timeout"), never by a socket close', async () => {
      const after = await ownerOnly(false);
      expect(closeFrameReasons(after)).toEqual(['Connection Timeout']);
      expect(after.filter((r) => r.type === 'close')).toEqual([]); // the 4408 socket close is not relayed (redis-sync)
    });

    it('anti-vacuity: a connection that receives a frame inside every window is never reaped', async () => {
      const after = await ownerOnly(true);
      expect(closeFrameReasons(after)).toEqual([]);
      expect(after.filter((r) => r.type === 'close')).toEqual([]);
    });
  });
});

/**
 * wiki-v2 #999: the single-writer lease (collab-lease.ts, seam in redis-sync.extension.ts). The table sequencer pads only
 * while `holdsLease` is true, so at most one node may believe it holds a document's lease, outside one bounded window
 * per key loss. Each case is mutation-checked against the pre-#999 code it replaces (unconditional SET/DEL, no claim at
 * load, the owner cache trusted for a new connection, no loss detection).
 */
describe('#999 RedisSync single-writer lease', () => {
  let bus: FakeRedisBus;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined); // Hocuspocus logs a refused load
    bus = mockBus.current = new FakeRedisBus();
  });
  afterEach(() => {
    mockBus.current = null;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const TTL = 10_000; // RedisSync's default lockTTL (the gateway passes none)
  const v2 = (n: { sync: { serverId: string } }) => `v2:${n.sync.serverId}`;
  const warned = (token: string) => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(token));
  const holders = (...ns: Array<ReturnType<typeof node>>) => ns.filter((n) => n.sync.holdsLease(DOC_NAME)).map((n) => n.name);
  /** The reason of a PermissionDenied reply, or null. */
  const deniedReason = (f: Uint8Array): string | null => {
    const d = decoding.createDecoder(new Uint8Array(f));
    decoding.readVarString(d);
    if (decoding.readVarUint(d) !== MSG.Auth || decoding.readVarUint(d) !== AuthMessageType.PermissionDenied) return null;
    return decoding.readVarString(d);
  };
  /** A stand-in node: only a channel, recording what reaches it, and able to publish a proxied frame like an origin. */
  const standIn = async (channel: string) => {
    const client = bus.client();
    const got: Array<{ type: string; message?: Uint8Array; serializedHTTPRequest?: unknown }> = [];
    await client.subscribe(channel);
    client.on('messageBuffer', (_c: Buffer, m: Buffer) => got.push(unpack(m)));
    const proxy = (to: string, socketKey: string, message: Uint8Array) =>
      client.publish(
        to,
        pack({
          type: 'proxy',
          replyTo: channel,
          message,
          serializedHTTPRequest: { method: 'GET', url: '/collab?cccTables=1', headers: { 'sec-websocket-key': socketKey, 'sec-websocket-protocol': '' }, socket: { remoteAddress: '' } },
        }),
      );
    const sentFrames = () => got.filter((r) => r.type === 'send').map((r) => new Uint8Array(r.message!));
    return { client, got, proxy, sentFrames };
  };
  const owned = async () => {
    const a = node(bus, 'A');
    const b = node(bus, 'B');
    const editorA = a.connect('a', { sock: new PongingSocket() });
    await advance();
    expect(bus.read(LOCK)).toBe(v2(a));
    expect(holders(a, b)).toEqual(['A']);
    return { a, b, editorA };
  };

  it('the gateway hands RedisSync to the guard\'s table sequencer as its lease oracle; without Redis it stays always held', () => {
    const leaseOf = (hp: unknown) => {
      const ext = (hp as { configuration: { extensions: unknown[] } }).configuration.extensions.find(
        (e): e is CollabUpdateGuardExtension => e instanceof CollabUpdateGuardExtension,
      )!;
      return (ext.tableSequencer as unknown as { lease: { holdsLease(d: string): boolean } }).lease;
    };
    const a = node(bus, 'A');
    expect(leaseOf(a.hp)).toBe(a.sync);
    const standalone = new CollaborationGateway(
      {} as never,
      {} as never,
      {} as never,
      { getRedisUrl: () => 'redis://h:6379', isCollabDisableRedis: () => true } as never,
      { getHandlers: () => ({}) } as never,
      new CollabSocketBounds(),
    );
    const lease = leaseOf((standalone as unknown as { hocuspocus: unknown }).hocuspocus);
    expect(lease).not.toBe(a.sync);
    expect(lease.holdsLease(DOC_NAME)).toBe(true);
  });

  it('a stalled old owner\'s late renewal never overwrites the new owner; it learns it lost: holdsLease false, its connections closed 1013, its editors then reach the owner', async () => {
    const { a, b, editorA } = await owned();
    a.sync.pub.stall(); // A's event loop / Redis link stalls: its renewals wait in the client queue
    await advance(TTL + 1_000); // the key expires
    expect(bus.read(LOCK)).toBeNull();
    expect(a.hp.getDocumentsCount()).toBe(1); // A still serves its live copy
    const editorB = b.connect('b', { sock: new PongingSocket() }); // an editor reaches B: B claims the absent key
    await advance();
    expect(bus.read(LOCK)).toBe(v2(b));
    expect(holders(a, b)).toEqual(['B']); // A's deadline (send time + TTL - 2 s) already passed: no two holders

    const claimsBefore = a.sync.pub.evals.filter((e) => e.script === 'claimOrRenew').length;
    a.sync.pub.resume(); // the stalled renewal finally reaches Redis
    await advance();
    expect(bus.read(LOCK)).toBe(v2(b)); // the CAS refused it (pre-#999: an unconditional SET took the key back)
    // #1020: one renewal in flight at a time, so the stall queued exactly one, and it found B's key
    expect(a.sync.pub.evals.filter((e) => e.script === 'claimOrRenew').slice(claimsBefore).map((e) => e.answer)).toEqual([0]);
    expect(holders(a, b)).toEqual(['B']);
    expect(editorA.closed).toEqual({ code: 1013, reason: 'ccc:collab-try-later' });
    expect(warned('COLLAB_LEASE_LOST')).toHaveLength(1); // logged once per loss, not per tick
    expect(editorB.closed).toBeNull();

    await advance(); // A's copy, with no connection left, stores and unloads; its release leaves B's key alone
    expect(a.hp.getDocumentsCount()).toBe(0);
    expect(bus.read(LOCK)).toBe(v2(b));
    const back = a.connect('a2'); // the editor's reconnect lands on A again: routed to the owner, never a reload
    await advance();
    expect(authReplies(back)).toEqual(['authenticated']);
    expect(a.loads()).toBe(1);
    expect(b.hp.getConnectionsCount()).toBe(2);
    expect(holders(a, b)).toEqual(['B']);
  });

  it('while a lost copy is still resident (storing), a new connection on that node is routed to the owner, never joined to it', async () => {
    const { a, b, editorA } = await owned();
    a.sync.pub.stall();
    await advance(TTL + 1_000);
    b.connect('b', { sock: new PongingSocket() }); // B claims the expired key
    await advance();
    const live = a.hp.documents.get(DOC_NAME)!;
    editorA.deliver(syncFrame(new RemoteClient(live).edit(live, paragraph('pending')))); // A's copy: a store is pending
    await advance();
    a.storeHolds[a.stores()] = deferred(); // A's last-disconnect store will hang: its copy stays resident
    a.sync.pub.resume();
    await advance();
    expect(editorA.closed?.code).toBe(1013);
    expect(a.hp.getDocumentsCount()).toBe(1); // lost, still storing
    expect(a.hp.getConnectionsCount()).toBe(0);

    const again = a.connect('a2');
    await advance();
    expect(authReplies(again)).toEqual(['authenticated']); // relayed from B
    expect(a.hp.getConnectionsCount()).toBe(0); // never joined the lost copy
    expect(b.hp.getConnectionsCount()).toBe(2);
    a.storeHolds[a.stores() - 1].resolve();
    await advance();
    expect(a.hp.getDocumentsCount()).toBe(0);
    expect(bus.read(LOCK)).toBe(v2(b));
  });

  it('holdsLease ends at the deadline on the monotonic clock: the claim\'s send time + TTL - 2 s, with no renewal answered', async () => {
    const { a, editorA } = await owned(); // the claim was sent now (advance() moved no clock)
    a.sync.pub.stall(); // no renewal answered from here
    await advance(TTL - 2_000 - 100);
    expect(a.sync.holdsLease(DOC_NAME)).toBe(true);
    await advance(200);
    expect(a.sync.holdsLease(DOC_NAME)).toBe(false); // the key itself lives 2 s longer
    expect(bus.read(LOCK)).toBe(v2(a));
    expect(warned('COLLAB_LEASE_LOST')).toEqual([]); // an unanswered renewal is not a loss: nothing is closed
    expect(editorA.closed).toBeNull();
    // control: the held renewal (sent at +TTL/2) is answered: the lease holds again, until its own send time + TTL - 2 s
    a.sync.pub.resume();
    await advance();
    expect(a.sync.holdsLease(DOC_NAME)).toBe(true);
    await advance(3 * TTL); // renewals answered throughout
    expect(a.sync.holdsLease(DOC_NAME)).toBe(true);
  });

  it('a release by a node that does not hold the lease leaves the key; the holder\'s own release deletes it', async () => {
    const { a, b } = await owned();
    await expect(b.sync.releaseLock(DOC_NAME)).resolves.toBe(0); // pre-#999: an unconditional DEL
    expect(bus.read(LOCK)).toBe(v2(a));
    expect(b.sync.pub.evals).toEqual([{ script: 'releaseIfOwner', key: LOCK, answer: 0 }]);
    await expect(a.sync.releaseLock(DOC_NAME)).resolves.toBe(1); // control
    expect(bus.read(LOCK)).toBeNull();
  });

  it('a proxied load on a node without the lease is refused try-later and never becomes resident; a direct (API) load 503s', async () => {
    const { a, b } = await owned();
    const origin = await standIn('collabMsg:origin');
    await origin.proxy(`collabMsg:${b.sync.serverId}`, 'sock-w1', authFrame('w1')); // a stale-routed frame reaches B
    await advance();
    expect(origin.sentFrames().map(authReplyOf)).toEqual(['authenticated', 'denied']);
    expect(origin.sentFrames().map(deniedReason).filter(Boolean)).toEqual(['ccc:collab-load-try-later']);
    // RedisSync's hook runs after persistence's (the gateway registers it last), so the row was read, then the load
    // refused and the document destroyed: never resident, nothing broadcast or stored
    expect(b.hp.getDocumentsCount()).toBe(0);
    expect(b.stores()).toBe(0);
    expect(bus.read(LOCK)).toBe(v2(a));
    expect(holders(a, b)).toEqual(['A']);

    let direct: unknown = 'pending';
    b.gateway.openDirectConnection(DOC_NAME).then(
      () => (direct = 'opened'),
      (e: unknown) => (direct = e),
    );
    await advance();
    expect(direct).toEqual({ reason: 'ccc:collab-page-compacting' }); // the API's 503 (PageCompactingException)
    expect(b.hp.getDocumentsCount()).toBe(0);

    // control: with no lease held anywhere, the same proxied load claims it and loads
    const c = node(bus, 'C');
    void a.destroy();
    await advance();
    expect(a.destroyed()).toBe(true);
    expect(bus.read(LOCK)).toBeNull();
    await origin.proxy(`collabMsg:${c.sync.serverId}`, 'sock-w1b', authFrame('w1b'));
    await advance();
    expect(c.hp.getDocumentsCount()).toBe(1);
    expect(bus.read(LOCK)).toBe(v2(c));
    expect(holders(b, c)).toEqual(['C']);
  });

  it('W1: a new connection re-reads the owner instead of trusting a cached owner that has since unloaded', async () => {
    const { a, b, editorA } = await owned();
    const viaB = b.connect('b1');
    await advance();
    expect(authReplies(viaB)).toEqual(['authenticated']); // proxied to A; B caches A as the owner
    viaB.close(1000, 'tab closed');
    editorA.close(1000, 'tab closed');
    await advance(); // A stores, unloads, releases
    expect(a.hp.getDocumentsCount()).toBe(0);
    expect(bus.read(LOCK)).toBeNull();
    // ...but B's cache still names A (the unload broadcast has not reached B yet)
    b.sync.lockPromises[DOC_NAME] = Promise.resolve(a.sync.serverId);

    const next = b.connect('b2');
    await advance();
    expect(authReplies(next)).toEqual(['authenticated']);
    expect(a.loads()).toBe(1); // A never re-loaded it (pre-#999: proxied to A, which loaded it again)
    expect(b.loads()).toBe(1);
    expect(bus.read(LOCK)).toBe(v2(b));
    expect(holders(a, b)).toEqual(['B']);
  });

  it('an unload hook that runs while a newer lifetime of the document is resident (re-loaded meanwhile) keeps its lease and key', async () => {
    const { a, b } = await owned();
    // Hocuspocus removes a document from its map before `afterUnloadDocument`, and the CCC hooks before RedisSync's
    // await the database: a reconnect can load the document again in between. The old lifetime's release must not end
    // the new lifetime's lease (pre-#999: an unconditional DEL and clearInterval of the new renewal).
    await (a.sync as unknown as { afterUnloadDocument(p: unknown): Promise<void> }).afterUnloadDocument({ instance: a.hp, documentName: DOC_NAME });
    await advance(TTL);
    expect(bus.read(LOCK)).toBe(v2(a));
    expect(holders(a, b)).toEqual(['A']);
  });

  it('a plain (pre-#999) lease value is a foreign owner: routed to, never held, logged COLLAB_LEASE_FOREIGN_V1; and a pre-#999 node reaches us at the v2 value it reads', async () => {
    const b = node(bus, 'B');
    const old = await standIn('collabMsg:collab-old-node'); // a pre-#999 node subscribes at its plain serverId
    bus.write(LOCK, 'collab-old-node', TTL);
    const sock = b.connect('b');
    await advance();
    expect(old.got.map((m) => m.type)).toEqual(['proxy']); // routed to the old owner
    expect(b.loads()).toBe(0);
    expect(b.sync.holdsLease(DOC_NAME)).toBe(false);
    expect(warned('COLLAB_LEASE_FOREIGN_V1')).toHaveLength(1);
    expect(authReplies(sock)).toEqual([]); // the stand-in answers nothing

    // B's own load (a stale proxied frame) is refused: the old node's value is not ours
    await old.proxy(`collabMsg:${b.sync.serverId}`, 'sock-v1', authFrame('v1'));
    await advance();
    expect(b.hp.getDocumentsCount()).toBe(0);
    expect(old.sentFrames().map(deniedReason).filter(Boolean)).toEqual(['ccc:collab-load-try-later']);
    expect(bus.read(LOCK)).toBe('collab-old-node');

    // the reverse: B owns; a pre-#999 node publishes to `collabMsg:<value it read>` = `collabMsg:v2:<B>`, and B answers
    bus.remove(LOCK);
    const ownerEditor = b.connect('b-owner', { sock: new PongingSocket() });
    await advance();
    expect(bus.read(LOCK)).toBe(v2(b));
    const before = old.sentFrames().length;
    await old.proxy(`collabMsg:${v2(b)}`, 'sock-from-old', authFrame('from-old'));
    await advance();
    expect(old.sentFrames().slice(before).map(authReplyOf)).toEqual(['authenticated']);

    // the deploy overlap: the pre-#999 node's unconditional renewal SET takes the key; B learns it at its next renewal,
    // stops holding and closes its connections, and a reconnect through B is routed to the old node
    const relayedBefore = old.got.length;
    bus.write(LOCK, 'collab-old-node', TTL);
    await advance(TTL / 2);
    expect(b.sync.holdsLease(DOC_NAME)).toBe(false);
    expect(warned('COLLAB_LEASE_LOST')).toHaveLength(1);
    expect(ownerEditor.closed).toEqual({ code: 1013, reason: 'ccc:collab-try-later' });
    expect(old.got.slice(relayedBefore).filter((m) => m.type === 'close')).toEqual([
      expect.objectContaining({ code: 1013, reason: 'ccc:collab-try-later' }), // the proxied connection's close, relayed
    ]);
    const proxiedBefore = old.got.filter((m) => m.type === 'proxy').length;
    b.connect('b-again');
    await advance();
    expect(old.got.filter((m) => m.type === 'proxy').length).toBeGreaterThan(proxiedBefore);
    expect(bus.read(LOCK)).toBe('collab-old-node');
  });

  it('failover bound: 10 key-loss failovers leave at most one two-holder window each, never longer than one renewal interval, then exactly one holder', async () => {
    const a = node(bus, 'A');
    const b = node(bus, 'B');
    const nodes = [a, b];
    nodes[0].connect('e0', { sock: new PongingSocket() });
    await advance();
    let owner = 0;
    let seed = 999;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const episodes: Array<{ windows: number; longest: number; losses: number; holder: string[] }> = [];
    for (let ep = 0; ep < 10; ep++) {
      const other = nodes[1 - owner];
      await advance(Math.floor(rand() * (TTL / 2))); // anywhere in the owner's renewal cycle
      bus.remove(LOCK); // an async failover loses the key
      // half the episodes: an editor reaches the other node at once (it claims first: the worst case); the rest later
      // (the owner's renewal may recreate the key first, and the editor is proxied: no window at all)
      if (ep % 2 === 1) await advance(Math.floor(rand() * (TTL / 2)));
      const lostBefore = warned('COLLAB_LEASE_LOST').length;
      other.connect(`e${ep + 1}`, { sock: new PongingSocket() });
      let both = false;
      let windows = 0;
      let start = 0;
      let longest = 0;
      for (let t = 0; t <= 2 * TTL; t += 100) {
        await advance(100);
        const now = a.sync.holdsLease(DOC_NAME) && b.sync.holdsLease(DOC_NAME);
        if (now && !both) {
          windows++;
          start = t;
        }
        if (now) longest = Math.max(longest, t - start + 100);
        both = now;
      }
      const holder = holders(a, b);
      expect(nodes.filter((n) => n.hp.getDocumentsCount() > 0).map((n) => n.name)).toEqual(holder); // the lost copy unloaded
      episodes.push({ windows, longest, losses: warned('COLLAB_LEASE_LOST').length - lostBefore, holder });
      owner = holder[0] === 'A' ? 0 : 1;
      expect(bus.read(LOCK)).toBe(v2(nodes[owner]));
    }
    // sampled every 100 ms, so a window shorter than a sample can go unseen; each one ends in exactly one loss
    expect(episodes.every((e) => e.windows <= 1 && e.losses <= 1 && e.windows <= e.losses)).toBe(true);
    expect(episodes.every((e) => e.longest <= TTL / 2 + 100)).toBe(true); // ends at the loser's next renewal
    expect(episodes.every((e) => e.holder.length === 1)).toBe(true); // then one holder: padding resumes there only
    expect(episodes.filter((e) => e.windows === 1).length).toBeGreaterThanOrEqual(5); // anti-vacuity: the worst case ran
  }, HEAVY_TEST_MS);
});
