import { Controller, HttpStatus, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { SkipThrottle, ThrottlerGuard, ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import Redis from 'ioredis';
import * as net from 'node:net';
import { AI_CHAT_THROTTLER } from '../../integrations/throttle/throttler-names';
import { ThrottleModule } from '../../integrations/throttle/throttle.module';
import { RetryAfterModule } from '../request-controls/retry-after.module';
import { REDIS_CLIENT_HARDENING, harden } from './redis-client-hardening';
import { THROTTLE_MAX_IN_FLIGHT, THROTTLE_REDIS_BOUNDS, throttleStorage } from './throttle-storage';

/**
 * wiki-v2 #1285: the throttler storage under real Redis faults — NOT upstream Docmost code. Every fault is injected on
 * a real TCP socket (a minimal RESP stand-in): a reset (RST), silence, slow replies, a closed port. The HTTP blocks
 * boot the real ThrottleModule (its EnvironmentModule is replaced to point it at the stand-in) behind the stock
 * ThrottlerGuard, as AuthController uses it.
 */

let mockRedisUrl = '';
jest.mock('../../integrations/environment/environment.module', () => {
  const { Global, Module } = jest.requireActual('@nestjs/common');
  const { EnvironmentService } = jest.requireActual('../../integrations/environment/environment.service');
  class EnvironmentModule {}
  Module({
    providers: [{ provide: EnvironmentService, useValue: { getRedisUrl: () => mockRedisUrl } }],
    exports: [EnvironmentService],
  })(EnvironmentModule);
  Global()(EnvironmentModule);
  return { EnvironmentModule };
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A race deadline that never keeps jest alive after the run. */
const deadline = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
const quietLog = { warn: () => undefined, log: () => undefined };

type Mode = 'ok' | 'silent' | 'slow' | 'reset-at-accept';
const EVAL_REPLY = '*4\r\n:1\r\n:60000\r\n:0\r\n:0\r\n'; // totalHits, timeToExpire (ms), isBlocked, timeToBlockExpire (ms)
const INFO = '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
const INFO_REPLY = `$${Buffer.byteLength(INFO)}\r\n${INFO}\r\n`;

/** RESP stand-in: answers INFO (the ready check), EVAL (the storage's script) and anything else with +OK. */
class FakeRedis {
  mode: Mode = 'ok';
  /** Reset the connection when the next EVAL arrives (counted), then behave per `mode`. */
  resetNextEval = false;
  evals = 0;
  evalReplies = 0;
  connections = 0;
  private readonly server = net.createServer((s) => this.accept(s));
  private readonly sockets = new Set<net.Socket>();
  private readonly backlog = new Map<net.Socket, string[]>();
  private slowTimer?: ReturnType<typeof setInterval>;

  async listen(): Promise<number> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return (this.server.address() as net.AddressInfo).port;
  }

  /** One queued reply per socket every `everyMs` while slow. */
  slow(everyMs: number): void {
    this.mode = 'slow';
    this.slowTimer = setInterval(() => {
      for (const [s, q] of this.backlog) if (q.length) this.write(s, q.shift()!);
    }, everyMs);
  }

  /** Back to answering at once, flushing every held reply in order. */
  heal(): void {
    clearInterval(this.slowTimer);
    this.mode = 'ok';
    for (const [s, q] of this.backlog) for (const reply of q.splice(0)) this.write(s, reply);
  }

  private write(s: net.Socket, reply: string): void {
    if (reply === EVAL_REPLY) this.evalReplies += 1;
    s.write(reply);
  }

  async close(): Promise<void> {
    clearInterval(this.slowTimer);
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private accept(s: net.Socket): void {
    this.connections += 1;
    if (this.mode === 'reset-at-accept') {
      s.resetAndDestroy();
      return;
    }
    this.sockets.add(s);
    this.backlog.set(s, []);
    s.on('error', () => undefined);
    s.on('close', () => {
      this.sockets.delete(s);
      this.backlog.delete(s);
    });
    let buf = Buffer.alloc(0);
    s.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = parseCommand(buf);
        if (!parsed) return;
        buf = buf.subarray(parsed.used);
        if (!this.answer(s, parsed.args[0].toUpperCase())) return;
      }
    });
  }

  /** False once the socket is gone. */
  private answer(s: net.Socket, name: string): boolean {
    if (name === 'EVAL') {
      this.evals += 1;
      if (this.resetNextEval) {
        this.resetNextEval = false;
        s.resetAndDestroy();
        return false;
      }
      if (this.mode === 'silent') return true;
    }
    const reply = name === 'EVAL' ? EVAL_REPLY : name === 'INFO' ? INFO_REPLY : '+OK\r\n';
    const q = this.backlog.get(s)!;
    if (this.mode === 'slow' && (name === 'EVAL' || q.length)) q.push(reply);
    else this.write(s, reply);
    return true;
  }
}

/** One RESP array of bulk strings (what ioredis sends), or null until it is complete. */
function parseCommand(buf: Buffer): { args: string[]; used: number } | null {
  const line = (from: number) => {
    const end = buf.indexOf('\r\n', from);
    return end < 0 ? null : { text: buf.toString('utf8', from, end), next: end + 2 };
  };
  const head = line(0);
  if (!head) return null;
  let at = head.next;
  const args: string[] = [];
  for (let i = 0; i < Number(head.text.slice(1)); i += 1) {
    const len = line(at);
    if (!len) return null;
    const size = Number(len.text.slice(1));
    if (buf.length < len.next + size + 2) return null;
    args.push(buf.toString('utf8', len.next, len.next + size));
    at = len.next + size + 2;
  }
  return { args, used: at };
}

/** The client exactly as throttle.module.ts builds it. */
function throttleClient(port: number): Redis {
  return harden(
    new Redis({ host: '127.0.0.1', port, keyPrefix: 'throttle:', ...THROTTLE_REDIS_BOUNDS, ...REDIS_CLIENT_HARDENING }),
    'throttle-spec',
    quietLog,
  );
}

const hit = (storage: ThrottlerStorage) => storage.increment('203.0.113.1', 60_000, 10, 60_000, 'auth');

/** Settles to the rejection (or 'resolved'), so a batch can be awaited without unhandled rejections. */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved' as const,
    (e: unknown) => e,
  );

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const once = (client: Redis, event: string) => new Promise<void>((r) => client.once(event, () => r()));

