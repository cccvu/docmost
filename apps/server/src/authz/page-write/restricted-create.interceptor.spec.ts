import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Module,
  NotFoundException,
  Post,
  type ExecutionContext,
} from '@nestjs/common';
import * as net from 'net';
import { APP_FILTER, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { ClsServiceManager } from 'nestjs-cls';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuthzModule } from '../authz.module';
import { HttpAuthzClient } from '../http-authz.client';
import { AUTHZ_PROPAGATION_HEADER } from '../live-access/authz-propagation-header';
import { armRelayDeadline, viewCheckReserveMs } from '../live-access/relay-budget';
import { CreateEffects } from './create-effects';
import { RESTRICTED_CREATE_ROUTE, RestrictedCreateInterceptor } from './restricted-create.interceptor';
import { PENDING_CREATE_PERMISSIONS, pendingCreateBody } from './create-response';
import { RestrictedCreateModule } from './restricted-create.module';
import {
  bindCreateEffectsPort,
  COMMITTED_CREATE_CLS_KEY,
  CommittedCreate,
  finishRestrictedCreate,
  noteCommittedCreate,
  RESTRICTED_CREATE_CLS_KEY,
  RestrictedCreate,
  takeCommittedCreate,
  takeRestrictedCreate,
} from './create-under-parent';
import { authzUnavailable } from '../authz-unavailable';
import { PdpPagePermissionRepo } from '../pdp-page-permission.repo';
import { RetryAfterFilter, UNKEYED_CREATE_OUTCOME_UNKNOWN_MESSAGE } from '../request-controls/retry-after.filter';

/**
 * #625/#1172 — the native create's answer for a page it created restricted (`create-under-parent.ts`), and for any
 * page it committed whose view check the PDP could not answer (a 503 after the commit). NOT upstream Docmost code. The after-commit effects bound as that function's port: `create-effects.spec.ts`. Real Postgres:
 * `create-under-parent.restricted.pg.spec.ts`.
 */

const ROW = { id: 'page-new', title: 'Child', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1' };
const created = (propagation?: 'confirmed' | 'pending'): RestrictedCreate => ({
  pageId: ROW.id,
  spaceId: ROW.spaceId,
  workspaceId: ROW.workspaceId,
  creatorId: ROW.creatorId,
  row: ROW,
  propagation,
});
const committed = (): CommittedCreate => ({ pageId: ROW.id, spaceId: ROW.spaceId, row: ROW });

const ctx = (
  route: string,
  reply: { header: jest.Mock; sent: boolean; elapsedTime?: number },
  type = 'http',
  headers: Record<string, unknown> = {},
): ExecutionContext => {
  const [cls, handler] = route.split('.');
  const fn = { [handler]: () => undefined }[handler];
  return {
    getType: () => type,
    getClass: () => ({ name: cls }),
    getHandler: () => fn,
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
      getResponse: () => ({ ...reply, request: { headers }, statusCode: 200, header: reply.header, sent: reply.sent }),
    }),
  } as unknown as ExecutionContext;
};

/**
 * Runs the interceptor inside a request scope. `handler` runs as the route handler: it may record a restricted create
 * in the CLS (as `insertUnderLockedParent` does after its commit), then answer or throw.
 */
const run = async (opts: {
  mode?: 'remote' | 'native';
  route?: string;
  record?: RestrictedCreate;
  /** The create committed in its own transaction (`noteCommittedCreate`, from `PageService.create`). */
  committed?: CommittedCreate;
  outcome: { body: unknown } | { error: unknown };
}) => {
  const reply = { header: jest.fn(), sent: false };
  const audit = { log: jest.fn() };
  const interceptor = new RestrictedCreateInterceptor(opts.mode ?? 'remote', new Reflector(), audit as never);
  (interceptor as unknown as { logger: { warn: jest.Mock } }).logger = { warn: jest.fn() };
  const handled = jest.fn(() => {
    if (opts.record) ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, opts.record);
    if (opts.committed) ClsServiceManager.getClsService().set(COMMITTED_CREATE_CLS_KEY, opts.committed);
    return 'error' in opts.outcome ? throwError(() => (opts.outcome as { error: unknown }).error) : of(opts.outcome.body);
  });
  const result = await ClsServiceManager.getClsService().run(async () => {
    try {
      const out = await lastValueFrom(interceptor.intercept(ctx(opts.route ?? RESTRICTED_CREATE_ROUTE, reply), { handle: handled }));
      return { out, left: takeCommittedCreate() };
    } catch (err) {
      return { err, left: takeCommittedCreate() };
    }
  });
  const warned = (interceptor as unknown as { logger: { warn: jest.Mock } }).logger.warn.mock.calls.map((c) => String(c[0]));
  return { ...result, reply, audit, handled, warned };
};

