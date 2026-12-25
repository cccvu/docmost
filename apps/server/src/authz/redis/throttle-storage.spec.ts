import {
  Controller,
  HttpStatus,
  Injectable,
  Post,
  ServiceUnavailableException,
  UseGuards,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { InjectThrottlerStorage, SkipThrottle, ThrottlerGuard, ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import Redis from 'ioredis';
import * as net from 'node:net';
import { AI_CHAT_THROTTLER } from '../../integrations/throttle/throttler-names';
import { ThrottleModule } from '../../integrations/throttle/throttle.module';
import { Public } from '../../common/decorators/public.decorator';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { SocketLimitLog } from '../collab-ingress/socket-limit-log';
import { RetryAfterModule } from '../request-controls/retry-after.module';
import { PublicSurfaceThrottlerGuard } from '../route-guard/public-surface-throttler.guard';
import { REDIS_CLIENT_HARDENING, harden } from './redis-client-hardening';
import {
  FailureEpisodeLog,
  THROTTLE_CAP_WINDOW_MS,
  THROTTLE_MAX_IN_FLIGHT,
  THROTTLE_REDIS_BOUNDS,
  throttleStorage,
} from './throttle-storage';

/**
 * wiki-v2 #1285: the throttler storage under real Redis faults — NOT upstream Docmost code. Every fault is injected on
 * a real TCP socket (a minimal RESP stand-in): a reset (RST), silence, slow replies, a closed port. The HTTP blocks
 * boot the real ThrottleModule (its EnvironmentModule is replaced to point it at the stand-in) behind the stock
 * ThrottlerGuard, as AuthController uses it, and the @Public surface's APP_GUARD, as AppModule registers it.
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

  it('logs one line on entering failure and one on recovery, counting the failed hits, never one per hit', async () => {
    const log = { warn: jest.fn(), log: jest.fn() };
    fake.mode = 'reset-at-accept';
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client, log, 0);
    for (let i = 0; i < 20; i += 1) expect(await outcome(hit(storage))).toBeInstanceOf(ServiceUnavailableException);
    expect(log.warn.mock.calls).toEqual([[expect.stringMatching(/^throttle storage unavailable: Error: Stream isn't writeable/)]]);
    expect(log.log).not.toHaveBeenCalled();

    fake.mode = 'ok';
    await once(client, 'ready');
    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1 });
    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1 });
    expect(log.log.mock.calls).toEqual([[expect.stringMatching(/^throttle storage recovered \(20 failed hit\(s\) over \d+(\.\d)?s\)$/)]]);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('a healthy Redis answers a burst far past the in-flight cap: no hit is refused', async () => {
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client, quietLog);
    await once(client, 'ready');
    const results = await Promise.all(Array.from({ length: THROTTLE_MAX_IN_FLIGHT * 4 }, () => outcome(hit(storage))));
    expect(results.filter((r) => r !== 'resolved')).toEqual([]);
    expect(fake.evals).toBe(THROTTLE_MAX_IN_FLIGHT * 4);
  });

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

  it(`a slow server: after the first timeouts at most ${THROTTLE_MAX_IN_FLIGHT} commands in flight, the socket stays up, then it drains, recovers and the cap lapses`, async () => {
    const log = { warn: jest.fn(), log: jest.fn() };
    client = throttleClient(await fake.listen());
    const storage = throttleStorage(client, log, 0);
    await once(client, 'ready');
    let closes = 0;
    client.on('close', () => (closes += 1));
    fake.slow(1500);

    // Before any command has failed there is no cap: the whole first burst is sent, and each hit times out at 1 s.
    const first = Array.from({ length: 400 }, () => outcome(hit(storage)));
    await sleep(100);
    expect(fake.evals).toBe(400);
    for (const r of await Promise.all(first)) expect(r).toBeInstanceOf(ServiceUnavailableException);
    const failedAt = performance.now();
    expect(client.commandQueue.length).toBeGreaterThanOrEqual(THROTTLE_MAX_IN_FLIGHT); // the timed-out commands stay

    // Now capped: every hit is refused at once, nothing more is sent, and the socket stays up through the slow replies.
    for (let i = 0; i < 16; i += 1) {
      const started = performance.now();
      for (const r of await Promise.all(Array.from({ length: 5 }, () => outcome(hit(storage))))) {
        expect(r).toBeInstanceOf(ServiceUnavailableException);
      }
      expect(performance.now() - started).toBeLessThan(200);
      await sleep(100);
    }
    expect(fake.evals).toBe(400);
    expect(fake.evalReplies).toBeGreaterThan(0); // the first slow reply arrived on the same socket
    expect(closes).toBe(0);
    expect(client.status).toBe('ready');
    expect(log.warn).toHaveBeenCalledTimes(1); // one line for the whole episode

    fake.heal();
    const drainBy = performance.now() + 2000;
    while (client.commandQueue.length > 0 && performance.now() < drainBy) await sleep(20);
    expect(client.commandQueue.length).toBe(0);
    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    expect(log.log).toHaveBeenCalledTimes(1);
    expect(closes).toBe(0);

    // Once the window after the last failed command has passed, a burst past the cap is answered in full again.
    await sleep(Math.max(0, failedAt + THROTTLE_CAP_WINDOW_MS + 100 - performance.now()));
    fake.slow(1500);
    const second = Array.from({ length: THROTTLE_MAX_IN_FLIGHT + 50 }, () => outcome(hit(storage)));
    await sleep(100);
    expect(fake.evals).toBe(400 + 1 + THROTTLE_MAX_IN_FLIGHT + 50);
    fake.heal();
    expect((await Promise.all(second)).filter((r) => r !== 'resolved')).toEqual([]);
  }, 15_000);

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

describe('FailureEpisodeLog: at most one line per interval, the last line is the current state', () => {
  const lines = {
    failing: (detail: string) => `failing: ${detail}`,
    recovered: (n: number, sec: number) => `recovered: ${n} over ${sec}s`,
  };
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('a flapping Redis writes one line per interval, never one per hit, and ends on the current state', () => {
    const log = { warn: jest.fn(), log: jest.fn() };
    const episodes = new FailureEpisodeLog(log, lines, 10_000);
    for (let i = 0; i < 100; i += 1) {
      episodes.failed(new Error('Command timed out'));
      episodes.answered();
      jest.advanceTimersByTime(50);
    }
    // 5 s of flapping: the first failure is written; every later change waits for the interval.
    expect(log.warn.mock.calls).toEqual([['failing: Error: Command timed out']]);
    expect(log.log).not.toHaveBeenCalled();

    jest.advanceTimersByTime(5_000); // the interval ends while answering: the recovery is written, with every failure
    expect(log.log.mock.calls).toEqual([['recovered: 100 over 10s']]);
    jest.advanceTimersByTime(60_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.log).toHaveBeenCalledTimes(1);
  });

  it('a change undone inside the interval is never written', () => {
    const log = { warn: jest.fn(), log: jest.fn() };
    const episodes = new FailureEpisodeLog(log, lines, 10_000);
    episodes.failed(new Error('down'));
    jest.advanceTimersByTime(1_000);
    episodes.answered();
    jest.advanceTimersByTime(1_000);
    episodes.failed(new Error('down again'));
    jest.advanceTimersByTime(60_000);
    expect(log.warn.mock.calls).toEqual([['failing: Error: down']]);
    expect(log.log).not.toHaveBeenCalled();
  });

});

@Public()
@Controller('public-probe')
class PublicProbeController {
  @Post('open')
  open() {
    return { ok: true };
  }
}

/** A hit after every module is destroyed, before the HTTP listener closes: what a request still in flight gets. */
@Injectable()
class ShutdownProbe implements BeforeApplicationShutdown {
  hitBeforeListenerCloses?: unknown;
  constructor(@InjectThrottlerStorage() private readonly storage: ThrottlerStorage) {}
  async beforeApplicationShutdown(): Promise<void> {
    this.hitBeforeListenerCloses = await outcome(hit(this.storage));
  }
}

@SkipThrottle({ [AI_CHAT_THROTTLER]: true })
@UseGuards(ThrottlerGuard)
@Controller('auth-probe')
class AuthProbeController {
  @Post('login')
  login() {
    return { ok: true };
  }
}

describe('the real ThrottleModule behind the stock auth ThrottlerGuard and the @Public APP_GUARD (wiki-v2 #1285)', () => {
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
      controllers: [AuthProbeController, PublicProbeController],
      providers: [
        { provide: APP_GUARD, useClass: PublicSurfaceThrottlerGuard },
        // trust unknown, as in native mode or before the platform answers
        { provide: CollabClientTrust, useValue: new CollabClientTrust({ fetchTrust: null, limitLog: new SocketLimitLog({ warn: () => undefined }) }) },
        ShutdownProbe,
      ],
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
  const publicOpen = (a: NestFastifyApplication) =>
    a.inject({ method: 'POST', url: '/public-probe/open', payload: {}, headers: { 'x-real-ip': '203.0.113.9' } });
  const expectUnavailable = (res: Awaited<ReturnType<typeof login>>, port: number) => {
    expect(res.statusCode).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body).not.toContain('127.0.0.1');
    expect(res.body).not.toContain(String(port));
  };

  /** Both routes at once: the login and the @Public route, each raced against a deadline. */
  async function bothRoutes(a: NestFastifyApplication) {
    const started = performance.now();
    const timed = <T>(p: Promise<T>) =>
      Promise.race([p.then((res) => ({ res, ms: performance.now() - started })), deadline(3000).then(() => null)]);
    const [auth, open] = await Promise.all([timed(login(a)), timed(publicOpen(a))]);
    expect(auth).not.toBeNull();
    expect(open).not.toBeNull();
    return { auth: auth!, open: open! };
  }

  it('control: a healthy Redis admits the login and the @Public request', async () => {
    fake = new FakeRedis();
    app = await boot(await fake.listen());
    await once(storageClient(app), 'ready');
    const { auth, open } = await bothRoutes(app);
    expect(auth.res.statusCode).toBe(HttpStatus.CREATED);
    expect(open.res.statusCode).toBe(HttpStatus.CREATED);
    expect(fake.evals).toBe(2);
  });

  it('a silent Redis: the login gets 503 with Retry-After and the @Public request is admitted, each in about a second', async () => {
    fake = new FakeRedis();
    const port = await fake.listen();
    app = await boot(port);
    await once(storageClient(app), 'ready');
    fake.mode = 'silent';
    const { auth, open } = await bothRoutes(app);
    expect(auth.ms).toBeLessThan(1500);
    expectUnavailable(auth.res, port);
    expect(open.ms).toBeLessThan(1500);
    expect(open.res.statusCode).toBe(HttpStatus.CREATED);
    expect(fake.evals).toBe(2); // the @Public request did reach the storage
  });

  it('Redis down at boot: the login gets 503 with Retry-After and the @Public request is admitted, both at once', async () => {
    const port = await freePort();
    app = await boot(port);
    const { auth, open } = await bothRoutes(app);
    expect(auth.ms).toBeLessThan(300);
    expectUnavailable(auth.res, port);
    expect(open.ms).toBeLessThan(300);
    expect(open.res.statusCode).toBe(HttpStatus.CREATED);
  });

  it('the injected client is disconnected at application shutdown, not while modules are destroyed', async () => {
    fake = new FakeRedis();
    app = await boot(await fake.listen());
    const client = storageClient(app);
    await once(client, 'ready');
    const ended = once(client, 'end');
    const probe = app.get(ShutdownProbe);
    await app.close();
    app = undefined;
    expect(probe.hitBeforeListenerCloses).toBe('resolved');
    expect(await Promise.race([ended.then(() => 'end'), deadline(1000).then(() => client.status)])).toBe('end');
  });
});
