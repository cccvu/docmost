import {
  Controller,
  ExecutionContext,
  HttpStatus,
  Logger,
  Post,
  ServiceUnavailableException,
  type Provider,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Public, IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PLATFORM_PUBLIC_KEY } from './platform-authz.decorator';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { SocketLimitLog } from '../collab-ingress/socket-limit-log';

/**
 * Regression suite for the @Public-surface per-IP throttler (GitHub #29) — NOT upstream Docmost code.
 *
 * Proves the properties that matter: a @Public HTTP route is rate-limited (429 + the stock un-suffixed
 * Retry-After) once the per-IP limit is exceeded; until the platform's trusted-proxy list is known the guard keys
 * on X-Real-IP (a second X-Real-IP gets its own bucket) not on req.ip, and once it is known on the trusted-proxy walk,
 * which a direct caller cannot forge (#810); a non-@Public route is NEVER throttled; and the guard FAILS
 * OPEN when the throttle storage errors or hangs (a Redis outage must not 500/hang the anonymous surface).
 * A unit block pins the @Public/@PlatformPublic scoping predicate, and a source pin guards the APP_GUARD
 * registration. Same Fastify-adapter harness shape as authz/mode/native-auth-http.spec.ts.
 *
 * The guard reads its limit from env at CONSTRUCTION, so boot() sets a small, deterministic limit before the
 * app (and therefore the APP_GUARD singleton) is instantiated.
 */
import {
  PublicSurfaceThrottlerGuard,
  isPublicHttpRoute,
} from './public-surface-throttler.guard';

const ENV_KEYS = ['PUBLIC_RATE_LIMIT_MAX', 'PUBLIC_RATE_LIMIT_TTL_MS'] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (ORIGINAL_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL_ENV[k];
  }
});

@Controller('probe')
class ProbeController {
  @Public()
  @Post('open')
  open() {
    return { ok: true };
  }

  @Post('closed')
  closed() {
    return { ok: true };
  }
}

/** A trust that never fetches: `unknown`, so the guard falls back to X-Real-IP (#810). */
const unknownTrust = () => new CollabClientTrust({ fetchTrust: null, limitLog: new SocketLimitLog({ warn: () => undefined }) });

async function boot(
  storageOverride?: Partial<ThrottlerStorage>,
  extraProviders: Provider[] = [],
): Promise<NestFastifyApplication> {
  // small, deterministic limit — read by the guard's constructor during module init below
  process.env.PUBLIC_RATE_LIMIT_MAX = '2';
  process.env.PUBLIC_RATE_LIMIT_TTL_MS = '60000';
  let builder = Test.createTestingModule({
    // forRoot provides the (in-memory) ThrottlerStorage + Reflector the guard injects. Its named
    // throttlers are irrelevant — the guard uses its OWN isolated options object.
    imports: [
      ThrottlerModule.forRoot({
        throttlers: [{ name: 'ignored', ttl: 60_000, limit: 1000 }],
      }),
    ],
    controllers: [ProbeController],
    providers: [
      Reflector,
      { provide: APP_GUARD, useClass: PublicSurfaceThrottlerGuard },
      // the guard requires the client trust (#1279); unknown unless a block provides its own
      ...(extraProviders.length ? extraProviders : [{ provide: CollabClientTrust, useValue: unknownTrust() }]),
    ],
  });
  if (storageOverride) {
    builder = builder
      .overrideProvider(ThrottlerStorage)
      .useValue(storageOverride);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('PublicSurfaceThrottlerGuard — HTTP boundary (#29)', () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    app = await boot();
  });
  afterAll(async () => {
    await app?.close();
  });

  const open = (headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/probe/open', payload: {}, headers });

  it('rate-limits a @Public route per X-Real-IP: 429 + a sane Retry-After once the limit is exceeded', async () => {
    const ip = { 'x-real-ip': '203.0.113.10' };
    expect((await open(ip)).statusCode).toBe(HttpStatus.CREATED);
    expect((await open(ip)).statusCode).toBe(HttpStatus.CREATED);
    const blocked = await open(ip);
    expect(blocked.statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    // stock (un-suffixed) header, and a real positive value clients can honor
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('keys on X-Real-IP, not req.ip: a DIFFERENT X-Real-IP keeps its own bucket (spoof-resistant, no global bucket)', async () => {
    const a = { 'x-real-ip': '203.0.113.20' };
    expect((await open(a)).statusCode).toBe(HttpStatus.CREATED);
    expect((await open(a)).statusCode).toBe(HttpStatus.CREATED);
    expect((await open(a)).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS); // IP A exhausted
    // IP B is unaffected — proves per-IP isolation (a global-bucket regression would 429 here)
    expect((await open({ 'x-real-ip': '203.0.113.21' })).statusCode).toBe(
      HttpStatus.CREATED,
    );
  });

  it('never throttles a non-@Public route (authenticated traffic is untouched)', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/probe/closed',
        payload: {},
        headers: { 'x-real-ip': '203.0.113.99' },
      });
      expect(res.statusCode).toBe(HttpStatus.CREATED);
    }
  });
});