describe('throttle storage under real Redis faults (wiki-v2 #1285)', () => {
  let fake: FakeRedis;
  let client: Redis | undefined;
  beforeEach(() => {
    fake = new FakeRedis();
  });
  afterEach(async () => {
    client?.disconnect();
    client = undefined;
    await fake.close();
  });

  it('a sustained reset at accept: every hit is refused 503 at once and nothing is queued', async () => {
    fake.mode = 'reset-at-accept';
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client);
    await sleep(300); // a few refused connects
    expect(fake.connections).toBeGreaterThan(0);

    const started = performance.now();
    const results = await Promise.all(Array.from({ length: 50 }, () => outcome(hit(storage))));
    expect(performance.now() - started).toBeLessThan(200);
    for (const r of results) expect(r).toBeInstanceOf(ServiceUnavailableException);
    expect((client as unknown as { offlineQueue: { length: number } }).offlineQueue.length).toBe(0);
  });

  it('logs one line on entering failure (the cap counts) and one on recovery, never one per hit', async () => {
    const log = { warn: jest.fn(), log: jest.fn() };
    fake.mode = 'reset-at-accept';
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client, log);
    for (let i = 0; i < 20; i += 1) expect(await outcome(hit(storage))).toBeInstanceOf(ServiceUnavailableException);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toMatch(/^throttle storage unavailable, answering 503: Error: Stream isn't writeable/);
    expect(log.log).not.toHaveBeenCalled();

    fake.mode = 'ok';
    await once(client, 'ready');
    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1 });
    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1 });
    expect(log.log.mock.calls).toEqual([['throttle storage recovered']]);

    // The in-flight cap is a failure too: a slow server fills it, and the refusal logs once.
    fake.slow(1500);
    const burst = await Promise.all(Array.from({ length: THROTTLE_MAX_IN_FLIGHT + 20 }, () => outcome(hit(storage))));
    expect(burst.filter((r) => r instanceof ServiceUnavailableException)).toHaveLength(THROTTLE_MAX_IN_FLIGHT + 20);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[1][0]).toContain(`${THROTTLE_MAX_IN_FLIGHT} commands already in flight`);
  }, 10_000);

  it('a reset mid-EVAL: the command is never resent on the next connection', async () => {
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client);
    await once(client, 'ready');
    fake.resetNextEval = true;
    const pending = outcome(hit(storage));
    await once(client, 'close');
    await once(client, 'ready'); // reconnected
    expect(await pending).toBeInstanceOf(ServiceUnavailableException);
    await sleep(200);
    expect(fake.evals).toBe(1);
    expect(fake.connections).toBe(2);
  });

  it('a silent server: the hit is refused 503 after ~1 s and the socket is torn down by ~4 s', async () => {
    fake.mode = 'silent';
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client);
    await once(client, 'ready');
    const started = performance.now();
    const closed = once(client, 'close').then(() => performance.now() - started);
    const refused = outcome(hit(storage)).then((r) => ({ r, at: performance.now() - started }));

    const { r, at } = await refused;
    expect(r).toBeInstanceOf(ServiceUnavailableException);
    expect(at).toBeLessThan(1500);
    const closedAt = await Promise.race([closed, deadline(6000).then(() => Infinity)]);
    expect(closedAt).toBeGreaterThan(3500);
    expect(closedAt).toBeLessThan(5000);
  }, 10_000);

  it(`a slow server: at most ${THROTTLE_MAX_IN_FLIGHT} commands in flight, the socket stays up, then it drains and recovers`, async () => {
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client);
    await once(client, 'ready');
    let closes = 0;
    client.on('close', () => (closes += 1));
    fake.slow(1500);

    let maxInFlight = 0;
    const burst = (n: number) =>
      Array.from({ length: n }, () => {
        const p = outcome(hit(storage));
        maxInFlight = Math.max(maxInFlight, client!.commandQueue.length);
        return p;
      });
    const first = burst(400);
    const startedRefusing = performance.now();
    const refusedAtOnce = (await Promise.race([Promise.all(first.slice(THROTTLE_MAX_IN_FLIGHT)), deadline(500)])) as unknown[];
    expect(performance.now() - startedRefusing).toBeLessThan(200);
    for (const r of refusedAtOnce) expect(r).toBeInstanceOf(ServiceUnavailableException);
    await sleep(100);
    expect(fake.evals).toBe(THROTTLE_MAX_IN_FLIGHT); // all sent before the first slow reply

    // Keep pressing through the first slow reply: still capped, still the same socket.
    for (let i = 0; i < 16; i += 1) {
      for (const r of await Promise.all(burst(5))) expect(r).toBeInstanceOf(ServiceUnavailableException);
      await sleep(100);
    }
    expect(maxInFlight).toBeLessThanOrEqual(THROTTLE_MAX_IN_FLIGHT);
    expect(fake.evalReplies).toBeGreaterThan(0); // the first slow reply arrived on the same socket
    expect(fake.evals - fake.evalReplies).toBeLessThanOrEqual(THROTTLE_MAX_IN_FLIGHT);
    expect(closes).toBe(0);
    expect(client.status).toBe('ready');

    fake.heal();
    for (const r of await Promise.all(first.slice(0, THROTTLE_MAX_IN_FLIGHT))) {
      expect(r).toBeInstanceOf(ServiceUnavailableException); // each timed out after 1 s
    }
    const drainBy = performance.now() + 2000;
    while (client.commandQueue.length > 0 && performance.now() < drainBy) await sleep(20);
    expect(client.commandQueue.length).toBe(0);
    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    expect(closes).toBe(0);
  }, 10_000);

  it('a socket-timeout timer armed on a dropped connection never destroys the next, healthy one', async () => {
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client);
    await once(client, 'ready');
    let closes = 0;
    client.on('close', () => (closes += 1));
    fake.resetNextEval = true; // the EVAL arms the 4 s socket timeout, then the connection drops
    const started = performance.now();
    void outcome(hit(storage));
    await once(client, 'ready');
    while (performance.now() - started < 5000) {
      await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1 });
      await sleep(250);
    }
    expect(closes).toBe(1);
    expect(fake.connections).toBe(2);
  }, 10_000);
});

