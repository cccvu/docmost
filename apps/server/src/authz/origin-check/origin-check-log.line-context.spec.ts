import { Controller, Global, Logger, Module, Post } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { LoggerModule, Logger as PinoLogger } from 'nestjs-pino';
import { storage, Store } from 'nestjs-pino/storage';
import type { DestinationStream } from 'pino';
import type { Options } from 'pino-http';
import { Public } from '../../common/decorators/public.decorator';
import { createPinoConfig } from '../../common/logger/pino.config';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import {
  FORK_ORIGIN_CHECK_REFUSED_TOKEN,
  logOriginCheckRefused,
  originCheckLogSink,
  resetOriginCheckLogForTests,
} from './origin-check-log';
import { OriginCheckModule } from './origin-check.module';

/**
 * CCC authorization integration test: the origin-check refusal line, in a real Nest + Fastify pipeline logging through
 * the engine's own pino config, carries none of the refused request's fields (its path and user agent are the
 * caller's choice); and its `log_suppressed` summary, written by a timer started inside a request, carries none either.
 */
const APP_URL = 'https://wiki.example.com';
const HOST = 'wiki.example.com';
const PATH_CANARY = 'pathcanary4c1d';
const UA_CANARY = 'uacanary-9f3e';
const XFF_CANARY = '203.0.113.77';

@Controller('probe')
class ProbeController {
  @Public()
  @Post('open/:slug')
  open() {
    return { ok: true };
  }
}

@Global()
@Module({
  providers: [{ provide: EnvironmentService, useValue: { getAppUrl: () => APP_URL } }],
  exports: [EnvironmentService],
})
class EnvStubModule {}

type Event = { msg?: string; req?: { url?: string; userAgent?: string; ip?: string }; [k: string]: unknown };

describe('FORK_ORIGIN_CHECK_REFUSED line context', () => {
  const lines: string[] = [];
  const stream: DestinationStream = { write: (s: string) => void lines.push(s) };
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, LOG_HTTP: process.env.LOG_HTTP };
  const sinkWarn = originCheckLogSink.warn;
  let app: NestFastifyApplication;

  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.LOG_HTTP;
    const config = createPinoConfig();
    const moduleRef = await Test.createTestingModule({
      imports: [
        LoggerModule.forRoot({ ...config, pinoHttp: [config.pinoHttp as Options, stream] }),
        EnvStubModule,
        OriginCheckModule,
      ],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ trustProxy: true }), {
      bufferLogs: false,
    });
    app.useLogger(app.get(PinoLogger));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  beforeEach(() => {
    lines.length = 0;
    resetOriginCheckLogForTests();
  });
  afterEach(() => {
    originCheckLogSink.warn = sinkWarn;
    jest.restoreAllMocks();
  });

  /** A cross-site write with no Origin: the origin check refuses it. */
  const refusedWrite = async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/probe/open/${PATH_CANARY}`,
      headers: { host: HOST, 'sec-fetch-site': 'cross-site', 'user-agent': UA_CANARY, 'x-forwarded-for': XFF_CANARY },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  };

  /** The one refusal event written, and its raw line. */
  const refusalEvent = (): { raw: string; event: Event } => {
    const matched = lines.filter((l) => (JSON.parse(l) as Event).msg?.includes(FORK_ORIGIN_CHECK_REFUSED_TOKEN));
    expect(matched).toHaveLength(1);
    return { raw: matched[0], event: JSON.parse(matched[0]) as Event };
  };

  it('the refusal line carries no request fields and neither canary', async () => {
    await refusedWrite();
    const { raw, event } = refusalEvent();
    expect(event.context).toBe('ForkOriginCheck');
    expect(event).not.toHaveProperty('req');
    expect(raw).not.toContain(PATH_CANARY);
    expect(raw).not.toContain(UA_CANARY);
    expect(raw).not.toContain(XFF_CANARY);
  });

  it('control: the same line through a plain Logger carries the request (so the check above can see a leak)', async () => {
    const plain = new Logger('ForkOriginCheck');
    originCheckLogSink.warn = (line) => plain.warn(line);
    await refusedWrite();
    const { raw, event } = refusalEvent();
    expect(event.req?.url).toContain(PATH_CANARY);
    expect(event.req?.userAgent).toBe(UA_CANARY);
    // The logged ip is the socket peer, never the caller's X-Forwarded-For (the Fastify app trusts the proxy header).
    expect(event.req?.ip).toBe('127.0.0.1');
    expect(raw).not.toContain(XFF_CANARY);
  });

  describe('the log_suppressed summary', () => {
    const requestStore = new Store({ request: true } as never);
    /** Each Logger.warn call, with the logging store active when it was made. */
    let written: { line: string; store: unknown }[];

    /** 31 refusals in one request (one past the per-minute cap), then the summary timer fires (real timers). */
    const overflowThenFlush = async () => {
      const t0 = Date.now();
      let now = t0;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      resetOriginCheckLogForTests();
      storage.run(requestStore, () => {
        for (let i = 0; i < 30; i++) logOriginCheckRefused('http', { 'sec-fetch-site': 'cross-site' }, 'POST');
        // The 31st arrives at the window's last millisecond, so its summary timer fires 1 ms later.
        now = t0 + 59_999;
        logOriginCheckRefused('http', { 'sec-fetch-site': 'cross-site' }, 'POST');
      });
      now = t0 + 60_000;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const summaries = written.filter((w) => w.line.includes('"reason":"log_suppressed"'));
      expect(summaries.map((w) => w.line)).toEqual([
        `${FORK_ORIGIN_CHECK_REFUSED_TOKEN} {"surface":"http","reason":"log_suppressed","count":1}`,
      ]);
      expect(written).toHaveLength(31);
      return summaries[0];
    };

    beforeEach(() => {
      written = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((line: unknown) => {
        written.push({ line: String(line), store: storage.getStore() });
      });
    });

    it('is written outside the request, as is every refusal line', async () => {
      await overflowThenFlush();
      expect(written.filter((w) => w.store !== undefined)).toEqual([]);
    });

    it('control: through a plain Logger the timer writes it inside the request it started in', async () => {
      const plain = new Logger('ForkOriginCheck');
      originCheckLogSink.warn = (line) => plain.warn(line);
      expect((await overflowThenFlush()).store).toBe(requestStore);
    });
  });
});