describe('PublicSurfaceThrottlerGuard — keyed on the trusted-proxy walk once the platform serves its list (#810)', () => {
  const PROXY = '107.22.62.237';
  const ALB = '172.31.20.10';
  let app: NestFastifyApplication;
  let trust: CollabClientTrust;
  beforeAll(async () => {
    trust = new CollabClientTrust({
      fetchTrust: async () => ({ body: { trustedProxies: [PROXY], xffTrusted: true } }),
      limitLog: new SocketLimitLog({ warn: () => undefined }),
    });
    await trust.attempt();
    trust.stop();
    app = await boot(undefined, [{ provide: CollabClientTrust, useValue: trust }]);
  });
  afterAll(async () => {
    await app?.close();
  });

  /** A request as the ALB delivers it: the ALB is the peer, and it appended the address it saw to `sentXff`. */
  const viaAlb = (xff: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/probe/open', payload: {}, remoteAddress: ALB, headers: { ...headers, 'x-forwarded-for': xff } });

  it('a direct caller rotating a forged X-Real-IP (and XFF prefix) stays in its own bucket', async () => {
    expect((await viaAlb('203.0.113.50', { 'x-real-ip': '6.6.6.1' })).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb('9.9.9.9, 203.0.113.50', { 'x-real-ip': '6.6.6.2' })).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb(`${PROXY}, 203.0.113.50`, { 'x-real-ip': '6.6.6.3' })).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });

  it("a direct caller naming a proxied victim in X-Real-IP never spends the victim's bucket", async () => {
    const victim = '198.51.100.60';
    for (let i = 0; i < 3; i++) await viaAlb('203.0.113.51', { 'x-real-ip': victim });
    // the victim, through the front door (nginx overwrites X-Real-IP with the truth)
    expect((await viaAlb(`${victim}, ${PROXY}`, { 'x-real-ip': victim })).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb(`${victim}, ${PROXY}`, { 'x-real-ip': victim })).statusCode).toBe(HttpStatus.CREATED);
  });

  it('control: the share of one proxied client is per client, not per proxy', async () => {
    expect((await viaAlb(`198.51.100.61, ${PROXY}`)).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb(`198.51.100.61, ${PROXY}`)).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb(`198.51.100.61, ${PROXY}`)).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((await viaAlb(`198.51.100.62, ${PROXY}`)).statusCode).toBe(HttpStatus.CREATED);
  });

  it('requests the trust cannot key share ONE bucket, whatever X-Real-IP they forge (#834)', async () => {
    // UNKEYABLE_TRACKER: a refused key (here a hop left of the trusted proxy that is not an IP; two XFF lines are the
    // other refusal, which app.inject cannot send as two lines) falling through to X-Real-IP / req.ip would mint one
    // bucket per forged value.
    expect((await viaAlb(`not-an-ip, ${PROXY}`, { 'x-real-ip': '6.6.6.21' })).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb(`also-not-an-ip, ${PROXY}`, { 'x-real-ip': '6.6.6.22' })).statusCode).toBe(HttpStatus.CREATED);
    expect((await viaAlb(`still-not-an-ip, ${PROXY}`, { 'x-real-ip': '6.6.6.23' })).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS); // limit 2
  });

  it('while the trust is unknown it keys as before (X-Real-IP): no guessed key', async () => {
    const unknown = new CollabClientTrust({ fetchTrust: null, limitLog: new SocketLimitLog({ warn: () => undefined }) });
    const other = await boot(undefined, [{ provide: CollabClientTrust, useValue: unknown }]);
    try {
      const at = (realIp: string) =>
        other.inject({ method: 'POST', url: '/probe/open', payload: {}, remoteAddress: ALB, headers: { 'x-forwarded-for': '203.0.113.70', 'x-real-ip': realIp } });
      expect((await at('6.6.6.10')).statusCode).toBe(HttpStatus.CREATED);
      expect((await at('6.6.6.10')).statusCode).toBe(HttpStatus.CREATED);
      expect((await at('6.6.6.10')).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((await at('6.6.6.11')).statusCode).toBe(HttpStatus.CREATED); // today's key: X-Real-IP
    } finally {
      await other.close();
    }
  });
});

