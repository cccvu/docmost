import { Controller, Global, HttpCode, HttpStatus, Module, Post, Res } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import Fastify from 'fastify';
import type { FastifyReply } from 'fastify';
import { CamelCasePlugin, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { KYSELY_MODULE_CONNECTION_TOKEN } from 'nestjs-kysely';
import { ClsModule } from 'nestjs-cls';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { AuthzModule } from '../authz.module';
import { HttpAuthzClient, SETTLE_MARGIN_MS } from '../http-authz.client';
import { RELAY_BUDGET_HEADER } from '../live-access/relay-budget';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { InflightRequestsModule } from '../request-controls/inflight-requests.module';
import { bindRestrictedCreatePort } from './create-under-parent';
import { RESTRICTED_CREATE_ROUTE } from './restricted-create.interceptor';
import { RestrictedCreateModule } from './restricted-create.module';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The open create's settle honours the caller's response budget over a real socket: the REAL `RestrictedCreateModule`
 * (its interceptor as an APP_INTERCEPTOR, its `RestrictedCreateEffects` bound at init as the create port) in front of
 * a stand-in `PageController.create` that takes 1 s, with an outbox read and a platform that can hang. The budget is
 * measured from Fastify's `reply.elapsedTime`, which is live only while a logger or an `onResponse` hook is installed:
 * the engine has no Fastify logger (main.ts gives its logger to Nest, not to the adapter), and its `onResponse` hook is
 * the in-flight tracking AuthzModule mounts in both modes, so that module is mounted here too.
 */
const SRC = join(__dirname, '..', '..');
const HANDLER_MS = 1000;

const state = {
  dbHangs: false,
  reads: 0,
  settleProjection: jest.fn((..._a: unknown[]): Promise<unknown> => new Promise(() => undefined)),
  elapsedInHandler: -1,
};

/** A Kysely whose outbox read answers an empty outbox, or never (`state.dbHangs`). */
function fakeDb(): Kysely<any> {
  const connection = {
    async executeQuery() {
      state.reads += 1;
      if (state.dbHangs) await new Promise(() => undefined);
      return { rows: [] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not supported');
    },
  };
  const driver = {
    async init() {},
    async acquireConnection() {
      return connection;
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  };
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver as any,
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (d: Kysely<any>) => new PostgresIntrospector(d),
    },
    plugins: [new CamelCasePlugin()],
  });
}

/** The upstream class and handler names the interceptor keys on; an open create that takes {@link HANDLER_MS}. */
@Controller('pages')
class PageController {
  @HttpCode(HttpStatus.OK)
  @Post('create')
  async create(@Res({ passthrough: true }) reply: FastifyReply) {
    await new Promise((r) => setTimeout(r, HANDLER_MS));
    state.elapsedInHandler = reply.elapsedTime;
    return { id: 'open-page' };
  }
}

@Global()
@Module({
  providers: [
    { provide: AUTHZ_MODE, useValue: 'remote' },
    { provide: KYSELY_MODULE_CONNECTION_TOKEN(), useFactory: fakeDb },
  ],
  exports: [AUTHZ_MODE, KYSELY_MODULE_CONNECTION_TOKEN()],
})
class Globals {}

let app: NestFastifyApplication;
let port: number;
const ENV = process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;

beforeAll(async () => {
  process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
  const moduleRef = await Test.createTestingModule({
    imports: [
      ClsModule.forRoot({ global: true, middleware: { mount: true } }),
      Globals,
      InflightRequestsModule,
      RestrictedCreateModule,
    ],
    controllers: [PageController],
  })
    .overrideProvider(HttpAuthzClient)
    .useValue({ settleProjection: (...a: unknown[]) => state.settleProjection(...a) })
    .compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector)));
  await app.init();
  await app.getHttpAdapter().getInstance().listen({ port: 0, host: '127.0.0.1' });
  port = (app.getHttpServer().address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
  bindRestrictedCreatePort(undefined);
  if (ENV === undefined) delete process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;
  else process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = ENV;
});

beforeEach(() => {
  state.dbHangs = false;
  state.reads = 0;
  state.elapsedInHandler = -1;
  state.settleProjection.mockReset();
  state.settleProjection.mockImplementation(() => new Promise(() => undefined)); // a platform that never answers
});

/** POST the native create; the clock starts before the request is sent. */
async function create(headers: Record<string, string> = {}) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/api/pages/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  });
  const body = await res.json();
  return { ms: performance.now() - t0, status: res.status, propagation: res.headers.get('authz-propagation'), body };
}

