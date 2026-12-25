import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Logger,
  Module,
  NotFoundException,
  Post,
  type ExecutionContext,
} from '@nestjs/common';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { ClsServiceManager } from 'nestjs-cls';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuthzModule } from '../authz.module';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import { HttpAuthzClient } from '../http-authz.client';
import { AUTHZ_PROPAGATION_HEADER } from '../live-access/authz-propagation-header';
import { armRelayDeadline, viewCheckReserveMs } from '../live-access/relay-budget';
import {
  pendingCreateBody,
  RESTRICTED_CREATE_ROUTE,
  CreateEffects,
  RESTRICTED_SETTLE_MIN_WAIT_MS,
  RestrictedCreateInterceptor,
} from './restricted-create.interceptor';
import { RestrictedCreateModule } from './restricted-create.module';
import {
  bindCreateEffectsPort,
  finishRestrictedCreate,
  PENDING_CREATE_PERMISSIONS,
  RESTRICTED_CREATE_CLS_KEY,
  RestrictedCreate,
  settleOpenCreate,
  settleRestrictedCreate,
  takeRestrictedCreate,
} from './create-under-parent';

/**
 * #625/#1172 — the native create's answer for a page it created restricted (`create-under-parent.ts`), and the
 * after-commit effects bound as that function's port. NOT upstream Docmost code. Real Postgres:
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
  outcome: { body: unknown } | { error: unknown };
}) => {
  const reply = { header: jest.fn(), sent: false };
  const audit = { log: jest.fn() };
  const interceptor = new RestrictedCreateInterceptor(opts.mode ?? 'remote', new Reflector(), audit as never);
  (interceptor as unknown as { logger: { warn: jest.Mock } }).logger = { warn: jest.fn() };
  const handled = jest.fn(() => {
    if (opts.record) ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, opts.record);
    return 'error' in opts.outcome ? throwError(() => (opts.outcome as { error: unknown }).error) : of(opts.outcome.body);
  });
  const result = await ClsServiceManager.getClsService().run(async () => {
    try {
      return { out: await lastValueFrom(interceptor.intercept(ctx(opts.route ?? RESTRICTED_CREATE_ROUTE, reply), { handle: handled })) };
    } catch (err) {
      return { err };
    }
  });
  return { ...result, reply, audit, handled };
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
      const p = { mode: 'remote' as const, settle: jest.fn(), audit: jest.fn(), settleOpen: jest.fn(settleOpen) };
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
      expect(p.settle).not.toHaveBeenCalled();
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
      const p = { mode: 'remote' as const, settle: jest.fn(), audit: jest.fn(), settleOpen };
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
      // Armed before the handler (7000 − 1250 from route entry), read when the settle starts: a few ms later here.
      const left = Number(p.settleOpen.mock.calls[p.settleOpen.mock.calls.length - 1][0]);
      expect(left).toBeGreaterThan(5650);
      expect(left).toBeLessThanOrEqual(5750);
      await once({ 'x-ccc-relay-budget-ms': '7000' }); // no Fastify clock: the budget starts at this interceptor
      const own = Number(p.settleOpen.mock.calls[p.settleOpen.mock.calls.length - 1][0]);
      expect(own).toBeGreaterThan(6900);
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

describe('CreateEffects (#625/#1172) — the port bound for create-under-parent', () => {
  const ENV = process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;
  afterEach(() => {
    bindCreateEffectsPort(undefined);
    if (ENV === undefined) delete process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;
    else process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = ENV;
  });

  const effects = (settle: () => Promise<unknown>, audit?: { log: jest.Mock }) => {
    // `maxCommittedPosition` reads the outbox: an empty one (the zero cursor) is enough here.
    const db = spyKysely(() => []).db;
    const e = new CreateEffects(db as never, { settleProjection: jest.fn(settle) } as never, 'remote', audit as never);
    (e as unknown as { logger: { warn: jest.Mock } }).logger = { warn: jest.fn() };
    return e;
  };

  it('binds itself at init: settleRestrictedCreate and settleOpenCreate go through it', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const e = new CreateEffects(spyKysely(() => []).db as never, { settleProjection } as never, 'remote');
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(await settleRestrictedCreate()).toBe('pending'); // unbound: nothing can confirm
      expect(await settleOpenCreate()).toBeUndefined(); // unbound: no header, and an error line
      expect(error.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/^OPEN_CREATE_UNWIRED: /));
      expect(settleProjection).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
    e.onModuleInit();
    expect(await settleRestrictedCreate()).toBe('confirmed');
    expect(settleProjection.mock.calls[0]).toHaveLength(2); // the restricted settle: a plain fence, no purpose
    expect(await settleOpenCreate()).toBe('confirmed');
    expect(settleProjection.mock.calls[1]).toEqual([expect.any(String), 2000, 'widen']);
    expect(await settleOpenCreate(2500)).toBe('confirmed'); // a budget reaches the instance too
    // 2500 − the 1500 margin, less the (real-clock) time the outbox read took; the slack is for a loaded runner.
    expect(settleProjection.mock.calls[2]).toEqual([expect.any(String), expect.any(Number), 'widen']);
    expect(settleProjection.mock.calls[2][1]).toBeGreaterThanOrEqual(700);
    expect(settleProjection.mock.calls[2][1]).toBeLessThanOrEqual(1000);
  });

  it('settle: confirmed only on a platform confirmation; pending on a pending verdict or a failure (never throws)', async () => {
    expect(await effects(async () => ({ status: 'confirmed' })).settle()).toBe('confirmed');
    expect(await effects(async () => ({ status: 'pending', reason: 'settle-timeout' })).settle()).toBe('pending');
    expect(
      await effects(async () => {
        throw new Error('network');
      }).settle(),
    ).toBe('pending');
  });

  it('settle: no purpose, capped at the fence\'s 3 s, within a budget (less the margin)', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
    for (const [remaining, sent] of [
      [undefined, 3000],
      [10_000, 3000],
      [4000, 2500],
    ] as const) {
      const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      const e = new CreateEffects(spyKysely(() => []).db as never, { settleProjection } as never, 'remote');
      expect(await e.settle(remaining)).toBe('confirmed');
      expect(settleProjection.mock.calls[0]).toHaveLength(2);
      expect(settleProjection.mock.calls[0][1]).toBeLessThanOrEqual(sent);
      expect(settleProjection.mock.calls[0][1]).toBeGreaterThan(sent - 100);
    }
  });

  it.each([2499, 1500, 0, -50])(
    'settle: a budget of %p leaves under the 1 s floor past the margin → pending at once, nothing read or asked, its own reason=budget line',
    async (remaining) => {
      process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
      expect(RESTRICTED_SETTLE_MIN_WAIT_MS).toBe(1000);
      const settleProjection = jest.fn();
      const spy = spyKysely(() => []);
      const e = new CreateEffects(spy.db as never, { settleProjection } as never, 'remote');
      const warn = jest.fn();
      (e as unknown as { logger: { warn: jest.Mock } }).logger = { warn };
      await expect(e.settle(remaining)).resolves.toBe('pending');
      expect(settleProjection).not.toHaveBeenCalled();
      expect(spy.calls).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/^RESTRICTED_CREATE_PENDING reason=budget remainingMs=\d+: the restricted page is created; /);
    },
  );

  it('settle switched off → pending (never undefined), one settle-disabled line, budget or not', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '0';
    for (const remaining of [undefined, 10_000]) {
      const settleProjection = jest.fn();
      const e = new CreateEffects(spyKysely(() => []).db as never, { settleProjection } as never, 'remote');
      const warn = jest.fn();
      (e as unknown as { logger: { warn: jest.Mock } }).logger = { warn };
      await expect(e.settle(remaining)).resolves.toBe('pending');
      expect(settleProjection).not.toHaveBeenCalled();
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^RESTRICTED_CREATE_PENDING reason=settle-disabled\b/)]);
    }
  });

  it('settleOpen: best effort, capped at 2 s, purpose widen; disabled → undefined; never throws', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
    const settleProjection = jest.fn(async () => ({ status: 'confirmed' }));
    const db = spyKysely(() => []).db;
    const e = new CreateEffects(db as never, { settleProjection } as never, 'remote');
    expect(await e.settleOpen()).toBe('confirmed');
    expect(settleProjection.mock.calls[0]).toEqual([expect.any(String), 2000, 'widen']);

    expect(await effects(async () => ({ status: 'pending', reason: 'timeout' })).settleOpen()).toBe('pending');
    const failing = effects(async () => {
      throw new Error('network');
    });
    expect(await failing.settleOpen()).toBe('pending');
    const warn = (failing as unknown as { logger: { warn: jest.Mock } }).logger.warn;
    expect(String(warn.mock.calls[0][0])).toMatch(/^PAGE_CREATE_SETTLE_PENDING reason=error\b/);

    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '0';
    const off = jest.fn();
    expect(await new CreateEffects(db as never, { settleProjection: off } as never, 'remote').settleOpen()).toBeUndefined();
    expect(off).not.toHaveBeenCalled();
  });

  it('audit: ONE page.restricted row, creator as writer, metadata.reason created_in_restricted_section', () => {
    const audit = { log: jest.fn() };
    effects(async () => ({ status: 'confirmed' }), audit).audit(created('confirmed'));
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log.mock.calls[0][0]).toEqual({
      event: 'page.restricted',
      resourceType: 'page',
      resourceId: ROW.id,
      spaceId: ROW.spaceId,
      changes: { before: { restricted: false }, after: { restricted: true } },
      metadata: {
        surface: 'engine',
        operation: 'restricted',
        added: [{ userId: ROW.creatorId, role: 'writer' }],
        changed: [],
        removed: [],
        retainedRole: 'writer',
        reason: 'created_in_restricted_section',
      },
    });
  });

  it('audit: no sink (the collaboration app) or a broken one never throws', async () => {
    expect(() => effects(async () => ({ status: 'confirmed' })).audit(created())).not.toThrow();
    const throwing = { log: jest.fn(() => { throw new Error('sync'); }) };
    expect(() => effects(async () => ({ status: 'confirmed' }), throwing).audit(created())).not.toThrow();
    const rejecting = { log: jest.fn(async () => { throw new Error('async'); }) };
    expect(() => effects(async () => ({ status: 'confirmed' }), rejecting).audit(created())).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });
});

describe('finishRestrictedCreate — the one after-commit settle + audit both creates run', () => {
  afterEach(() => bindCreateEffectsPort(undefined));

  it.each(['confirmed', 'pending'] as const)('settles FIRST, then audits once; records and returns the verdict (%s)', async (verdict) => {
    const order: string[] = [];
    bindCreateEffectsPort({
      mode: 'remote',
      settle: async () => {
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
    bindCreateEffectsPort({ mode: 'remote', settle, audit: () => undefined, settleOpen: async () => undefined });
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

/**
 * Through the real Nest/Fastify pipeline, with the CLS middleware and the global response envelope as main.ts mounts
 * them: the pending answer is a 200 in the usual `{ data, success, status }` envelope with the header, and a 403 that
 * no restricted create in the request explains is still a 403.
 */
describe('RestrictedCreateInterceptor in the HTTP pipeline', () => {
  @Controller('pages')
  class PageController {
    @HttpCode(HttpStatus.OK)
    @Post('create')
    create(@Body() body: { record?: 'pending' | 'confirmed'; open?: boolean }) {
      if (body?.open) return { id: 'open-page' };
      if (body?.record) ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, created(body.record));
      throw new ForbiddenException();
    }
  }

  @Module({
    controllers: [PageController],
    providers: [
      { provide: AUTHZ_MODE, useValue: 'remote' },
      { provide: APP_INTERCEPTOR, useClass: RestrictedCreateInterceptor },
    ],
  })
  class ChildModule {}

  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } }), ChildModule],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector)));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => await app?.close());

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
      settle: async () => 'pending',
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
});