describe('PublicSurfaceThrottlerGuard — fails OPEN when throttle storage is unavailable (#29)', () => {
  it('admits the @Public request (200/201, not 500) when storage.increment REJECTS', async () => {
    const app = await boot({
      increment: async () => {
        throw new Error('redis down');
      },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/probe/open',
        payload: {},
        headers: { 'x-real-ip': '203.0.113.30' },
      });
      expect(res.statusCode).toBe(HttpStatus.CREATED);
    } finally {
      await app.close();
    }
  });

  it('admits the @Public request when storage.increment HANGS (fast-fail via the storage timeout)', async () => {
    const app = await boot({
      increment: () => new Promise(() => undefined) as never, // never resolves
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/probe/open',
        payload: {},
        headers: { 'x-real-ip': '203.0.113.31' },
      });
      expect(res.statusCode).toBe(HttpStatus.CREATED);
    } finally {
      await app.close();
    }
  }, 10_000);
});

describe('PublicSurfaceThrottlerGuard — fail-open logging (wiki-v2 #1285)', () => {
  type Answer = 'down' | 'ok' | 'blocked';
  let answer: Answer = 'down';
  let app: NestFastifyApplication;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  const lines = (spy: jest.SpyInstance) =>
    spy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('@Public rate limiter'));
  let n = 0;
  const open = () =>
    app.inject({ method: 'POST', url: '/probe/open', payload: {}, headers: { 'x-real-ip': `203.0.113.${100 + (n++ % 100)}` } });
  const FAILING =
    'PUBLIC_RATE_LIMIT_FAIL_OPEN @Public rate limiter failing OPEN (throttle storage unavailable): Error: connect ECONNREFUSED 127.0.0.1:6379 [ECONNREFUSED]';

  beforeEach(async () => {
    answer = 'down';
    app = await boot({
      increment: async () => {
        if (answer === 'down') {
          throw new ServiceUnavailableException('Rate limiting is temporarily unavailable; retry later.', {
            cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' }),
          });
        }
        const isBlocked = answer === 'blocked';
        return { totalHits: isBlocked ? 3 : 1, timeToExpire: 60, isBlocked, timeToBlockExpire: isBlocked ? 60 : 0 };
      },
    });
    // Only the clock and timers are faked: Fastify's inject runs on setImmediate / nextTick.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    jest.useRealTimers();
    warn.mockRestore();
    log.mockRestore();
    await app.close();
  });

  it('one line on entering fail-open and one on recovery counting the admitted requests; every request is admitted', async () => {
    for (let i = 0; i < 20; i++) expect((await open()).statusCode).toBe(HttpStatus.CREATED);
    expect(lines(warn)).toEqual([FAILING]);
    expect(lines(log)).toEqual([]);

    jest.advanceTimersByTime(4_000);
    answer = 'ok';
    expect((await open()).statusCode).toBe(HttpStatus.CREATED);
    expect((await open()).statusCode).toBe(HttpStatus.CREATED);
    expect(lines(log)).toEqual([]); // inside the interval: written when it ends
    jest.advanceTimersByTime(6_000);
    expect(lines(log)).toEqual(['@Public rate limiter recovered (20 request(s) admitted unthrottled over 4s)']);
    expect(lines(warn)).toHaveLength(1);
  });

  it('a real 429 while failing open ends the episode: it propagates, recovery is logged, and the next outage warns again', async () => {
    expect((await open()).statusCode).toBe(HttpStatus.CREATED);
    expect(lines(warn)).toEqual([FAILING]);

    answer = 'blocked';
    jest.advanceTimersByTime(10_000);
    expect((await open()).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(lines(log)).toEqual(['@Public rate limiter recovered (1 request(s) admitted unthrottled over 10s)']);

    answer = 'down';
    jest.advanceTimersByTime(10_000);
    expect((await open()).statusCode).toBe(HttpStatus.CREATED);
    expect(lines(warn)).toEqual([FAILING, FAILING]);
  });
});

