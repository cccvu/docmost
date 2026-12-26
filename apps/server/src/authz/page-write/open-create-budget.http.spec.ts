import { Controller, ForbiddenException, Global, HttpCode, HttpStatus, Module, Post, Res } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import Fastify from 'fastify';
import type { FastifyReply } from 'fastify';
import { CamelCasePlugin, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { KYSELY_MODULE_CONNECTION_TOKEN } from 'nestjs-kysely';
import { ClsModule, ClsServiceManager } from 'nestjs-cls';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { AuthzModule } from '../authz.module';
import { HttpAuthzClient, SETTLE_MARGIN_MS } from '../http-authz.client';
import { RELAY_BUDGET_HEADER, viewCheckReserveMs } from '../live-access/relay-budget';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { InflightRequestsModule } from '../request-controls/inflight-requests.module';
import { IdempotentPageCreateController } from '../idempotency/idempotent-page-create.controller';
import { IdempotencyLedgerService } from '../idempotency/idempotency-ledger.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { AUDIT_SERVICE } from '../../integrations/audit/audit.service';
import {
  bindCreateEffectsPort,
  finishRestrictedCreate,
  RESTRICTED_CREATE_CLS_KEY,
  RestrictedCreate,
} from './create-under-parent';
import { PENDING_CREATE_PERMISSIONS } from './pending-create-response';
import { RESTRICTED_CREATE_ROUTE } from './restricted-create.interceptor';
import { RestrictedCreateModule } from './restricted-create.module';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The create settles honour the caller's response budget over a real socket: the REAL `RestrictedCreateModule`
 * (its interceptor as an APP_INTERCEPTOR, its `CreateEffects` bound at init as the create port) in front of a
 * stand-in `PageController.create` that takes 1 s (open, or restricted: it settles as `insertUnderLockedParent` does,
 * then runs a slow view check), and the REAL keyed `IdempotentPageCreateController` over fake services, with an outbox
 * read and a platform that can hang. A fresh create's view check runs after its settle, so the settle keeps back
 * `viewCheckReserveMs()`; the restricted settle is cut short to `pending` (200, never 403), sending `widen` for the
 * cut wait. The budget is
 * measured from Fastify's `reply.elapsedTime`, which is live only while a logger or an `onResponse` hook is installed:
 * the engine has no Fastify logger (main.ts gives its logger to Nest, not to the adapter), and its `onResponse` hook is
 * the in-flight tracking AuthzModule mounts in both modes, so that module is mounted here too.
 */
const SRC = join(__dirname, '..', '..');
const HANDLER_MS = 1000;

const VIEW_MS = 1400;

const state = {
  dbHangs: false,
  /** Outbox reads (the settle's); the keyed transaction's own statements are not counted. */
  reads: 0,
  settleProjection: jest.fn((..._a: unknown[]): Promise<unknown> => new Promise(() => undefined)),
  elapsedInHandler: -1,
  /** The stand-in native create (and the keyed create's PageService) creates the page restricted. */
  restricted: false,
  viewMs: VIEW_MS,
  viewChecks: 0,
};

/** A Kysely whose outbox read answers an empty outbox, or never (`state.dbHangs`); anything else answers at once. */
function fakeDb(): Kysely<any> {
  const connection = {
    async executeQuery(q: { sql: string }) {
      if (!/authz_outbox/i.test(q.sql)) return { rows: [] };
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RESTRICTED_ROW = { id: 'restricted-page', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1', title: 'R' };
const restrictedRecord = (): RestrictedCreate => ({
  pageId: RESTRICTED_ROW.id,
  spaceId: RESTRICTED_ROW.spaceId,
  workspaceId: RESTRICTED_ROW.workspaceId,
  creatorId: RESTRICTED_ROW.creatorId,
  row: RESTRICTED_ROW,
});

/**
 * The upstream class and handler names the interceptor keys on; a create that takes {@link HANDLER_MS}. Restricted:
 * as `insertUnderLockedParent` after its commit (settle + audit, then the CLS record), then upstream's view check,
 * which refuses a page the PDP has not placed.
 */
@Controller('pages')
class PageController {
  @HttpCode(HttpStatus.OK)
  @Post('create')
  async create(@Res({ passthrough: true }) reply: FastifyReply) {
    await sleep(HANDLER_MS);
    state.elapsedInHandler = reply.elapsedTime;
    if (!state.restricted) return { id: 'open-page' };
    const created = restrictedRecord();
    await finishRestrictedCreate(created);
    ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, created);
    state.viewChecks += 1;
    await sleep(state.viewMs);
    if (created.propagation === 'pending') throw new ForbiddenException();
    return { ...RESTRICTED_ROW, permissions: { canEdit: true, hasRestriction: true } };
  }
}

/** The keyed controller's collaborators: a fresh ledger, a create that takes {@link HANDLER_MS}, a slow view check. */
const keyedFakes = [
  { provide: PageRepo, useValue: { findById: async () => undefined } },
  {
    provide: PageService,
    useValue: {
      parseProsemirrorContent: async (c: unknown) => c,
      create: async () => {
        await sleep(HANDLER_MS);
        if (state.restricted) {
          ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, restrictedRecord());
          return { ...RESTRICTED_ROW };
        }
        return { id: 'keyed-page', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1', title: 'K' };
      },
    },
  },
  {
    provide: PageAccessService,
    useValue: {
      validateCanEdit: async () => undefined,
      validateCanViewWithPermissions: async () => {
        state.viewChecks += 1;
        await sleep(state.viewMs);
        return { canEdit: true, hasRestriction: false };
      },
    },
  },
  { provide: SpaceAbilityFactory, useValue: { createForUser: async () => ({ cannot: () => false }) } },
  { provide: AUDIT_SERVICE, useValue: { log: () => undefined } },
  {
    provide: IdempotencyLedgerService,
    useValue: { reserve: async () => ({ outcome: 'fresh', slot: {} }), complete: async () => undefined },
  },
];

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
    controllers: [PageController, IdempotentPageCreateController],
    providers: keyedFakes,
  })
    .overrideProvider(HttpAuthzClient)
    .useValue({ settleProjection: (...a: unknown[]) => state.settleProjection(...a) })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx: { switchToHttp: () => { getRequest: () => Record<string, unknown> } }) => {
        ctx.switchToHttp().getRequest().user = { user: { id: 'user-1' }, workspace: { id: 'ws-1' } };
        return true;
      },
    })
    .overrideGuard(RemoteOnlyGuard)
    .useValue({ canActivate: () => true })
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
  bindCreateEffectsPort(undefined);
  if (ENV === undefined) delete process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;
  else process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = ENV;
});

