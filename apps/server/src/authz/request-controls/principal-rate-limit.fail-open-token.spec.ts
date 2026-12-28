import { CanActivate, Controller, ExecutionContext, HttpStatus, Injectable, Logger, Post, UseGuards } from '@nestjs/common';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { PrincipalRateLimitInterceptor } from './principal-rate-limit.interceptor';

/**
 * CCC authorization integration test: the fail-open line of the per-principal rate limit starts with a stable token
 * that log-based alerting matches on, and the recovery line does not carry it.
 */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    ctx.switchToHttp().getRequest().user = { user: { id: 'user-T' }, workspace: { id: 'ws1' } };
    return true;
  }
}

@Controller('probe')
class ProbeController {
  @UseGuards(FakeAuthGuard)
  @Post('authed')
  authed() {
    return { ok: true };
  }
}

describe('PrincipalRateLimitInterceptor fail-open log token', () => {
  const TOKEN = 'PRINCIPAL_RATE_LIMIT_FAIL_OPEN ';
  let app: NestFastifyApplication;
  let down = true;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0]));
  const hit = async () =>
    expect((await app.inject({ method: 'POST', url: '/probe/authed', payload: {} })).statusCode).toBe(HttpStatus.CREATED);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: [{ name: 'ignored', ttl: 60_000, limit: 1000 }] })],
      controllers: [ProbeController],
      providers: [Reflector, FakeAuthGuard, { provide: APP_INTERCEPTOR, useClass: PrincipalRateLimitInterceptor }],
    })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: async () => {
          if (down) throw new Error('redis down');
          return { totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 };
        },
      })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    // Only the clock and timers are faked: Fastify's inject runs on setImmediate / nextTick.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterAll(async () => {
    jest.useRealTimers();
    warn?.mockRestore();
    log?.mockRestore();
    await app?.close();
  });

  it('one token line per episode; the recovery line carries no token', async () => {
    for (let i = 0; i < 5; i++) await hit();
    expect(lines(warn)).toHaveLength(1);
    expect(lines(warn)[0].startsWith(TOKEN)).toBe(true);

    down = false;
    jest.advanceTimersByTime(10_000);
    await hit();
    const recovered = lines(log).filter((l) => l.includes('recovered'));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).not.toContain('FAIL_OPEN');

    down = true;
    jest.advanceTimersByTime(10_000);
    for (let i = 0; i < 5; i++) await hit();
    expect(lines(warn).filter((l) => l.startsWith(TOKEN))).toHaveLength(2);
    expect(lines(log).join('\n')).not.toContain('FAIL_OPEN');
  });
});
