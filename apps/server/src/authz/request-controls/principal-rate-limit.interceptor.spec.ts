import {
  CanActivate,
  Controller,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { PrincipalRateLimitInterceptor } from './principal-rate-limit.interceptor';

/**
 * Regression suite for the per-principal `/api` rate limit (#467) — NOT upstream Docmost code.
 *
 * Proves: an authenticated route is limited per VERIFIED principal (`req.user.user.id`) with a 429 +
 * Retry-After once the limit is exceeded; a SINGLE bucket spans all endpoints (`principal:<id>`, NOT the
 * stock per-(class,handler) key — the cross-endpoint-scraper evasion the design fixes); distinct principals
 * keep distinct buckets; @Public (even with a principal) and no-principal (east-west) traffic is never
 * throttled; it FAILS OPEN, with a warning, when the storage errors or hangs; `count` mode observes (a warning)
 * without blocking; and a block self-heals once its window passes.
 */

/** Mimics JwtAuthGuard's population: sets the verified `{user,workspace}` principal from a header. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const id = req.headers['x-user-id'];
    if (id) req.user = { user: { id }, workspace: { id: 'ws1' } };
    return true;
  }
}

@Controller('probe')
class ProbeController {
  @Public()
  @Post('open')
  open() {
    return { ok: true };
  }

  // @Public with a principal attached: the public-route skip, not the no-principal skip, must exempt it.
  @Public()
  @UseGuards(FakeAuthGuard)
  @Post('open-authed')
  openAuthed() {
    return { ok: true };
  }

  @UseGuards(FakeAuthGuard)
  @Post('authed')
  authed() {
    return { ok: true };
  }

  @UseGuards(FakeAuthGuard)
  @Post('authed2')
  authed2() {
    return { ok: true };
  }
}

/** A deterministic per-key counter storage that mirrors the Redis increment contract (block on n>limit). */
function countingStorage(): ThrottlerStorage & { keys: string[] } {
  const hits = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    increment: async (key: string, ttl: number, limit: number, block: number) => {
      keys.push(key);
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      const over = n > limit;
      return {
        totalHits: n,
        timeToExpire: Math.ceil(ttl / 1000),
        isBlocked: over,
        timeToBlockExpire: over ? Math.ceil(block / 1000) : 0,
      };
    },
  } as unknown as ThrottlerStorage & { keys: string[] };
}

const ENV_KEYS = [
  'PRINCIPAL_RATE_LIMIT_MAX',
  'PRINCIPAL_RATE_LIMIT_TTL_MS',
  'PRINCIPAL_RATE_LIMIT_BLOCK_MS',
  'PRINCIPAL_RATE_LIMIT_MODE',
] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (ORIGINAL_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL_ENV[k];
  }
});

async function boot(opts?: {
  storage?: Partial<ThrottlerStorage>;
  env?: Partial<Record<(typeof ENV_KEYS)[number], string>>;
}): Promise<NestFastifyApplication> {
  process.env.PRINCIPAL_RATE_LIMIT_MAX = opts?.env?.PRINCIPAL_RATE_LIMIT_MAX ?? '2';
  process.env.PRINCIPAL_RATE_LIMIT_TTL_MS = opts?.env?.PRINCIPAL_RATE_LIMIT_TTL_MS ?? '60000';
  process.env.PRINCIPAL_RATE_LIMIT_BLOCK_MS = opts?.env?.PRINCIPAL_RATE_LIMIT_BLOCK_MS ?? '30000';
  process.env.PRINCIPAL_RATE_LIMIT_MODE = opts?.env?.PRINCIPAL_RATE_LIMIT_MODE ?? 'enforce';
  let builder = Test.createTestingModule({
    imports: [ThrottlerModule.forRoot({ throttlers: [{ name: 'ignored', ttl: 60_000, limit: 1000 }] })],
    controllers: [ProbeController],
    providers: [Reflector, FakeAuthGuard, { provide: APP_INTERCEPTOR, useClass: PrincipalRateLimitInterceptor }],
  });
  if (opts?.storage) builder = builder.overrideProvider(ThrottlerStorage).useValue(opts.storage);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

const post = (app: NestFastifyApplication, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload: {}, headers });

