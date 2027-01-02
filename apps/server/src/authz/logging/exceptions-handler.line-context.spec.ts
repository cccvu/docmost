import { Controller, Post } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { LoggerModule, Logger as PinoLogger } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import type { Options } from 'pino-http';
import { Public } from '../../common/decorators/public.decorator';
import { createPinoConfig } from '../../common/logger/pino.config';
import { OutOfRequestLogModule } from './out-of-request-log.module';

/**
 * CCC integration test: Nest's ExceptionsHandler line for an error a caller can provoke, in a real Nest + Fastify
 * pipeline logging through the engine's own pino config, carries none of that caller's request fields.
 */
const PATH_CANARY = 'pathcanary7a2b';
const UA_CANARY = 'uacanary-3d8c';

@Controller('probe')
class ProbeController {
  @Public()
  @Post('throw/:slug')
  throwPlain(): never {
    throw new Error('probe handler failed');
  }

  @Public()
  @Post('echo/:slug')
  echo() {
    return { ok: true };
  }
}

type Event = { msg?: string; context?: string; req?: { url?: string; userAgent?: string; ip?: string } };

describe('ExceptionsHandler line context', () => {
  const lines: string[] = [];
  const stream: DestinationStream = { write: (s: string) => void lines.push(s) };
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, LOG_HTTP: process.env.LOG_HTTP };
  const statics = BaseExceptionFilter as unknown as Record<string, unknown>;
  const nestDefault = statics.logger;
  let rebound: unknown;
  let app: NestFastifyApplication;

  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.LOG_HTTP;
    const config = createPinoConfig();
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerModule.forRoot({ ...config, pinoHttp: [config.pinoHttp as Options, stream] }), OutOfRequestLogModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { bufferLogs: false });
    app.useLogger(app.get(PinoLogger));
    // A body parser that fails with a plain Error: Fastify hands it to its error handler, which Nest routes to
    // ExceptionsHandler (the path a malformed `application/scim+json` body takes).
    app
      .getHttpAdapter()
      .getInstance()
      .addContentTypeParser('application/x-probe', { parseAs: 'string' }, (_req, _body, done) =>
        done(new Error('probe body parse failed'), undefined),
      );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    rebound = statics.logger;
  });

  afterAll(async () => {
    await app?.close();
    statics.logger = nestDefault;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  beforeEach(() => {
    lines.length = 0;
    statics.logger = rebound;
  });

  const throwingRequest = async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/probe/throw/${PATH_CANARY}`,
      headers: { 'user-agent': UA_CANARY },
      payload: {},
    });
    expect(res.statusCode).toBe(500);
  };

  const handlerEvents = () =>
    lines.filter((l) => (JSON.parse(l) as Event).context === 'ExceptionsHandler');

  it('the module moved the handler log off Nest default', () => {
    expect(rebound).not.toBe(nestDefault);
  });

  it('an unknown error from a @Public handler is logged with no request fields and neither canary', async () => {
    await throwingRequest();
    const matched = handlerEvents();
    expect(matched).toHaveLength(1);
    const event = JSON.parse(matched[0]) as Event;
    expect(event.msg).toContain('probe handler failed');
    expect(matched[0]).toContain('ProbeController.throwPlain');
    expect(event).not.toHaveProperty('req');
    expect(matched[0]).not.toContain(PATH_CANARY);
    expect(matched[0]).not.toContain(UA_CANARY);
  });

  it("control: through Nest's default logger the same line carries the request", async () => {
    statics.logger = nestDefault;
    await throwingRequest();
    const matched = handlerEvents();
    expect(matched).toHaveLength(1);
    const event = JSON.parse(matched[0]) as Event;
    expect(event.req?.url).toContain(PATH_CANARY);
    expect(event.req?.userAgent).toBe(UA_CANARY);
  });

  const parserFailure = async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/probe/echo/${PATH_CANARY}`,
      headers: { 'content-type': 'application/x-probe', 'user-agent': UA_CANARY },
      payload: 'x',
    });
    expect(res.statusCode).toBe(500);
  };

  it('a body parser failure reaches ExceptionsHandler through Fastify, also with no request fields', async () => {
    await parserFailure();
    const matched = handlerEvents();
    expect(matched).toHaveLength(1);
    expect((JSON.parse(matched[0]) as Event).msg).toContain('probe body parse failed');
    expect(JSON.parse(matched[0])).not.toHaveProperty('req');
    expect(matched[0]).not.toContain(PATH_CANARY);
    expect(matched[0]).not.toContain(UA_CANARY);
  });

  it("control: through Nest's default logger the body parser failure line carries the request", async () => {
    statics.logger = nestDefault;
    await parserFailure();
    const matched = handlerEvents();
    expect(matched).toHaveLength(1);
    expect((JSON.parse(matched[0]) as Event).req?.url).toContain(PATH_CANARY);
  });

  it('a malformed JSON body is answered 400 by Fastify before Nest, so it writes no ExceptionsHandler line', async () => {
    statics.logger = nestDefault;
    const res = await app.inject({
      method: 'POST',
      url: `/probe/echo/${PATH_CANARY}`,
      headers: { 'content-type': 'application/json', 'user-agent': UA_CANARY },
      payload: '{bad',
    });
    expect(res.statusCode).toBe(400);
    expect(handlerEvents()).toEqual([]);
  });
});