describe('RestrictedCreateInterceptor (#625/#1172)', () => {
  it('a pending restricted create whose view check answered 403 → 200 with the committed row, pending, and the page.created audit', async () => {
    const r = await run({ record: created('pending'), outcome: { error: new ForbiddenException() } });
    expect(r.err).toBeUndefined();
    // In main.ts's envelope: this interceptor runs outside the global one.
    expect(r.out).toEqual({ data: { ...ROW, permissions: { canEdit: true, hasRestriction: true } }, success: true, status: 200 });
    expect(r.reply.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
    expect(r.audit.log).toHaveBeenCalledWith({
      event: 'page.created',
      resourceType: 'page',
      resourceId: ROW.id,
      spaceId: ROW.spaceId,
      changes: { after: { title: 'Child', spaceId: ROW.spaceId } },
    });
  });

  it('a settled restricted create passes the handler answer through and adds Authz-Propagation', async () => {
    for (const p of ['confirmed', 'pending'] as const) {
      const r = await run({ record: created(p), outcome: { body: { id: ROW.id, permissions: { canEdit: true } } } });
      expect(r.out).toEqual({ id: ROW.id, permissions: { canEdit: true } });
      expect(r.reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, p);
      expect(r.audit.log).not.toHaveBeenCalled(); // the handler wrote its own page.created
    }
  });

  describe('a create that restricted nothing (an open create)', () => {
    const bindOpen = (settleOpen: () => Promise<'confirmed' | 'pending' | undefined>) => {
      const p = { mode: 'remote' as const, settleRestricted: jest.fn(), audit: jest.fn(), settleOpen: jest.fn(settleOpen) };
      bindCreateEffectsPort(p);
      return p;
    };
    afterEach(() => bindCreateEffectsPort(undefined));

    it('answers only after its settle resolves, with Authz-Propagation; the restricted settle and audit never run', async () => {
      let resolve!: (v: 'confirmed' | 'pending') => void;
      const p = bindOpen(() => new Promise((r) => (resolve = r)));
      const reply = { header: jest.fn(), sent: false };
      const interceptor = new RestrictedCreateInterceptor('remote', new Reflector());
      let answered = false;
      const done = ClsServiceManager.getClsService().run(() =>
        lastValueFrom(interceptor.intercept(ctx(RESTRICTED_CREATE_ROUTE, reply), { handle: () => of({ id: 'p' }) })).then(
          (out) => ((answered = true), out),
        ),
      );
      await new Promise((r) => setImmediate(r));
      expect(p.settleOpen).toHaveBeenCalledTimes(1);
      expect(answered).toBe(false); // still waiting on the settle
      expect(reply.header).not.toHaveBeenCalled();
      resolve('confirmed');
      await expect(done).resolves.toEqual({ id: 'p' });
      expect(reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, 'confirmed');
      expect(p.settleRestricted).not.toHaveBeenCalled();
      expect(p.audit).not.toHaveBeenCalled();
    });

    it('pending → the answer untouched with Authz-Propagation: pending', async () => {
      bindOpen(async () => 'pending');
      const r = await run({ outcome: { body: { id: 'p' } } });
      expect(r.out).toEqual({ id: 'p' });
      expect(r.reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, 'pending');
    });

    it('a settle that throws → pending, never an error for the committed page', async () => {
      bindOpen(async () => {
        throw new Error('platform down');
      });
      const r = await run({ outcome: { body: { id: 'p' } } });
      expect(r.err).toBeUndefined();
      expect(r.out).toEqual({ id: 'p' });
      expect(r.reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, 'pending');
    });

    it('the settle switched off (or nothing bound): no header, the answer untouched', async () => {
      const p = bindOpen(async () => undefined);
      const r = await run({ outcome: { body: { id: 'p' } } });
      expect(p.settleOpen).toHaveBeenCalledTimes(1);
      expect(r.out).toEqual({ id: 'p' });
      expect(r.reply.header).not.toHaveBeenCalled();
      bindCreateEffectsPort(undefined);
      const unbound = await run({ outcome: { body: { id: 'p' } } });
      expect(unbound.out).toEqual({ id: 'p' });
      expect(unbound.reply.header).not.toHaveBeenCalled();
    });

    it('the relay budget header: the settle gets what is left of it when it starts; none or an invalid one → no budget', async () => {
      const settleOpen = jest.fn(async (_remainingMs?: number) => 'confirmed' as const);
      const p = { mode: 'remote' as const, settleRestricted: jest.fn(), audit: jest.fn(), settleOpen };
      bindCreateEffectsPort(p);
      const interceptor = new RestrictedCreateInterceptor('remote', new Reflector());
      const once = (headers: Record<string, unknown>, elapsedTime?: number) =>
        ClsServiceManager.getClsService().run(() =>
          lastValueFrom(
            interceptor.intercept(ctx(RESTRICTED_CREATE_ROUTE, { header: jest.fn(), sent: false, elapsedTime }, 'http', headers), {
              handle: () => of({ id: 'p' }),
            }),
          ),
        );
      await once({ 'x-ccc-relay-budget-ms': '7000' }, 1250);
      // Armed before the handler (7000 − 1250 from route entry), read when the settle starts: a few ms later here (the
      // lower bound leaves a loaded runner 500 ms and still refuses an elapsed time counted twice).
      const left = Number(p.settleOpen.mock.calls[p.settleOpen.mock.calls.length - 1][0]);
      expect(left).toBeGreaterThan(5750 - 500);
      expect(left).toBeLessThanOrEqual(5750);
      await once({ 'x-ccc-relay-budget-ms': '7000' }); // no Fastify clock: the budget starts at this interceptor
      const own = Number(p.settleOpen.mock.calls[p.settleOpen.mock.calls.length - 1][0]);
      expect(own).toBeGreaterThan(7000 - 500);
      expect(own).toBeLessThanOrEqual(7000);
      for (const headers of [{}, { 'x-ccc-relay-budget-ms': 'abc' }, { 'x-ccc-relay-budget-ms': '0' }, { 'x-ccc-relay-budget-ms': ['7000', '1'] }]) {
        p.settleOpen.mockClear();
        await once(headers, 1250);
        expect(p.settleOpen).toHaveBeenCalledTimes(1);
        expect(p.settleOpen.mock.calls[0]).toEqual([undefined]);
      }
    });

    it('a restricted create (settled or pending) never runs the open settle', async () => {
      const p = bindOpen(async () => 'confirmed');
      for (const v of ['confirmed', 'pending'] as const) {
        const r = await run({ record: created(v), outcome: { body: { id: ROW.id } } });
        expect(r.reply.header).toHaveBeenCalledTimes(1);
        expect(r.reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, v);
      }
      await run({ record: created('pending'), outcome: { error: new ForbiddenException() } });
      expect(p.settleOpen).not.toHaveBeenCalled();
    });

    it('a failed create never settles; native mode, other routes and non-http contexts never settle', async () => {
      const p = bindOpen(async () => 'confirmed');
      const error = new ForbiddenException();
      expect((await run({ outcome: { error } })).err).toBe(error);
      for (const route of ['PageController.update', 'IdempotentPageCreateController.create', 'OtherController.create']) {
        const r = await run({ route, outcome: { body: 'b' } });
        expect(r.out).toBe('b');
        expect(r.reply.header).not.toHaveBeenCalled();
      }
      const native = await run({ mode: 'native', outcome: { body: 'b' } });
      expect(native.reply.header).not.toHaveBeenCalled();
      const reply = { header: jest.fn(), sent: false };
      const interceptor = new RestrictedCreateInterceptor('remote', new Reflector());
      await lastValueFrom(interceptor.intercept(ctx(RESTRICTED_CREATE_ROUTE, reply, 'ws'), { handle: () => of('x') }));
      expect(p.settleOpen).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['a 403 with no restricted create in this request (e.g. validateCanEdit on the parent)', undefined, new ForbiddenException()],
    ['a 403 after a CONFIRMED settle (a real PDP answer)', created('confirmed'), new ForbiddenException()],
    ['a non-403 after a pending restricted create (404)', created('pending'), new NotFoundException()],
    ['a non-403 after a pending restricted create (400)', created('pending'), new BadRequestException()],
    ['a non-HTTP error after a pending restricted create', created('pending'), new Error('boom')],
  ])('never masks %s', async (_name, record, error) => {
    const r = await run({ record, outcome: { error } });
    expect(r.err).toBe(error);
    expect(r.reply.header).not.toHaveBeenCalled();
    expect(r.audit.log).not.toHaveBeenCalled();
  });

  describe('a committed create whose view check the PDP could not answer (a 503 after the commit)', () => {
    const PAGE_CREATED = {
      event: 'page.created',
      resourceType: 'page',
      resourceId: ROW.id,
      spaceId: ROW.spaceId,
      changes: { after: { title: 'Child', spaceId: ROW.spaceId } },
    };

    it('→ 200 with the committed row and the pending permissions, enveloped, pending, the page.created audit, one line', async () => {
      const r = await run({ committed: committed(), outcome: { error: authzUnavailable() } });
      expect(r.err).toBeUndefined();
      expect(r.out).toEqual({ data: { ...ROW, permissions: { canEdit: true, hasRestriction: true } }, success: true, status: 200 });
      expect(r.reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, 'pending');
      expect(r.audit.log).toHaveBeenCalledTimes(1);
      expect(r.audit.log).toHaveBeenCalledWith(PAGE_CREATED);
      expect(r.warned).toEqual([expect.stringMatching(/^CREATE_VIEW_UNDECIDED_ANSWERED_PENDING route=native pageId=page-new: /)]);
      expect(r.left).toBeUndefined(); // consumed
    });

    it('a restricted create (settled or pending) whose view check is undecided answers the same', async () => {
      for (const p of ['confirmed', 'pending'] as const) {
        const r = await run({ record: created(p), committed: committed(), outcome: { error: authzUnavailable() } });
        expect(r.out).toMatchObject({ data: pendingCreateBody(committed()), success: true });
        expect(r.reply.header).toHaveBeenCalledWith(AUTHZ_PROPAGATION_HEADER, 'pending');
        expect(r.audit.log).toHaveBeenCalledTimes(1);
      }
    });

    it('the pending restricted 403 keeps its own path (and line) when a commit is recorded too', async () => {
      const r = await run({ record: created('pending'), committed: committed(), outcome: { error: new ForbiddenException() } });
      expect(r.out).toMatchObject({ data: pendingCreateBody(created('pending')), success: true });
      expect(r.warned).toEqual([expect.stringMatching(/^RESTRICTED_CREATE_ANSWERED_PENDING /)]);
      expect(r.audit.log).toHaveBeenCalledTimes(1);
      expect(r.left).toBeUndefined();
    });

    it.each([
      ['no commit recorded (a 503 before the create: nothing changed)', undefined, authzUnavailable()],
      ['a 403 after the commit (a real deny is not undecided)', committed(), new ForbiddenException()],
      ['a 404 after the commit', committed(), new NotFoundException()],
      ['a non-HTTP error after the commit', committed(), new Error('boom')],
    ])('never masks %s', async (_name, commit, error) => {
      const r = await run({ committed: commit, outcome: { error } });
      expect(r.err).toBe(error);
      expect(r.reply.header).not.toHaveBeenCalled();
      expect(r.audit.log).not.toHaveBeenCalled();
      expect(r.left).toBeUndefined();
    });

    it('native mode, other routes: the 503 passes through', async () => {
      const error = authzUnavailable();
      expect((await run({ mode: 'native', committed: committed(), outcome: { error } })).err).toBe(error);
      for (const route of ['PageController.update', 'IdempotentPageCreateController.create']) {
        const r = await run({ route, committed: committed(), outcome: { error } });
        expect(r.err).toBe(error);
        expect(r.reply.header).not.toHaveBeenCalled();
      }
    });

    it('a successful create consumes the record (nothing left for a later error in the request)', async () => {
      const r = await run({ committed: committed(), outcome: { body: { id: ROW.id } } });
      expect(r.out).toEqual({ id: ROW.id });
      expect(r.left).toBeUndefined();
    });
  });

  it('does not touch another route, even with a pending record and a 403', async () => {
    const error = new ForbiddenException();
    for (const route of ['PageController.update', 'IdempotentPageCreateController.create', 'OtherController.create']) {
      const r = await run({ route, record: created('pending'), outcome: { error } });
      expect(r.err).toBe(error);
      expect(r.reply.header).not.toHaveBeenCalled();
    }
  });

  it('native mode is a pass-through (a 403 stays a 403, no header)', async () => {
    const error = new ForbiddenException();
    const r = await run({ mode: 'native', record: created('pending'), outcome: { error } });
    expect(r.err).toBe(error);
    expect(r.reply.header).not.toHaveBeenCalled();
    const ok = await run({ mode: 'native', record: created('confirmed'), outcome: { body: 'b' } });
    expect(ok.out).toBe('b');
    expect(ok.reply.header).not.toHaveBeenCalled();
  });

  it('a non-http context is a pass-through', async () => {
    const reply = { header: jest.fn(), sent: false };
    const interceptor = new RestrictedCreateInterceptor('remote', new Reflector());
    const handled = jest.fn(() => of('x'));
    const out = await lastValueFrom(interceptor.intercept(ctx(RESTRICTED_CREATE_ROUTE, reply, 'ws'), { handle: handled }));
    expect(out).toBe('x');
  });

  it('a broken audit sink never changes the 200', async () => {
    const reply = { header: jest.fn(), sent: false };
    const interceptor = new RestrictedCreateInterceptor('remote', new Reflector(), {
      log: () => {
        throw new Error('sink down');
      },
    } as never);
    (interceptor as unknown as { logger: { warn: jest.Mock } }).logger = { warn: jest.fn() };
    const out = await ClsServiceManager.getClsService().run(() =>
      lastValueFrom(
        interceptor.intercept(ctx(RESTRICTED_CREATE_ROUTE, reply), {
          handle: () => {
            ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, created('pending'));
            return throwError(() => new ForbiddenException());
          },
        }),
      ),
    );
    expect(out).toMatchObject({ data: pendingCreateBody(created('pending')), success: true });
  });

  it('is registered from AuthzModule as its module’s one APP_INTERCEPTOR, beside the effects (no upstream file registers it)', () => {
    expect(Reflect.getMetadata('imports', AuthzModule) as unknown[]).toContain(RestrictedCreateModule);
    const providers = Reflect.getMetadata('providers', RestrictedCreateModule) as unknown[];
    expect(providers).toEqual(
      expect.arrayContaining([
        HttpAuthzClient,
        CreateEffects,
        { provide: APP_INTERCEPTOR, useClass: RestrictedCreateInterceptor },
      ]),
    );
    expect(providers.filter((p) => (p as { provide?: unknown }).provide === APP_INTERCEPTOR)).toHaveLength(1);
  });
});

describe('finishRestrictedCreate — the one after-commit settle + audit both creates run', () => {
  afterEach(() => bindCreateEffectsPort(undefined));

  it.each(['confirmed', 'pending'] as const)('settles FIRST, then audits once; records and returns the verdict (%s)', async (verdict) => {
    const order: string[] = [];
    bindCreateEffectsPort({
      mode: 'remote',
      settleRestricted: async () => {
        order.push('settle');
        return verdict;
      },
      audit: (c) => order.push(`audit:${c.propagation}`),
      settleOpen: async () => undefined,
    });
    const c = created();
    await expect(finishRestrictedCreate(c)).resolves.toBe(verdict);
    expect(c.propagation).toBe(verdict);
    expect(order).toEqual(['settle', `audit:${verdict}`]);
  });

  it('settles within the request\'s relay budget less the view check reserve; no budget armed → none', async () => {
    const settle = jest.fn(async (_remainingMs?: number) => 'pending' as const);
    bindCreateEffectsPort({ mode: 'remote', settleRestricted: settle, audit: () => undefined, settleOpen: async () => undefined });
    const cls = ClsServiceManager.getClsService();
    await cls.run(async () => {
      armRelayDeadline({ request: { headers: { 'x-ccc-relay-budget-ms': '7000' } }, elapsedTime: 1000 } as never);
      await expect(finishRestrictedCreate(created())).resolves.toBe('pending');
    });
    const remaining = Number(settle.mock.calls[0][0]);
    expect(remaining).toBeLessThanOrEqual(7000 - 1000 - viewCheckReserveMs());
    expect(remaining).toBeGreaterThan(7000 - 1000 - viewCheckReserveMs() - 100);
    await cls.run(() => finishRestrictedCreate(created()));
    expect(settle.mock.calls[1]).toEqual([undefined]);
  });

  it('unbound: pending, and no audit sink to reach (never throws)', async () => {
    const c = created();
    await expect(finishRestrictedCreate(c)).resolves.toBe('pending');
    expect(c.propagation).toBe('pending');
  });

  it('the pending permissions are what the pending body answers, and cannot be mutated through a caller', () => {
    expect(PENDING_CREATE_PERMISSIONS).toEqual({ canEdit: true, hasRestriction: true });
    expect(Object.isFrozen(PENDING_CREATE_PERMISSIONS)).toBe(true);
    const body = pendingCreateBody(created('pending')) as { permissions: object };
    expect(body.permissions).toEqual(PENDING_CREATE_PERMISSIONS);
    expect(body.permissions).not.toBe(PENDING_CREATE_PERMISSIONS);
  });
});

describe('takeRestrictedCreate', () => {
  it('returns this request’s record once (for its page id), and nothing outside a request', async () => {
    expect(takeRestrictedCreate()).toBeUndefined();
    await ClsServiceManager.getClsService().run(async () => {
      ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, created('pending'));
      expect(takeRestrictedCreate('another-page')).toBeUndefined();
      expect(takeRestrictedCreate(ROW.id)).toEqual(created('pending'));
      expect(takeRestrictedCreate(ROW.id)).toBeUndefined();
    });
  });
});

describe('noteCommittedCreate / takeCommittedCreate', () => {
  afterEach(() => bindCreateEffectsPort(undefined));
  const bind = (mode: 'remote' | 'native') =>
    bindCreateEffectsPort({ mode, settleRestricted: async () => 'pending', audit: () => undefined, settleOpen: async () => undefined });

  it('remote: records the committed row once per request; nothing outside a request, never throws', async () => {
    bind('remote');
    expect(() => noteCommittedCreate(ROW)).not.toThrow();
    expect(takeCommittedCreate()).toBeUndefined();
    await ClsServiceManager.getClsService().run(async () => {
      noteCommittedCreate(ROW);
      expect(takeCommittedCreate()).toEqual(committed());
      expect(takeCommittedCreate()).toBeUndefined();
    });
  });

  it('native: records nothing', async () => {
    bind('native');
    await ClsServiceManager.getClsService().run(async () => {
      noteCommittedCreate(ROW);
      expect(takeCommittedCreate()).toBeUndefined();
    });
  });
});

/**
 * Through the real Nest/Fastify pipeline, with the CLS middleware and the global response envelope as main.ts mounts
 * them, and the CCC `RetryAfterFilter`: the pending answer is a 200 in the usual `{ data, success, status }` envelope
 * with the header; a 403 that no restricted create in the request explains is still a 403, and a 503 with no commit
 * recorded is still the route's outcome-unknown 503.
 */
describe('RestrictedCreateInterceptor in the HTTP pipeline', () => {
  @Controller('pages')
  class PageController {
    @HttpCode(HttpStatus.OK)
    @Post('create')
    async create(@Body() body: { record?: 'pending' | 'confirmed'; open?: boolean; undecided?: 'committed' | 'before' }) {
      if (body?.open) return { id: 'open-page' };
      if (body?.undecided) {
        // The real view-check failure: the PDP repo over the real client, whose platform refuses the connection.
        if (body.undecided === 'committed') noteCommittedCreate(ROW);
        await new PdpPagePermissionRepo({} as never, {} as never, {} as never, new HttpAuthzClient()).canUserEditPage(
          ROW.creatorId,
          ROW.id,
        );
        return { unreachable: true };
      }
      if (body?.record) ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, created(body.record));
      throw new ForbiddenException();
    }
  }

  @Module({
    controllers: [PageController],
    providers: [
      { provide: AUTHZ_MODE, useValue: 'remote' },
      { provide: APP_INTERCEPTOR, useClass: RestrictedCreateInterceptor },
      { provide: APP_FILTER, useClass: RetryAfterFilter },
    ],
  })
  class ChildModule {}

  let app: NestFastifyApplication;
  const savedUrl = process.env.PLATFORM_AUTHZ_URL;

  beforeAll(async () => {
    // A port nothing listens on: the PDP call is a refused connection → `tryCheckBulk` null → `authzUnavailable`.
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    process.env.PLATFORM_AUTHZ_URL = `http://127.0.0.1:${port}`;
    const moduleRef = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } }), ChildModule],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector)));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (savedUrl === undefined) delete process.env.PLATFORM_AUTHZ_URL;
    else process.env.PLATFORM_AUTHZ_URL = savedUrl;
    await app?.close();
  });

  it('a pending restricted create → 200, the envelope, Authz-Propagation: pending', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/pages/create', payload: { record: 'pending' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['authz-propagation']).toBe('pending');
    expect(res.json()).toEqual({
      data: { ...ROW, permissions: { canEdit: true, hasRestriction: true } },
      success: true,
      status: 200,
    });
  });

  it('an open create is answered only once its settle resolves, enveloped, with Authz-Propagation', async () => {
    let resolve!: (v: 'confirmed') => void;
    bindCreateEffectsPort({
      mode: 'remote',
      settleRestricted: async () => 'pending',
      audit: () => undefined,
      settleOpen: () => new Promise((r) => (resolve = r)),
    });
    try {
      let answered = false;
      const pending = app
        .inject({ method: 'POST', url: '/api/pages/create', payload: { open: true } })
        .then((res) => ((answered = true), res));
      await new Promise((r) => setTimeout(r, 50));
      expect(answered).toBe(false);
      resolve('confirmed');
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(res.headers['authz-propagation']).toBe('confirmed');
      expect(res.json()).toEqual({ data: { id: 'open-page' }, success: true, status: 200 });
    } finally {
      bindCreateEffectsPort(undefined);
    }
  });

  it('negative controls: no record, or a confirmed one → still the 403, no header', async () => {
    for (const payload of [{}, { record: 'confirmed' }]) {
      const res = await app.inject({ method: 'POST', url: '/api/pages/create', payload });
      expect(res.statusCode).toBe(403);
      expect(res.headers['authz-propagation']).toBeUndefined();
    }
  });

  describe('the view check the PDP cannot answer (unreachable platform)', () => {
    const quiet = () => jest.spyOn(HttpAuthzClient.prototype as never, 'logFailure' as never).mockImplementation((() => undefined) as never);
    beforeEach(() =>
      bindCreateEffectsPort({ mode: 'remote', settleRestricted: async () => 'pending', audit: () => undefined, settleOpen: async () => undefined }),
    );
    afterEach(() => {
      bindCreateEffectsPort(undefined);
      jest.restoreAllMocks();
    });

    it('after the commit → 200, the envelope, the committed row with the pending permissions, Authz-Propagation: pending', async () => {
      const logged = quiet();
      const res = await app.inject({ method: 'POST', url: '/api/pages/create', payload: { undecided: 'committed' } });
      expect(logged).toHaveBeenCalled(); // the PDP was really asked, and really failed
      expect(res.statusCode).toBe(200);
      expect(res.headers['authz-propagation']).toBe('pending');
      expect(res.headers['retry-after']).toBeUndefined();
      expect(res.json()).toEqual({ data: { ...ROW, permissions: { canEdit: true, hasRestriction: true } }, success: true, status: 200 });
    });

    it('no commit recorded → still the 503 (outcome unknown on this route: no Retry-After), no header', async () => {
      quiet();
      const res = await app.inject({ method: 'POST', url: '/api/pages/create', payload: { undecided: 'before' } });
      expect(res.statusCode).toBe(503);
      expect(res.headers['authz-propagation']).toBeUndefined();
      expect(res.headers['retry-after']).toBeUndefined();
      expect(res.json()).toMatchObject({ message: UNKEYED_CREATE_OUTCOME_UNKNOWN_MESSAGE });
    });
  });
});