/** Captures the interceptor's warn lines (it logs through a Nest `Logger` instance). */
function spyWarn(): { lines: () => string[]; restore: () => void } {
  const spy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  return { lines: () => spy.mock.calls.map((c) => String(c[0])), restore: () => spy.mockRestore() };
}

describe('PrincipalRateLimitInterceptor — HTTP boundary (#467)', () => {
  it('limits an authenticated route per principal: 429 + Retry-After once the limit is exceeded', async () => {
    const app = await boot({ storage: countingStorage() });
    try {
      const u = { 'x-user-id': 'user-A' };
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      const blocked = await post(app, '/probe/authed', u);
      expect(blocked.statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(blocked.headers['x-ratelimit-limit']).toBe('2');
    } finally {
      await app.close();
    }
  });

  it('uses ONE bucket per principal across endpoints (not per-handler — cross-endpoint scraping is caught)', async () => {
    const storage = countingStorage();
    const app = await boot({ storage });
    try {
      const u = { 'x-user-id': 'user-B' };
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      // A DIFFERENT endpoint, same user: still the same bucket, so this is the 2nd hit...
      expect((await post(app, '/probe/authed2', u)).statusCode).toBe(HttpStatus.CREATED);
      // ...and a third across either endpoint is blocked.
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      // Every increment keyed on the principal alone — never the class/handler.
      expect(storage.keys.every((k) => k === 'principal:user-B')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('keeps distinct buckets per principal (one user exhausting does not block another)', async () => {
    const app = await boot({ storage: countingStorage() });
    try {
      const a = { 'x-user-id': 'user-C' };
      expect((await post(app, '/probe/authed', a)).statusCode).toBe(HttpStatus.CREATED);
      expect((await post(app, '/probe/authed', a)).statusCode).toBe(HttpStatus.CREATED);
      expect((await post(app, '/probe/authed', a)).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((await post(app, '/probe/authed', { 'x-user-id': 'user-D' })).statusCode).toBe(HttpStatus.CREATED);
    } finally {
      await app.close();
    }
  });

  it('never throttles a @Public route or a no-principal (east-west) request', async () => {
    const app = await boot({ storage: countingStorage() });
    try {
      for (let i = 0; i < 5; i++) expect((await post(app, '/probe/open')).statusCode).toBe(HttpStatus.CREATED);
      // authenticated route but NO x-user-id header ⇒ no principal ⇒ exempt (service/collab east-west shape)
      for (let i = 0; i < 5; i++) expect((await post(app, '/probe/authed')).statusCode).toBe(HttpStatus.CREATED);
    } finally {
      await app.close();
    }
  });

  it('never throttles a @Public route even when a principal is attached (storage never touched)', async () => {
    const storage = countingStorage();
    const app = await boot({ storage });
    try {
      const u = { 'x-user-id': 'user-P' };
      for (let i = 0; i < 5; i++) {
        expect((await post(app, '/probe/open-authed', u)).statusCode).toBe(HttpStatus.CREATED);
      }
      expect(storage.keys).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('fails OPEN (admits, not 500) when the throttle storage REJECTS, and warns', async () => {
    const app = await boot({
      storage: {
        increment: async () => {
          throw new Error('redis down');
        },
      },
    });
    const warn = spyWarn();
    try {
      expect((await post(app, '/probe/authed', { 'x-user-id': 'user-E' })).statusCode).toBe(HttpStatus.CREATED);
      expect(warn.lines()).toEqual([expect.stringMatching(/failing OPEN .*redis down/)]);
    } finally {
      warn.restore();
      await app.close();
    }
  });

  it('fails OPEN when the throttle storage HANGS (fast-fail via the 1s storage timeout), and warns', async () => {
    let called!: () => void;
    const incremented = new Promise<void>((resolve) => (called = resolve));
    const app = await boot({
      storage: {
        increment: () => {
          called();
          return new Promise(() => undefined) as never;
        },
      },
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = spyWarn();
    try {
      let status: number | undefined;
      const done = post(app, '/probe/authed', { 'x-user-id': 'user-F' }).then((r) => (status = r.statusCode));
      await incremented; // the request is waiting on storage, and the timeout timer is armed right after this call
      await jest.advanceTimersByTimeAsync(999);
      expect(status).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      await done;
      expect(status).toBe(HttpStatus.CREATED);
      expect(warn.lines()).toEqual([expect.stringMatching(/failing OPEN .*throttle storage timeout/)]);
    } finally {
      jest.useRealTimers();
      warn.restore();
      await app.close();
    }
  });

  it('logs one line per fail-open episode and one on recovery, never one per request (wiki-v2 #1285)', async () => {
    let down = true;
    const app = await boot({
      storage: {
        increment: async () => {
          if (down) throw new Error('redis down');
          return { totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 };
        },
      },
    });
    // Only the clock and timers are faked: Fastify's inject runs on setImmediate / nextTick.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0]));
    try {
      const u = { 'x-user-id': 'user-L' };
      for (let i = 0; i < 20; i++) expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      expect(lines(warn)).toEqual([
        'PRINCIPAL_RATE_LIMIT_FAIL_OPEN Per-principal rate limiter failing OPEN (throttle storage unavailable): Error: redis down',
      ]);
      down = false;
      jest.advanceTimersByTime(10_000);
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      expect(lines(log)).toEqual(['Per-principal rate limiter recovered (20 request(s) admitted unthrottled over 10s)']);
      expect(lines(warn)).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      warn.mockRestore();
      log.mockRestore();
      await app.close();
    }
  });

  it('count mode: over-limit is ADMITTED (never 429) and logs PRINCIPAL_RATE_LIMIT_WOULD_BLOCK', async () => {
    const app = await boot({ storage: countingStorage(), env: { PRINCIPAL_RATE_LIMIT_MODE: 'count' } });
    const warn = spyWarn();
    try {
      const u = { 'x-user-id': 'user-G' };
      for (let i = 0; i < 5; i++) expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      // limit 2: hits 3, 4 and 5 would have been blocked
      expect(warn.lines()).toEqual(
        [3, 4, 5].map((n) =>
          expect.stringContaining(`PRINCIPAL_RATE_LIMIT_WOULD_BLOCK principal=user-G hits=${n} limit=2`),
        ),
      );
    } finally {
      warn.restore();
      await app.close();
    }
  });

  it('self-heals: with the real in-memory storage, a blocked principal is admitted again after the block window', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    let app: NestFastifyApplication | undefined;
    try {
      app = await boot({
        env: {
          PRINCIPAL_RATE_LIMIT_MAX: '1',
          PRINCIPAL_RATE_LIMIT_TTL_MS: '60000',
          PRINCIPAL_RATE_LIMIT_BLOCK_MS: '5000',
        },
      });
      const u = { 'x-user-id': 'user-S' };
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      jest.advanceTimersByTime(3000); // still inside the 5s block (and the 60s window)
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      jest.advanceTimersByTime(2001); // past the block, still inside the 60s window: the block alone expires
      expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
    } finally {
      await app?.close();
      jest.useRealTimers();
    }
  });

  it('off mode: the interceptor is inert', async () => {
    const app = await boot({ storage: countingStorage(), env: { PRINCIPAL_RATE_LIMIT_MODE: 'off' } });
    try {
      const u = { 'x-user-id': 'user-H' };
      for (let i = 0; i < 5; i++) expect((await post(app, '/probe/authed', u)).statusCode).toBe(HttpStatus.CREATED);
    } finally {
      await app.close();
    }
  });
});
