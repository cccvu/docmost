import { Controller, HttpStatus, Logger, Post } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { storage, Store } from 'nestjs-pino/storage';
import { Public } from '../../common/decorators/public.decorator';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { SocketLimitLog } from '../collab-ingress/socket-limit-log';
import { PublicSurfaceThrottlerGuard } from './public-surface-throttler.guard';

/**
 * CCC authorization integration test: the @Public throttler writes its lines outside the request's logging context,
 * so the per-request logger (which serializes the client's own headers) never carries them; and a refusal line says
 * how long a span its counts cover.
 */
const handlerStores: unknown[] = [];

@Controller('probe')
class ProbeController {
  @Public()
  @Post('open')
  open() {
    handlerStores.push(storage.getStore());
    return { ok: true };
  }
}

const PROXY = '107.22.62.237';
const ALB = '172.31.20.10';
const CLIENT = '203.0.113.7';

describe('PublicSurfaceThrottlerGuard line context', () => {
  let answer: 'down' | 'ok' | 'blocked';
  let now: number;
  let app: NestFastifyApplication;
  let spies: jest.SpyInstance[];
  /** Each line the guard wrote, with the request logging store active when it was written. */
  let written: { line: string; store: unknown }[];
  const requestStore = new Store({ request: true } as never);

  /** A request as the ALB delivers it, inside a request logging context as the logger middleware sets one. */
  const open = () =>
    storage.run(requestStore, async () =>
      (
        await app.inject({
          method: 'POST',
          url: '/probe/open',
          payload: {},
          remoteAddress: ALB,
          headers: { 'x-forwarded-for': `${CLIENT}, ${PROXY}` },
        })
      ).statusCode,
    );

  beforeEach(async () => {
    answer = 'blocked';
    now = 1_000;
    written = [];
    handlerStores.length = 0;
    const trust = new CollabClientTrust({
      fetchTrust: async () => ({ body: { trustedProxies: [PROXY], xffTrusted: true } }),
      limitLog: new SocketLimitLog({ warn: () => undefined }),
    });
    await trust.attempt();
    trust.stop();
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: [{ name: 'ignored', ttl: 60_000, limit: 1000 }] })],
      controllers: [ProbeController],
      providers: [
        Reflector,
        { provide: APP_GUARD, useClass: PublicSurfaceThrottlerGuard },
        { provide: CollabClientTrust, useValue: trust },
      ],
    })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: async () => {
          if (answer === 'down') throw new Error('redis down');
          const isBlocked = answer === 'blocked';
          return { totalHits: isBlocked ? 61 : 1, timeToExpire: 60, isBlocked, timeToBlockExpire: isBlocked ? 60 : 0 };
        },
      })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const record = (message: unknown) => {
      written.push({ line: String(message), store: storage.getStore() });
    };
    spies = [
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(record),
      jest.spyOn(Logger.prototype, 'log').mockImplementation(record),
      jest.spyOn(performance, 'now').mockImplementation(() => now),
    ];
  });
  afterEach(async () => {
    spies.forEach((s) => s.mockRestore());
    await app.close();
  });

  it('the request context reaches the request pipeline (so the checks below can see a leak)', async () => {
    answer = 'ok';
    expect(await open()).toBe(HttpStatus.CREATED);
    expect(handlerStores).toEqual([requestStore]);
  });

  it('the refusal, fail-open and recovery lines are written outside the request context', async () => {
    expect(await open()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    answer = 'down';
    expect(await open()).toBe(HttpStatus.CREATED);
    answer = 'ok';
    now += 60_000;
    expect(await open()).toBe(HttpStatus.CREATED);

    const lines = written.map((w) => w.line);
    expect(lines.some((l) => l.startsWith('PUBLIC_RATE_LIMITED '))).toBe(true);
    expect(lines.some((l) => l.startsWith('PUBLIC_RATE_LIMIT_FAIL_OPEN '))).toBe(true);
    expect(lines.some((l) => l.includes('recovered'))).toBe(true);
    expect(written.filter((w) => w.store !== undefined)).toEqual([]);
  });

  it('a refusal held past a quiet spell is reported with the span its counts cover', async () => {
    expect(await open()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    now += 1_000;
    expect(await open()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    now += 7 * 3600_000;
    expect(await open()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(written.map((w) => w.line).filter((l) => l.startsWith('PUBLIC_RATE_LIMITED '))).toEqual([
      'PUBLIC_RATE_LIMITED refused=1 unkeyable=0 span_s=0',
      'PUBLIC_RATE_LIMITED refused=2 unkeyable=0 span_s=25200',
    ]);
  });
});