@SkipThrottle({ [AI_CHAT_THROTTLER]: true })
@UseGuards(ThrottlerGuard)
@Controller('auth-probe')
class AuthProbeController {
  @Post('login')
  login() {
    return { ok: true };
  }
}

describe('the real ThrottleModule behind the stock auth ThrottlerGuard (wiki-v2 #1285)', () => {
  let fake: FakeRedis | undefined;
  let app: NestFastifyApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    await fake?.close();
    fake = undefined;
  });

  async function boot(port: number): Promise<NestFastifyApplication> {
    mockRedisUrl = `redis://127.0.0.1:${port}/0`;
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottleModule, RetryAfterModule],
      controllers: [AuthProbeController],
    }).compile();
    const booted = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await booted.init();
    await booted.getHttpAdapter().getInstance().ready();
    return booted;
  }
  const storageClient = (a: NestFastifyApplication) => {
    const storage = a.get(ThrottlerStorage);
    expect(storage).toBeInstanceOf(ThrottlerStorageRedisService);
    return (storage as ThrottlerStorageRedisService).redis as Redis;
  };
  const login = (a: NestFastifyApplication) => a.inject({ method: 'POST', url: '/auth-probe/login', payload: {} });
  const expectUnavailable = (res: Awaited<ReturnType<typeof login>>, port: number) => {
    expect(res.statusCode).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body).not.toContain('127.0.0.1');
    expect(res.body).not.toContain(String(port));
  };

  it('control: a healthy Redis admits the login', async () => {
    fake = new FakeRedis();
    app = await boot(await fake.listen());
    await once(storageClient(app), 'ready');
    expect((await login(app)).statusCode).toBe(HttpStatus.CREATED);
  });

  it('a silent Redis: 503 with Retry-After in about a second, never a hang or a 500', async () => {
    fake = new FakeRedis();
    const port = await fake.listen();
    app = await boot(port);
    await once(storageClient(app), 'ready');
    fake.mode = 'silent';
    const started = performance.now();
    const res = await Promise.race([login(app), deadline(3000).then(() => null)]);
    expect(res).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(1500);
    expectUnavailable(res!, port);
  });

  it('Redis down at boot: 503 with Retry-After at once', async () => {
    const port = await freePort();
    app = await boot(port);
    const started = performance.now();
    const res = await Promise.race([login(app), deadline(3000).then(() => null)]);
    expect(res).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(300);
    expectUnavailable(res!, port);
  });

  it('module destroy disconnects the injected client', async () => {
    fake = new FakeRedis();
    app = await boot(await fake.listen());
    const client = storageClient(app);
    await once(client, 'ready');
    const ended = once(client, 'end');
    await app.close();
    app = undefined;
    expect(await Promise.race([ended.then(() => 'end'), deadline(1000).then(() => client.status)])).toBe('end');
  });
});