beforeEach(() => {
  state.dbHangs = false;
  state.reads = 0;
  state.elapsedInHandler = -1;
  state.restricted = false;
  state.viewMs = VIEW_MS;
  state.viewChecks = 0;
  state.settleProjection.mockReset();
  state.settleProjection.mockImplementation(() => new Promise(() => undefined)); // a platform that never answers
});

/** POST the native create (or the keyed one); the clock starts before the request is sent. */
async function create(headers: Record<string, string> = {}, keyed = false) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/api/pages/${keyed ? 'idempotent-create' : 'create'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: keyed
      ? JSON.stringify({ spaceId: 'space-1', idempotencyKey: 'k1', idempotencyNamespace: 'n', fingerprint: 'f' })
      : '{}',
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

describe('fresh creates keep the view check reserve; restricted ones answer pending, never 403 (real socket)', () => {
  const BUDGET = 7000;
  /** The longest platform wait a fresh create may ask for: the budget less the handler, the reserve and the margin. */
  const maxWait = () => BUDGET - HANDLER_MS - viewCheckReserveMs() - SETTLE_MARGIN_MS;
  const budget = (ms = BUDGET) => ({ [RELAY_BUDGET_HEADER]: String(ms) });
  const restrictedBody = { ...RESTRICTED_ROW, permissions: { ...PENDING_CREATE_PERMISSIONS } };

  it('the reserve and the case arithmetic', () => {
    expect(viewCheckReserveMs()).toBe(3250);
    expect(maxWait()).toBe(1250);
  });

  it('keyed open, a hanging platform → 200 pending with the view check\'s permissions, inside the budget', async () => {
    const r = await create(budget(), true);
    expect(r.status).toBe(200);
    expect(r.propagation).toBe('pending');
    expect(r.body.data).toMatchObject({ id: 'keyed-page', permissions: { canEdit: true, hasRestriction: false }, replayed: false });
    expect(state.viewChecks).toBe(1);
    expect(state.settleProjection).toHaveBeenCalledTimes(1);
    const [, waitMs, purpose] = state.settleProjection.mock.calls[0];
    expect(purpose).toBe('widen');
    expect(waitMs).toBeGreaterThan(0);
    expect(waitMs).toBeLessThanOrEqual(maxWait());
    // The settle ends at budget − reserve (from route entry), then the 1.4 s view check.
    expect(r.ms).toBeGreaterThanOrEqual(BUDGET - viewCheckReserveMs() + VIEW_MS - 300);
    expect(r.ms).toBeLessThan(BUDGET);
  }, 15_000);

  it('native restricted, a hanging platform → 200 pending (the view check\'s 403 converted), its cut wait widen, inside the budget', async () => {
    state.restricted = true;
    const r = await create(budget());
    expect(r.status).toBe(200);
    expect(r.propagation).toBe('pending');
    expect(r.body).toEqual({ data: restrictedBody, success: true, status: 200 });
    expect(state.viewChecks).toBe(1);
    expect(state.settleProjection).toHaveBeenCalledTimes(1);
    // The budget cut the 3 s fence wait: a cut-short pending refuses nothing, so it never alarms.
    expect(state.settleProjection.mock.calls[0]).toEqual([expect.any(String), expect.any(Number), 'widen']);
    expect(state.settleProjection.mock.calls[0][1]).toBeGreaterThan(0);
    expect(state.settleProjection.mock.calls[0][1]).toBeLessThanOrEqual(maxWait());
    expect(r.ms).toBeLessThan(BUDGET);
  }, 15_000);

  it('keyed restricted, a hanging platform → 200 pending, no view check, its cut wait widen, inside the budget', async () => {
    state.restricted = true;
    const r = await create(budget(), true);
    expect(r.status).toBe(200);
    expect(r.propagation).toBe('pending');
    expect(r.body.data).toEqual({ ...restrictedBody, replayed: false });
    expect(state.viewChecks).toBe(0);
    expect(state.settleProjection).toHaveBeenCalledTimes(1);
    expect(state.settleProjection.mock.calls[0]).toEqual([expect.any(String), expect.any(Number), 'widen']);
    expect(state.settleProjection.mock.calls[0][1]).toBeLessThanOrEqual(maxWait());
    expect(r.ms).toBeLessThan(BUDGET);
  }, 15_000);

  it.each([
    ['native restricted', true, false],
    ['keyed restricted', true, true],
    ['keyed open', false, true],
  ])('%s, a budget the handler spent (5500 − 1000 − the reserve ≤ the margin) → pending at once, nothing read or asked', async (_n, restricted, keyed) => {
    state.restricted = restricted;
    state.dbHangs = true;
    const r = await create(budget(5500), keyed);
    expect(r.status).toBe(200);
    expect(r.propagation).toBe('pending');
    if (restricted) expect(r.body.data).toMatchObject({ permissions: { ...PENDING_CREATE_PERMISSIONS } });
    expect(state.reads).toBe(0);
    expect(state.settleProjection).not.toHaveBeenCalled();
    expect(r.ms).toBeLessThan(HANDLER_MS + (restricted && keyed ? 0 : VIEW_MS) + 900);
  }, 15_000);

  it('native restricted, a budget that leaves 250 ms past the margin (6000) → the platform asked for at most that, widen; 200 pending', async () => {
    state.restricted = true;
    const r = await create(budget(6000));
    expect(r.status).toBe(200);
    expect(r.propagation).toBe('pending');
    expect(state.settleProjection).toHaveBeenCalledTimes(1);
    expect(state.settleProjection.mock.calls[0]).toEqual([expect.any(String), expect.any(Number), 'widen']);
    expect(state.settleProjection.mock.calls[0][1]).toBeLessThanOrEqual(250);
  }, 15_000);

  it('no header: the restricted settle asks for the fence cap with no purpose; the keyed open for the 2 s cap, widen', async () => {
    state.settleProjection.mockImplementation(async () => ({ status: 'confirmed' }));
    state.viewMs = 0;
    state.restricted = true;
    const native = await create();
    expect(native.status).toBe(200);
    expect(native.propagation).toBe('confirmed');
    expect(state.settleProjection.mock.calls[0]).toEqual([expect.any(String), 3000]);
    const keyedRestricted = await create({}, true);
    expect(keyedRestricted.propagation).toBe('confirmed');
    expect(state.settleProjection.mock.calls[1]).toEqual([expect.any(String), 3000]);
    state.restricted = false;
    const keyedOpen = await create({}, true);
    expect(keyedOpen.propagation).toBe('confirmed');
    expect(state.settleProjection.mock.calls[2]).toEqual([expect.any(String), 2000, 'widen']);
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
