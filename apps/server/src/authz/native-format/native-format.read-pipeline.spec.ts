import {
  Body,
  Controller,
  ForbiddenException,
  Global,
  HttpCode,
  HttpStatus,
  Logger,
  Module,
  NotFoundException,
  Post,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { PageInfoDto } from '../../core/page/dto/page.dto';
import {
  ContentParseBusyException,
  ContentTooComplexException,
  ConversionBudgetExhaustedException,
} from '../../editor-compat/content-parse/content-parse.service';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { RetryAfterModule } from '../request-controls/retry-after.module';
import { NativeFormatModule } from './native-format.module';

/**
 * Nest-pipeline proof for #1625 — NOT upstream Docmost code.
 *
 * Boots Fastify the way main.ts does: the REAL NativeFormatModule (an APP_INTERCEPTOR from an imported module) and
 * RetryAfterModule, the REAL `ValidationPipe` and `TransformHttpResponseInterceptor` added afterwards, and the real
 * `PageInfoDto`. Proves: the `format` swap happens before the pipe (the DTO validates and the handler sees `json`),
 * the body this interceptor maps is the wrapped one, the handler's own refusal (its view check) and worker refusals
 * reach the wire with their status and without the page, and (anti-vacuity) without the wrapper the read fails closed.
 *
 * The controller is a stand-in with the upstream class and handler names and upstream's echo branch, so the real
 * controller's import graph stays out of jest (`native-format.read.spec.ts` pins the real handler's shape).
 */
const mockSerialize = jest.fn();
jest.mock('../../editor-compat/content-parse/content-parse.service', () => ({
  ...jest.requireActual('../../editor-compat/content-parse/content-parse.service'),
  serializePageContent: (...args: unknown[]) => mockSerialize(...args),
}));

const USER = { id: '0198c2a1-0000-7000-8000-000000000001' };
const DOC = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'SECRET-JSON' }] }] };
const seen: unknown[] = [];

@Controller('pages')
class PageController {
  @HttpCode(HttpStatus.OK)
  @Post('/info')
  async getPage(@Body() dto: PageInfoDto) {
    seen.push(dto.format);
    // upstream's view check refuses before any content is read
    if (dto.pageId === 'forbidden') throw new ForbiddenException();
    if (dto.pageId === 'missing') throw new NotFoundException('Page not found');
    const page = { id: 'p1', title: 'Page Title', content: DOC };
    // upstream's echo, on the event loop
    if (dto.format && dto.format !== 'json') return { ...page, content: `UNBOUNDED-${dto.format}`, permissions: {} };
    return { ...page, permissions: {} };
  }
}

async function boot(mode: AuthzMode, opts: { wrap?: boolean } = {}) {
  @Global()
  @Module({ providers: [{ provide: AUTHZ_MODE, useValue: mode }], exports: [AUTHZ_MODE] })
  class AppGlobals {}

  const moduleRef = await Test.createTestingModule({
    imports: [AppGlobals, NativeFormatModule, RetryAfterModule],
    controllers: [PageController],
    providers: [
      {
        provide: APP_GUARD,
        useValue: {
          canActivate: (ctx: any) => {
            ctx.switchToHttp().getRequest().user = { user: USER };
            return true;
          },
        },
      },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true }));
  if (opts.wrap !== false) app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector)));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

const info = (app: NestFastifyApplication, body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/pages/info', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });

describe('native Markdown read in the Nest pipeline (#1625)', () => {
  let app: NestFastifyApplication | undefined;
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());
  beforeEach(() => {
    seen.length = 0;
    mockSerialize.mockReset();
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('format=markdown (any case): the DTO validates the swapped json, the handler never echoes, the wire has the worker’s Markdown', async () => {
    app = await boot('native');
    mockSerialize.mockResolvedValue('the markdown');
    for (const format of ['markdown', 'MarkDown']) {
      const res = await info(app, { pageId: 'p1', format });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        data: { id: 'p1', title: 'Page Title', content: 'the markdown', permissions: {} },
        success: true,
        status: 200,
      });
    }
    expect(seen).toEqual(['json', 'json']);
    expect(mockSerialize).toHaveBeenCalledWith(DOC, 'markdown', expect.objectContaining({ principal: `user:${USER.id}` }));
  });

  it('format=html keeps upstream’s echo; an invalid format is still the DTO’s 400', async () => {
    app = await boot('native');
    expect((await info(app, { pageId: 'p1', format: 'html' })).json().data.content).toBe('UNBOUNDED-html');
    expect((await info(app, { pageId: 'p1', format: 'pdf' })).statusCode).toBe(400);
    expect(seen).toEqual(['html']);
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it.each([
    ['too complex (past the deadline)', new ContentTooComplexException(), 422, false],
    ['busy (no turn in time)', new ContentParseBusyException(), 503, true],
    ['budget spent', new ConversionBudgetExhaustedException(9), 429, true],
  ])('worker %s: %s on the wire, no page in the body', async (_name, err, status, retryAfter) => {
    app = await boot('native');
    mockSerialize.mockRejectedValue(err);
    const res = await info(app, { pageId: 'p1', format: 'markdown' });
    expect(res.statusCode).toBe(status);
    expect(res.headers['retry-after'] !== undefined).toBe(retryAfter);
    expect(res.payload).not.toMatch(/SECRET-JSON|Page Title|UNBOUNDED/);
  });

  it.each([
    ['forbidden', 403],
    ['missing', 404],
  ])('the handler refuses (%s): its %s reaches the wire unchanged, nothing converted, no page in the body', async (pageId, status) => {
    app = await boot('native');
    mockSerialize.mockResolvedValue('the markdown');
    const res = await info(app, { pageId, format: 'markdown' });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ statusCode: status });
    expect(res.payload).not.toMatch(/SECRET-JSON|Page Title|UNBOUNDED|the markdown/);
    expect(seen).toEqual(['json']);
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it('remote mode is unchanged: 400 use_v1 before the handler', async () => {
    app = await boot('remote');
    const res = await info(app, { pageId: 'p1', format: 'markdown' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'use_v1' });
    expect(seen).toEqual([]);
  });

  it('anti-vacuity: without the response wrapper the body is not the one it expects, and the read fails closed (500)', async () => {
    app = await boot('native', { wrap: false });
    mockSerialize.mockResolvedValue('the markdown');
    const res = await info(app, { pageId: 'p1', format: 'markdown' });
    expect(res.statusCode).toBe(500);
    expect(res.payload).not.toMatch(/SECRET-JSON|Page Title|UNBOUNDED/);
    expect(mockSerialize).not.toHaveBeenCalled();
  });
});