describe('PublicSurfaceThrottlerGuard — getTracker fallback (wiki-v2 #1286)', () => {
  it('with no client-trust key and no X-Real-IP, the tracker is exactly req.ip', async () => {
    const guard = new PublicSurfaceThrottlerGuard({} as ThrottlerStorage, new Reflector(), unknownTrust());
    const tracker = (guard as unknown as { getTracker(req: object): Promise<string> }).getTracker.bind(guard);
    const ip = '198.51.100.7';
    expect(await tracker({ headers: {}, ip, raw: { headers: {}, socket: { remoteAddress: '10.0.0.9' } } })).toBe(ip);
  });
});

describe('isPublicHttpRoute — scoping predicate (#29)', () => {
  const handler = () => undefined;
  class Cls {}
  const ctx = (type: 'http' | 'ws' | 'rpc'): ExecutionContext =>
    ({
      getType: () => type,
      getHandler: () => handler,
      getClass: () => Cls,
    }) as unknown as ExecutionContext;
  // reflector stub returning true only for the given metadata key (like the real @Public/@PlatformPublic)
  const reflectorForKey = (key?: string): Reflector =>
    ({ getAllAndOverride: (k: string) => k === key }) as unknown as Reflector;

  it('is true for HTTP + @Public()', () => {
    expect(isPublicHttpRoute(reflectorForKey(IS_PUBLIC_KEY), ctx('http'))).toBe(
      true,
    );
  });

  it('is true for HTTP + @PlatformPublic() (matches the canonical route classifier, not just @Public)', () => {
    expect(
      isPublicHttpRoute(reflectorForKey(PLATFORM_PUBLIC_KEY), ctx('http')),
    ).toBe(true);
  });

  it('is false for an authenticated HTTP route (neither marker)', () => {
    expect(isPublicHttpRoute(reflectorForKey(undefined), ctx('http'))).toBe(
      false,
    );
  });

  it('is false for non-HTTP contexts (WS/RPC) even when the route is public', () => {
    expect(isPublicHttpRoute(reflectorForKey(IS_PUBLIC_KEY), ctx('ws'))).toBe(
      false,
    );
    expect(isPublicHttpRoute(reflectorForKey(IS_PUBLIC_KEY), ctx('rpc'))).toBe(
      false,
    );
  });
});

describe('app.module.ts wiring (#29)', () => {
  // Source pin (repo idiom, cf. platform-audit.wiring.spec.ts): guards against silently dropping the
  // provider — which would disable the whole feature with the suite otherwise green — without importing the
  // heavy AppModule graph.
  const src = readFileSync(join(__dirname, '..', '..', 'app.module.ts'), 'utf8');

  it('registers PublicSurfaceThrottlerGuard as a global APP_GUARD', () => {
    expect(src).toMatch(
      /provide:\s*APP_GUARD,\s*useClass:\s*PublicSurfaceThrottlerGuard/,
    );
    expect(src).toMatch(/import\s*\{\s*PublicSurfaceThrottlerGuard\s*\}/);
  });
});