describe('the open create settle under a relay budget (real socket)', () => {
  it('stands in for the native route the interceptor keys on', () => {
    expect(`${PageController.name}.${PageController.prototype.create.name}`).toBe(RESTRICTED_CREATE_ROUTE);
  });

  it('budget 3000, a hanging outbox read and platform → answered at the budget, pending (never the old ~4.5 s or a hang)', async () => {
    state.dbHangs = true;
    const budget = 3000;
    const r = await create({ [RELAY_BUDGET_HEADER]: String(budget) });
    expect(r.status).toBe(200);
    expect(r.propagation).toBe('pending');
    expect(r.body).toEqual({ data: { id: 'open-page' }, success: true, status: 200 });
    expect(state.elapsedInHandler).toBeGreaterThanOrEqual(HANDLER_MS - 5); // Fastify's clock is live, as in the engine
    expect(state.reads).toBe(1); // the race really ran: the read started and never came back
    expect(state.settleProjection).not.toHaveBeenCalled();
    // The settle ends when the budget does, from route entry; the caller's 1 s reserve lies beyond it, so the bound is
    // the reserve less some slack for a loaded runner (the old bound, ~4.5 s, is far above it).
    expect(r.ms).toBeGreaterThanOrEqual(budget - 300);
    expect(r.ms).toBeLessThan(budget + 900);
  }, 15_000);

  it('budget 3000, a hanging platform → the platform is asked for what is left minus the margin, answered at the budget', async () => {
    const r = await create({ [RELAY_BUDGET_HEADER]: '3000' });
    expect(r.propagation).toBe('pending');
    expect(state.settleProjection).toHaveBeenCalledTimes(1);
    const [, waitMs, purpose] = state.settleProjection.mock.calls[0];
    expect(purpose).toBe('widen');
    expect(waitMs).toBeLessThanOrEqual(3000 - HANDLER_MS - SETTLE_MARGIN_MS);
    expect(waitMs).toBeGreaterThan(0);
    expect(r.ms).toBeLessThan(3000 + 900);
  }, 15_000);

  it('a budget the handler already spent (2400 − 1000 ≤ the margin) → pending at once, nothing read or asked', async () => {
    state.dbHangs = true;
    const r = await create({ [RELAY_BUDGET_HEADER]: '2400' });
    expect(r.propagation).toBe('pending');
    expect(state.reads).toBe(0);
    expect(state.settleProjection).not.toHaveBeenCalled();
    expect(r.ms).toBeLessThan(HANDLER_MS + 900);
  }, 15_000);

  it('no header: the old bound (the 2 s cap plus the client margin), unchanged', async () => {
    // The real client aborts its own call at waitMs + SETTLE_MARGIN_MS; this stand-in answers pending then.
    state.settleProjection.mockImplementation(
      (_p: unknown, waitMs: unknown) =>
        new Promise((r) => setTimeout(() => r({ status: 'pending', reason: 'settle-timeout' }), Number(waitMs) + SETTLE_MARGIN_MS)),
    );
    const r = await create();
    expect(r.propagation).toBe('pending');
    expect(state.settleProjection.mock.calls[0]).toEqual([expect.any(String), 2000, 'widen']);
    expect(r.ms).toBeGreaterThanOrEqual(HANDLER_MS + 2000 + SETTLE_MARGIN_MS - 300);
    expect(r.ms).toBeLessThan(HANDLER_MS + 2000 + SETTLE_MARGIN_MS + 1500);
  }, 15_000);
});

describe("what makes Fastify's elapsedTime live in the engine", () => {
  it('fastify: elapsedTime reads 0 with no logger and no onResponse hook, and is live with an onResponse hook', async () => {
    const probe = async (withHook: boolean) => {
      const f = Fastify();
      if (withHook) f.addHook('onResponse', (_req, _reply, done) => done());
      f.get('/', async (_req, reply) => {
        await new Promise((r) => setTimeout(r, 30));
        return { elapsed: reply.elapsedTime };
      });
      try {
        return ((await f.inject({ method: 'GET', url: '/' })).json() as { elapsed: number }).elapsed;
      } finally {
        await f.close();
      }
    };
    expect(await probe(false)).toBe(0);
    expect(await probe(true)).toBeGreaterThanOrEqual(25);
  });

  it('the engine has no Fastify logger, and AuthzModule mounts the in-flight tracking, whose onResponse hook keeps it live', () => {
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8');
    const adapterOptions = main.slice(main.indexOf('new FastifyAdapter('), main.indexOf('),', main.indexOf('new FastifyAdapter(')));
    expect(adapterOptions).toContain('trustProxy');
    expect(adapterOptions).not.toMatch(/\blogger\b/);
    expect(Reflect.getMetadata('imports', AuthzModule) as unknown[]).toContain(InflightRequestsModule);
    const tracking = readFileSync(join(SRC, 'authz', 'request-controls', 'inflight-requests.ts'), 'utf8');
    expect(tracking).toMatch(/instance\.addHook\(\s*'onResponse'/);
  });
});
