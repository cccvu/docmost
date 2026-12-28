import { Controller, HttpStatus, Logger, Post } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { SocketLimitLog } from '../collab-ingress/socket-limit-log';
import { PublicSurfaceThrottlerGuard } from './public-surface-throttler.guard';

/**
 * CCC authorization integration test: the @Public throttler's log lines carry stable tokens that log-based alerting
 * matches on, and never a client address.
 */
@Controller('probe')
class ProbeController {
  @Public()
  @Post('open')
  open() {
    return { ok: true };
  }
}

const PROXY = '107.22.62.237';
const ALB = '172.31.20.10';
const CLIENT = '203.0.113.7';

describe('PublicSurfaceThrottlerGuard log tokens', () => {
  type Answer = 'down' | 'ok' | 'blocked';
  let answer: Answer;
  let now: number;
  let app: NestFastifyApplication;
  let spies: jest.SpyInstance[];
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0]));
  const refusalLines = () => lines(warn).filter((l) => l.startsWith('PUBLIC_RATE_LIMITED '));

  /** A request as the ALB delivers it; `client` = null sends a hop the trusted-proxy walk cannot key. */
  const open = async (client: string | null = CLIENT) =>
    (
      await app.inject({
        method: 'POST',
        url: '/probe/open',
        payload: {},
        remoteAddress: ALB,
        headers: { 'x-forwarded-for': `${client ?? 'not-an-ip'}, ${PROXY}` },
      })
    ).statusCode;
  const refused = async (client: string | null = CLIENT) =>
    expect(await open(client)).toBe(HttpStatus.TOO_MANY_REQUESTS);

  beforeEach(async () => {
    answer = 'blocked';
    now = 1_000;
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
    spies = (['warn', 'log', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
    [warn, log] = spies;
    spies.push(jest.spyOn(performance, 'now').mockImplementation(() => now));
  });
  afterEach(async () => {
    spies.forEach((s) => s.mockRestore());
    await app.close();
  });

  it('the fail-open line starts with its token; the recovery line carries none', async () => {
    answer = 'down';
    for (let i = 0; i < 5; i++) expect(await open()).toBe(HttpStatus.CREATED);
    expect(lines(warn)).toHaveLength(1);
    expect(lines(warn)[0].startsWith('PUBLIC_RATE_LIMIT_FAIL_OPEN ')).toBe(true);

    answer = 'ok';
    now += 60_000;
    expect(await open()).toBe(HttpStatus.CREATED);
    expect(lines(log)).toHaveLength(1);
    expect(lines(log)[0]).toContain('recovered');
    expect(lines(log)[0]).not.toContain('FAIL_OPEN');
  });

  it('the first 429 is reported at once; later ones are counted and reported after the window', async () => {
    await refused();
    expect(refusalLines()).toEqual(['PUBLIC_RATE_LIMITED refused=1 unkeyable=0 span_s=0']);

    await refused();
    await refused(null);
    now += 59_999;
    await refused(null);
    expect(refusalLines()).toHaveLength(1);

    now += 1;
    await refused();
    expect(refusalLines()).toEqual([
      'PUBLIC_RATE_LIMITED refused=1 unkeyable=0 span_s=0',
      'PUBLIC_RATE_LIMITED refused=4 unkeyable=2 span_s=60',
    ]);

    // the counters restart after each line
    now += 60_000;
    await refused(null);
    expect(refusalLines()[2]).toBe('PUBLIC_RATE_LIMITED refused=1 unkeyable=1 span_s=0');
  });

  it('never logs the client address, in any line', async () => {
    for (let i = 0; i < 3; i++) await refused();
    now += 60_000;
    await refused();
    answer = 'down';
    expect(await open()).toBe(HttpStatus.CREATED);
    const all = spies.slice(0, 5).flatMap(lines).join('\n');
    expect(all).toContain('PUBLIC_RATE_LIMITED');
    expect(all).not.toContain(CLIENT);
  });

  it('100 refusals in one window write one line, not one per request', async () => {
    for (let i = 0; i < 100; i++) await refused();
    expect(refusalLines()).toHaveLength(1);
    now += 60_000;
    await refused();
    expect(refusalLines()[1]).toBe('PUBLIC_RATE_LIMITED refused=100 unkeyable=0 span_s=60');
  });

  it('a tracker lookup that throws on the refusal path leaves the 429 unchanged and counts as keyed', async () => {
    // The base guard holds the getTracker it bound at init; only the refusal path looks it up again.
    spies.push(
      jest
        .spyOn(PublicSurfaceThrottlerGuard.prototype as unknown as { getTracker(): Promise<string> }, 'getTracker')
        .mockRejectedValue(new Error('boom')),
    );
    await refused(null);
    expect(refusalLines()).toEqual(['PUBLIC_RATE_LIMITED refused=1 unkeyable=0 span_s=0']);
  });
});
