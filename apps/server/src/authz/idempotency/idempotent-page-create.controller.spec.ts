import {
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
  RequestMethod,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';

// PageService's module graph pulls in the collab WebSocket stack (lib0 ESM) that jest cannot parse. Stub it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

import { IdempotentCreatePageDto, IdempotentPageCreateController } from './idempotent-page-create.controller';
import { Reservation } from './idempotency-ledger.service';
import { OpSemaphore } from '../page-write/op-semaphore';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ClsServiceManager } from 'nestjs-cls';
import { viewCheckReserveMs } from '../live-access/relay-budget';
import { authzUnavailable } from '../authz-unavailable';
import {
  bindCreateEffectsPort,
  Propagation,
  RESTRICTED_CREATE_CLS_KEY,
  RestrictedCreate,
  CreateEffectsPort,
} from '../page-write/create-under-parent';

/**
 * #616 — `POST /api/pages/idempotent-create`, the request-level contract (real Postgres: idempotent-page-create.pg.spec.ts):
 *   1. the NATIVE create preamble runs first and unchanged (parent 404s / validateCanEdit, else CASL Create Page), and a
 *      refusal opens no transaction and touches no ledger;
 *   2. content is parsed BEFORE the transaction, under exactly the native parse condition;
 *   3. inside one bounded transaction: reserve → PageService.create(…, trx) → complete; the view check and the audit
 *      happen after the commit, as native orders them;
 *   4. a replay re-runs nothing (no create, no audit) but is still re-authorized; a mismatch is 409
 *      `idempotency_key_reused`; the key is bound to the fork-authenticated user;
 *   5. busy SQLSTATEs and a full slot are a retryable 503 `engine_busy`; everything else passes through.
 */
const WS = { id: 'ws-1' } as never;
const USER = { id: 'user-1' } as never;
const SPACE = '00000000-0000-4000-8000-000000000050';
const FP = 'c'.repeat(64);
const PAGE = {
  id: 'page-new',
  slugId: 'slug-new',
  title: 'Created',
  icon: null,
  spaceId: SPACE,
  workspaceId: 'ws-1',
  parentPageId: null,
  deletedAt: null,
};

const build = (opts: {
  reservation?: Reservation;
  reserveThrows?: unknown;
  parent?: unknown;
  replayed?: unknown;
  canEditParent?: boolean;
  canCreateInSpace?: boolean;
  canView?: boolean;
  /** What the post-commit view check throws instead of answering. */
  viewThrows?: unknown;
  createThrows?: unknown;
  /** The post-commit `page_access` read finds a restriction on the page (#625/#1172). */
  restrictedNow?: boolean;
  /** That restriction's row: who restricted it, and whether the caller holds their own writer grant on it. */
  aclRow?: { creatorId: string | null; ownWriter: boolean };
} = {}) => {
  const calls: string[] = [];
  const spy = spyKysely((q) => {
    calls.push(`sql:${q.sql.replace(/\s+/g, ' ').trim()}`);
    return opts.restrictedNow && q.sql.includes('"page_access"') ? [{ id: 'access-1', ...opts.aclRow }] : [];
  });
  const slot = { namespaceDigest: 'n'.repeat(64), op: 'page.create' as const, keyDigest: 'k'.repeat(64) };
  const ledger = {
    reserve: jest.fn(async (_trx: unknown, _claim: unknown) => {
      calls.push(`reserve:${spy.tx.join('>')}`);
      if (opts.reserveThrows) throw opts.reserveThrows;
      return opts.reservation ?? { outcome: 'fresh' as const, slot };
    }),
    complete: jest.fn(async (_trx: unknown, s: unknown, id: string) => {
      calls.push(`complete:${id}`);
      expect(s).toBe(slot);
    }),
  };
  const pageRepo = {
    findById: jest.fn(async (ref: string, o?: { trx?: unknown }) => {
      calls.push(`findById:${ref}${o?.trx ? ':trx' : ''}`);
      if (ref === 'parent-1') return 'parent' in opts ? opts.parent : { id: 'parent-1', spaceId: SPACE, deletedAt: null };
      return 'replayed' in opts ? opts.replayed : { ...PAGE, id: ref };
    }),
  };
  const pageService = {
    create: jest.fn(async (_u: string, _w: string, _dto: unknown, trx?: unknown) => {
      calls.push(`create:${trx ? 'trx' : 'no-trx'}`);
      if (opts.createThrows) throw opts.createThrows;
      return { ...PAGE };
    }),
    parseProsemirrorContent: jest.fn(async (content: unknown, format: string) => {
      calls.push(`parse:${format}:${spy.tx.join('>')}`);
      return { type: 'doc', parsedFrom: content };
    }),
  };
  const pageAccessService = {
    validateCanEdit: jest.fn(async (page: { id: string }) => {
      calls.push(`validateCanEdit:${page.id}`);
      if (opts.canEditParent === false) throw new ForbiddenException();
      return { hasRestriction: false };
    }),
    validateCanViewWithPermissions: jest.fn(async (page: { id: string }) => {
      calls.push(`validateCanView:${page.id}:${spy.tx.join('>')}`);
      if (opts.canView === false) throw new ForbiddenException();
      if (opts.viewThrows) throw opts.viewThrows;
      return { canEdit: true, hasRestriction: false };
    }),
  };
  const spaceAbility = {
    createForUser: jest.fn(async (_u: unknown, spaceId: string) => {
      calls.push(`ability:${spaceId}`);
      const can = (a: string, s: string) => (a === 'create' && s === 'page' ? opts.canCreateInSpace !== false : true);
      return { can, cannot: (a: string, s: string) => !can(a, s) };
    }),
  };
  const auditService = {
    log: jest.fn((p: { event: string }) => {
      calls.push(`audit:${p.event}:${spy.tx.join('>')}`);
    }),
  };
  const controller = new IdempotentPageCreateController(
    spy.db,
    pageRepo as never,
    pageService as never,
    pageAccessService as never,
    spaceAbility as never,
    auditService as never,
    ledger as never,
  );
  return { controller, calls, spy, ledger, pageRepo, pageService, pageAccessService, spaceAbility, auditService, slot };
};

const body = (over: Partial<IdempotentCreatePageDto> = {}) =>
  ({
    spaceId: SPACE,
    title: 'Created',
    idempotencyKey: 'key-1',
    idempotencyNamespace: 'user:ext-1',
    fingerprint: FP,
    ...over,
  }) as IdempotentCreatePageDto;

const statusOf = async (p: Promise<unknown>): Promise<{ status: number; body: unknown }> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
  throw new Error('expected a rejection');
};

/** A bound port whose open-create settle is switched off, so specs not about the settle see the old answer. */
beforeEach(() =>
  bindCreateEffectsPort({ mode: 'remote', settleRestricted: async () => 'pending', audit: () => undefined, settleOpen: async () => undefined }),
);
afterEach(() => bindCreateEffectsPort(undefined));

describe('IdempotentCreatePageDto', () => {
  const check = async (plain: Record<string, unknown>) =>
    (await validate(plainToInstance(IdempotentCreatePageDto, plain), { whitelist: true, forbidNonWhitelisted: true })).map(
      (e) => e.property,
    );

  it('is the native CreatePageDto plus the three keyed fields (none stripped by the whitelist pipe)', async () => {
    expect(await check({ ...body(), parentPageId: 'parent-1', icon: '📄', content: '<p>x</p>', format: 'html' })).toEqual([]);
    expect(await check({ ...body(), spaceId: 'not-a-uuid' })).toEqual(['spaceId']); // inherited validation
  });

  it.each([
    ['idempotencyKey', undefined],
    ['idempotencyKey', ''],
    ['idempotencyKey', 'k'.repeat(256)],
    ['idempotencyNamespace', undefined],
    ['idempotencyNamespace', 'n'.repeat(129)],
    ['fingerprint', undefined],
    ['fingerprint', 'C'.repeat(64)],
    ['fingerprint', 'c'.repeat(63)],
    ['fingerprint', 'g'.repeat(64)],
  ])('refuses %s = %p', async (field, value) => {
    expect(await check({ ...body(), [field]: value })).toEqual([field]);
  });

  it('accepts the bounds exactly', async () => {
    expect(await check({ ...body(), idempotencyKey: 'k'.repeat(255), idempotencyNamespace: 'n'.repeat(128) })).toEqual([]);
  });

  describe('awaitPropagation, through the pipe main.ts mounts (whitelist + transform)', () => {
    const pipe = new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true });
    const run = (plain: Record<string, unknown>) =>
      pipe.transform(plain, { type: 'body', metatype: IdempotentCreatePageDto }) as Promise<IdempotentCreatePageDto>;

    it('`false` and `true` survive the whitelist; absent stays absent', async () => {
      expect((await run({ ...body(), awaitPropagation: false })).awaitPropagation).toBe(false);
      expect((await run({ ...body(), awaitPropagation: true })).awaitPropagation).toBe(true);
      expect((await run({ ...body() })).awaitPropagation).toBeUndefined();
    });

    it('anything but a boolean is a 400, never coerced', async () => {
      for (const v of ['false', 0, 'no']) {
        await expect(run({ ...body(), awaitPropagation: v })).rejects.toBeInstanceOf(HttpException);
      }
    });
  });
});

describe('the route', () => {
  it('is POST /pages/idempotent-create, 200, RemoteOnlyGuard BEFORE JwtAuthGuard (404 in native, never a session check)', () => {
    const handler = IdempotentPageCreateController.prototype.create;
    expect(Reflect.getMetadata(PATH_METADATA, IdempotentPageCreateController)).toBe('pages');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('idempotent-create');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
    expect(Reflect.getMetadata(GUARDS_METADATA, IdempotentPageCreateController)).toEqual([RemoteOnlyGuard, JwtAuthGuard]);
  });
});

describe('the native preamble, replicated', () => {
  it('under a parent: the parent must exist, be live and be in the same space (404), then validateCanEdit(parent)', async () => {
    for (const parent of [null, { id: 'parent-1', spaceId: SPACE, deletedAt: new Date() }, { id: 'parent-1', spaceId: 'other', deletedAt: null }]) {
      const t = build({ parent });
      const r = await statusOf(t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS));
      expect(r).toEqual({ status: 404, body: expect.objectContaining({ message: 'Parent page not found' }) });
      expect(t.spy.tx).toEqual([]);
      expect(t.ledger.reserve).not.toHaveBeenCalled();
      expect(t.pageAccessService.validateCanEdit).not.toHaveBeenCalled();
    }
    const ok = build();
    await ok.controller.create(body({ parentPageId: 'parent-1' }), USER, WS);
    expect(ok.calls.slice(0, 2)).toEqual(['findById:parent-1', 'validateCanEdit:parent-1']);
    expect(ok.spaceAbility.createForUser).not.toHaveBeenCalled(); // native: no space CASL on the parent path
  });

  it('under a parent the caller cannot edit: 403, no transaction, no ledger', async () => {
    const t = build({ canEditParent: false });
    await expect(t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS)).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.spy.tx).toEqual([]);
    expect(t.ledger.reserve).not.toHaveBeenCalled();
  });

  it('at the root: CASL Create Page on the requested space; refused → 403, no transaction, no ledger', async () => {
    const t = build({ canCreateInSpace: false });
    await expect(t.controller.create(body(), USER, WS)).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.spaceAbility.createForUser).toHaveBeenCalledWith(USER, SPACE);
    expect(t.spy.tx).toEqual([]);
    expect(t.ledger.reserve).not.toHaveBeenCalled();
  });
});

describe('a fresh keyed create', () => {
  it('reserve → create(trx) → complete in ONE bounded transaction; view check + audit after the commit', async () => {
    const t = build();
    const res = await t.controller.create(body(), USER, WS);
    expect(res).toEqual({ ...PAGE, permissions: { canEdit: true, hasRestriction: false }, replayed: false });
    expect(t.calls).toEqual([
      `ability:${SPACE}`,
      "sql:SET LOCAL lock_timeout = '2s'",
      "sql:SET LOCAL statement_timeout = '15s'",
      'reserve:begin',
      'create:trx',
      'complete:page-new',
      'validateCanView:page-new:begin>commit',
      'audit:page.created:begin>commit',
    ]);
    const [trx] = t.ledger.reserve.mock.calls[0];
    expect(t.pageService.create.mock.calls[0][3]).toBe(trx); // the same transaction
  });

  it('binds the key to the workspace and the fork-authenticated user; transport fields never reach PageService.create', async () => {
    const t = build();
    await t.controller.create(body({ parentPageId: 'parent-1', icon: 'i' }), USER, WS);
    expect(t.ledger.reserve.mock.calls[0][1]).toEqual({
      workspaceId: 'ws-1',
      principal: 'user:user-1',
      namespace: 'user:ext-1',
      op: 'page.create',
      key: 'key-1',
      fingerprint: FP,
    });
    const [userId, wsId, dto] = t.pageService.create.mock.calls[0];
    expect([userId, wsId]).toEqual(['user-1', 'ws-1']);
    expect(dto).toEqual({ spaceId: SPACE, title: 'Created', parentPageId: 'parent-1', icon: 'i' });

    const opted = build();
    await opted.controller.create(body({ awaitPropagation: false }), USER, WS);
    expect(opted.pageService.create.mock.calls[0][2]).toEqual({ spaceId: SPACE, title: 'Created' });
    expect(opted.ledger.reserve.mock.calls[0][1]).toMatchObject({ fingerprint: FP });
  });

  it('the audit payload is the native one', async () => {
    const t = build();
    await t.controller.create(body(), USER, WS);
    expect(t.auditService.log).toHaveBeenCalledWith({
      event: 'page.created',
      resourceType: 'page',
      resourceId: 'page-new',
      spaceId: SPACE,
      changes: { after: { title: 'Created', spaceId: SPACE } },
    });
  });

  it('parses html/markdown BEFORE the transaction and hands PageService.create canonical JSON', async () => {
    const t = build();
    await t.controller.create(body({ content: '<p>hi</p>', format: 'html' }), USER, WS);
    expect(t.calls).toContain('parse:html:'); // no transaction had begun
    expect(t.calls.indexOf('parse:html:')).toBeLessThan(t.calls.indexOf('reserve:begin'));
    expect(t.pageService.create.mock.calls[0][2]).toMatchObject({
      content: { type: 'doc', parsedFrom: '<p>hi</p>' },
      format: 'json',
    });
  });

  it('parses under the native condition only (content AND format): no content / empty content pass through untouched', async () => {
    for (const over of [{}, { content: '', format: 'html' as const }, { content: { type: 'doc' } }]) {
      const t = build();
      await t.controller.create(body(over), USER, WS);
      expect(t.pageService.parseProsemirrorContent).not.toHaveBeenCalled();
      expect(t.pageService.create.mock.calls[0][2]).toEqual({ spaceId: SPACE, title: 'Created', ...over });
    }
  });

  it('#716 no echo: a markdown/html create answers the canonical JSON it stored, never a main-thread conversion', async () => {
    const stored = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] };
    for (const format of ['markdown', 'html'] as const) {
      const t = build();
      t.pageService.create.mockImplementationOnce(async () => ({ ...PAGE, content: stored }) as never);
      const res = (await t.controller.create(body({ content: '# hi', format }), USER, WS)) as { content: unknown };
      expect(res.content).toBe(stored); // the very object stored: no serialization ran
    }
    // A replay answers the same way (the existing page's canonical JSON).
    const r = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, replayed: { ...PAGE, id: 'page-old', content: stored } });
    const replay = (await r.controller.create(body({ content: '# hi', format: 'markdown' }), USER, WS)) as { content: unknown };
    expect(replay.content).toBe(stored);
  });

  it('echoes the native body: no content on the create response, so no format conversion', async () => {
    const t = build();
    const res = await t.controller.create(body({ content: '# hi', format: 'markdown' }), USER, WS);
    expect(res).not.toHaveProperty('content');
  });

  it('a failed create rolls the reservation back with it, and the error passes through', async () => {
    const t = build({ createThrows: new NotFoundException('Parent page not found') });
    await expect(t.controller.create(body(), USER, WS)).rejects.toBeInstanceOf(NotFoundException);
    expect(t.spy.tx).toEqual(['begin', 'rollback']);
    expect(t.ledger.complete).not.toHaveBeenCalled();
    expect(t.auditService.log).not.toHaveBeenCalled();
  });
});

describe('a keyed retry', () => {
  it('same key + same body → the page it created, replayed: true; nothing re-run (no create, no complete, no audit)', async () => {
    const t = build({ reservation: { outcome: 'replay', resourceId: 'page-old' } });
    const res = await t.controller.create(body(), USER, WS);
    expect(res).toEqual({ ...PAGE, id: 'page-old', permissions: { canEdit: true, hasRestriction: false }, replayed: true });
    expect(t.calls).toContain('findById:page-old:trx');
    expect(t.pageService.create).not.toHaveBeenCalled();
    expect(t.ledger.complete).not.toHaveBeenCalled();
    expect(t.auditService.log).not.toHaveBeenCalled();
    expect(t.calls).toContain('validateCanView:page-old:begin>commit'); // still re-authorized
  });

  it('a replay the caller may no longer view is 403 — never an answer from the ledger alone', async () => {
    const t = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, canView: false });
    await expect(t.controller.create(body(), USER, WS)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a replay whose page is gone (or in another workspace) → 404 idempotency_resource_gone', async () => {
    for (const replayed of [undefined, { ...PAGE, id: 'page-old', workspaceId: 'ws-other' }]) {
      const t = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, replayed });
      const r = await statusOf(t.controller.create(body(), USER, WS));
      expect(r).toEqual({ status: 404, body: expect.objectContaining({ code: 'idempotency_resource_gone' }) });
    }
  });

  it('same key + different body → 409 idempotency_key_reused, rolled back, nothing created', async () => {
    const t = build({ reservation: { outcome: 'mismatch' } });
    const r = await statusOf(t.controller.create(body(), USER, WS));
    expect(r).toEqual({ status: 409, body: { message: expect.any(String), code: 'idempotency_key_reused' } });
    expect(t.pageService.create).not.toHaveBeenCalled();
    expect(t.spy.tx).toEqual(['begin', 'rollback']);
  });
});

describe('a busy engine', () => {
  it.each(['55P03', '40P01', '57014'])('SQLSTATE %s → 503 engine_busy', async (code) => {
    const t = build({ reserveThrows: Object.assign(new Error('busy'), { code }) });
    const r = await statusOf(t.controller.create(body(), USER, WS));
    expect(r).toEqual({ status: 503, body: { message: expect.any(String), code: 'engine_busy' } });
  });

  it('any other database error passes through unchanged', async () => {
    const err = Object.assign(new Error('unique'), { code: '23505' });
    const t = build({ reserveThrows: err });
    await expect(t.controller.create(body(), USER, WS)).rejects.toBe(err);
  });

  it('no free slot within the wait → 503 engine_busy, and the preamble never holds a slot', async () => {
    const t = build();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    (t.controller as unknown as { slots: OpSemaphore }).slots = new OpSemaphore(1, 20);
    t.ledger.reserve.mockImplementationOnce(async () => {
      await held;
      return { outcome: 'mismatch' };
    });
    const first = statusOf(t.controller.create(body(), USER, WS));
    await new Promise((r) => setTimeout(r, 5));
    const second = await statusOf(t.controller.create(body({ idempotencyKey: 'key-2' }), USER, WS));
    expect(second).toEqual({ status: 503, body: { message: expect.any(String), code: 'engine_busy' } });
    release();
    expect((await first).status).toBe(409);
  });
});

/**
 * #625/#1172: a keyed create under a restricted section. `PageService.create` (here a stub) records the restricted create
 * in the request's CLS, as `insertUnderLockedParent` does under a caller transaction; the controller settles and audits
 * after ITS commit, outside the transaction, and never answers 403 for the page it committed.
 */
describe('a keyed create under a restricted section', () => {
  const restricted = (pageId = 'page-new'): RestrictedCreate => ({
    pageId,
    spaceId: SPACE,
    workspaceId: 'ws-1',
    creatorId: 'user-1',
    row: { ...PAGE, id: pageId },
  });
  const port = (
    verdict: Propagation,
    calls: string[],
    spy: { tx: string[] },
    settleOpen: () => Promise<Propagation | undefined> = async () => 'confirmed',
  ) => {
    const p: CreateEffectsPort = {
      mode: 'remote',
      settleRestricted: jest.fn(async () => {
        calls.push(`settle:${spy.tx.join('>')}`);
        return verdict;
      }),
      audit: jest.fn((c: RestrictedCreate) => void calls.push(`audit:page.restricted:${c.pageId}:${spy.tx.join('>')}`)),
      settleOpen: jest.fn(async () => {
        calls.push(`settleOpen:${spy.tx.join('>')}`);
        return settleOpen();
      }),
    };
    bindCreateEffectsPort(p);
    return p;
  };
  afterEach(() => bindCreateEffectsPort(undefined));

  /** A fresh create whose PageService.create records a restricted create (the real one does so inside the trx). */
  const freshRestricted = (opts: Parameters<typeof build>[0] = {}) => {
    const t = build(opts);
    t.pageService.create.mockImplementation(async () => {
      t.calls.push('create:trx');
      ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, restricted());
      return { ...PAGE };
    });
    return t;
  };
  const inRequest = <T>(fn: () => Promise<T>) => ClsServiceManager.getClsService().run(fn);
  const reply = () => ({ header: jest.fn(), sent: false });

  it('settled: settle + page.restricted audit AFTER the commit, then the usual view check; Authz-Propagation: confirmed', async () => {
    const t = freshRestricted();
    const p = port('confirmed', t.calls, t.spy);
    const r = reply();
    const res = await inRequest(() => t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, r as never));
    expect(res).toEqual({ ...PAGE, permissions: { canEdit: true, hasRestriction: false }, replayed: false });
    expect(t.calls.slice(t.calls.indexOf('complete:page-new'))).toEqual([
      'complete:page-new',
      'settle:begin>commit',
      'audit:page.restricted:page-new:begin>commit',
      'validateCanView:page-new:begin>commit',
      'audit:page.created:begin>commit',
    ]);
    expect(p.audit).toHaveBeenCalledTimes(1);
    expect(p.settleOpen).not.toHaveBeenCalled();
    expect(r.header).toHaveBeenCalledWith('Authz-Propagation', 'confirmed');
  });

  it('pending: no view check (it could only refuse a page the PDP has not placed); 200 with canEdit/hasRestriction and pending', async () => {
    const t = freshRestricted({ canView: false });
    port('pending', t.calls, t.spy);
    const r = reply();
    const res = await inRequest(() => t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, r as never));
    expect(res).toEqual({ ...PAGE, permissions: { canEdit: true, hasRestriction: true }, replayed: false });
    expect(t.pageAccessService.validateCanViewWithPermissions).not.toHaveBeenCalled();
    expect(t.calls).toContain('audit:page.created:begin>commit');
    expect(t.calls).toContain('audit:page.restricted:page-new:begin>commit');
    expect(r.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
  });

  it('a create that rolls back after recording (ledger complete fails): no settle, no audit, the error passes through', async () => {
    const t = freshRestricted();
    const p = port('confirmed', t.calls, t.spy);
    t.ledger.complete.mockImplementationOnce(async () => {
      throw new NotFoundException('gone');
    });
    await expect(inRequest(() => t.controller.create(body(), USER, WS, reply() as never))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(p.settleRestricted).not.toHaveBeenCalled();
    expect(p.audit).not.toHaveBeenCalled();
  });

  it('a replay of a RESTRICTED page settles (no audit) after the commit, BEFORE its view check, which still decides', async () => {
    for (const verdict of ['confirmed', 'pending'] as const) {
      const t = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, restrictedNow: true });
      const p = port(verdict, t.calls, t.spy);
      const r = reply();
      const res = await inRequest(() => t.controller.create(body(), USER, WS, r as never));
      expect(res).toMatchObject({ id: 'page-old', replayed: true, permissions: { canEdit: true, hasRestriction: false } });
      const read = t.calls.findIndex((c) => c.startsWith('sql:select') && c.includes('"page_access"'));
      expect(read).toBeGreaterThan(t.calls.indexOf('findById:page-old:trx'));
      expect(t.calls.slice(read + 1)).toEqual(['settle:begin>commit', 'validateCanView:page-old:begin>commit']);
      expect(p.audit).not.toHaveBeenCalled(); // never on a replay
      expect(r.header).toHaveBeenCalledWith('Authz-Propagation', verdict);
    }
    // A pending replay is still refused when the view check refuses: never an answer from the ledger alone.
    const refused = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, restrictedNow: true, canView: false });
    port('pending', refused.calls, refused.spy);
    await expect(inRequest(() => refused.controller.create(body(), USER, WS, reply() as never))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  describe("the replay of the caller's OWN restricted create while the settle is pending (#1172)", () => {
    /** The page as the restricted create left it: under parent-1, in the space, by user-1, live. */
    const OWN = { ...PAGE, id: 'page-old', parentPageId: 'parent-1', creatorId: 'user-1' };
    const replayOf = (over: { page?: object; aclRow?: { creatorId: string | null; ownWriter: boolean } } = {}) =>
      build({
        reservation: { outcome: 'replay', resourceId: 'page-old' },
        restrictedNow: true,
        canView: false, // the PDP has not placed the page
        replayed: { ...OWN, ...over.page },
        aclRow: over.aclRow ?? { creatorId: 'user-1', ownWriter: true },
      });

    it('answers as the first time did: no view check, canEdit/hasRestriction, pending, replayed, no audit', async () => {
      const t = replayOf();
      const p = port('pending', t.calls, t.spy);
      const r = reply();
      const res = await inRequest(() => t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, r as never));
      expect(res).toEqual({ ...OWN, permissions: { canEdit: true, hasRestriction: true }, replayed: true });
      expect(t.pageAccessService.validateCanViewWithPermissions).not.toHaveBeenCalled();
      expect(t.pageAccessService.validateCanEdit).toHaveBeenCalled(); // the preamble still ran on the parent
      expect(r.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
      expect(p.audit).not.toHaveBeenCalled();
      expect(t.auditService.log).not.toHaveBeenCalled();
      // The grant read is the caller's own writer row on the page's own restriction.
      const read = t.calls.find((c) => c.startsWith('sql:select') && c.includes('"page_access"'))!;
      expect(read).toMatch(/"page_permissions"/);
      expect(read).toMatch(/"pp"\."role" = \$\d/);
    });

    it('settled (confirmed): the view check decides, as for any replay', async () => {
      const t = replayOf();
      port('confirmed', t.calls, t.spy);
      await expect(
        inRequest(() => t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, reply() as never)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([
      ['restricted by someone else since', { aclRow: { creatorId: 'user-2', ownWriter: true } }],
      ['the caller no longer holds their own writer grant', { aclRow: { creatorId: 'user-1', ownWriter: false } }],
      ['moved under another parent', { page: { parentPageId: 'parent-2' } }],
      ['moved to the space root', { page: { parentPageId: null } }],
      ['moved to another space', { page: { spaceId: 'space-other' } }],
      ['in the trash', { page: { deletedAt: new Date() } }],
      ['created by someone else', { page: { creatorId: 'user-2' } }],
    ])('%s: view-checked (refused here), never answered from the ledger', async (_name, over) => {
      const t = replayOf(over as never);
      port('pending', t.calls, t.spy);
      await expect(
        inRequest(() => t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, reply() as never)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('a replay of an open page settles best effort after the commit, before its view check (no restricted settle)', async () => {
    for (const verdict of ['confirmed', 'pending'] as const) {
      const t = build({ reservation: { outcome: 'replay', resourceId: 'page-old' } });
      const p = port('confirmed', t.calls, t.spy, async () => verdict);
      const r = reply();
      const res = await inRequest(() => t.controller.create(body(), USER, WS, r as never));
      expect(res).toMatchObject({ id: 'page-old', replayed: true, permissions: { canEdit: true, hasRestriction: false } });
      expect(t.calls.slice(-2)).toEqual(['settleOpen:begin>commit', 'validateCanView:page-old:begin>commit']);
      expect(p.settleRestricted).not.toHaveBeenCalled();
      expect(p.audit).not.toHaveBeenCalled();
      expect(t.auditService.log).not.toHaveBeenCalled();
      expect(r.header).toHaveBeenCalledWith('Authz-Propagation', verdict);
    }
  });

  it('a replay of a restricted page never runs the open settle', async () => {
    const t = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, restrictedNow: true });
    const p = port('confirmed', t.calls, t.spy);
    await inRequest(() => t.controller.create(body(), USER, WS, reply() as never));
    expect(p.settleRestricted).toHaveBeenCalledTimes(1);
    expect(p.settleOpen).not.toHaveBeenCalled();
  });

  it('a replay never takes a stale record from the CLS for the audit (a record only counts on a fresh create)', async () => {
    const t = build({ reservation: { outcome: 'replay', resourceId: 'page-new' }, replayed: { ...PAGE } });
    const p = port('confirmed', t.calls, t.spy);
    await inRequest(async () => {
      ClsServiceManager.getClsService().set(RESTRICTED_CREATE_CLS_KEY, restricted('page-new'));
      return t.controller.create(body(), USER, WS, reply() as never);
    });
    expect(p.audit).not.toHaveBeenCalled();
  });

  it('an open create answers only after its settle resolves: after the commit, before the view check and audit', async () => {
    const t = build();
    let resolve!: (v: Propagation) => void;
    const p = port('confirmed', t.calls, t.spy, () => new Promise((res) => (resolve = res)));
    const r = reply();
    let answered = false;
    const done = inRequest(() => t.controller.create(body(), USER, WS, r as never)).then((res) => ((answered = true), res));
    for (let i = 0; i < 20 && !resolve; i++) await new Promise((res) => setImmediate(res));
    expect(p.settleOpen).toHaveBeenCalledTimes(1);
    expect(answered).toBe(false);
    expect(t.pageAccessService.validateCanViewWithPermissions).not.toHaveBeenCalled();
    expect(r.header).not.toHaveBeenCalled();
    resolve('confirmed');
    await expect(done).resolves.toEqual({ ...PAGE, permissions: { canEdit: true, hasRestriction: false }, replayed: false });
    expect(t.calls.slice(t.calls.indexOf('complete:page-new'))).toEqual([
      'complete:page-new',
      'settleOpen:begin>commit',
      'validateCanView:page-new:begin>commit',
      'audit:page.created:begin>commit',
    ]);
    expect(p.settleRestricted).not.toHaveBeenCalled();
    expect(p.audit).not.toHaveBeenCalled();
    expect(r.header).toHaveBeenCalledWith('Authz-Propagation', 'confirmed');
  });

  it('an open create: pending → header pending, the usual answer; switched off → no header', async () => {
    const pending = build();
    port('confirmed', pending.calls, pending.spy, async () => 'pending');
    const r1 = reply();
    const res = await inRequest(() => pending.controller.create(body(), USER, WS, r1 as never));
    expect(res).toEqual({ ...PAGE, permissions: { canEdit: true, hasRestriction: false }, replayed: false });
    expect(r1.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');

    const off = build();
    port('confirmed', off.calls, off.spy, async () => undefined);
    const r2 = reply();
    await inRequest(() => off.controller.create(body(), USER, WS, r2 as never));
    expect(off.calls).toContain('settleOpen:begin>commit');
    expect(r2.header).not.toHaveBeenCalled();
  });

  it('an open create whose settle throws → pending, the committed page still answered', async () => {
    const t = build();
    port('confirmed', t.calls, t.spy, async () => {
      throw new Error('platform down');
    });
    const r = reply();
    const res = await inRequest(() => t.controller.create(body(), USER, WS, r as never));
    expect(res).toMatchObject({ id: 'page-new', replayed: false });
    expect(r.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
    expect(t.auditService.log).toHaveBeenCalledTimes(1);
  });

  describe('the relay budget header (armed at entry)', () => {
    const budgeted = () => ({
      header: jest.fn(),
      sent: false,
      elapsedTime: 1000,
      request: { headers: { 'x-ccc-relay-budget-ms': '7000' } },
    });
    /**
     * What the settle may still use: 7000 − the 1000 already spent − the view check reserve, read a few ms later. The
     * lower bound leaves a loaded runner 500 ms and still refuses the spent time or the reserve counted twice.
     */
    const expectBudget = (arg: unknown) => {
      const want = 7000 - 1000 - viewCheckReserveMs();
      expect(typeof arg).toBe('number');
      expect(arg as number).toBeLessThanOrEqual(want);
      expect(arg as number).toBeGreaterThan(want - 500);
    };

    it('a fresh open create: its settle gets what is left, less the view check reserve', async () => {
      const t = build();
      const p = port('confirmed', t.calls, t.spy);
      await inRequest(() => t.controller.create(body(), USER, WS, budgeted() as never));
      expect(p.settleOpen).toHaveBeenCalledTimes(1);
      expectBudget((p.settleOpen as jest.Mock).mock.calls[0][0]);
    });

    it('a fresh restricted create: its settle gets the same (through finishRestrictedCreate)', async () => {
      const t = freshRestricted();
      const p = port('pending', t.calls, t.spy);
      const res = await inRequest(() => t.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, budgeted() as never));
      expect(res).toMatchObject({ permissions: { canEdit: true, hasRestriction: true }, replayed: false });
      expectBudget((p.settleRestricted as jest.Mock).mock.calls[0][0]);
    });

    it('both replays settle unbudgeted (a cut-short replay would be view-checked before the PDP placed the page)', async () => {
      const open = build({ reservation: { outcome: 'replay', resourceId: 'page-old' } });
      const p1 = port('confirmed', open.calls, open.spy);
      await inRequest(() => open.controller.create(body(), USER, WS, budgeted() as never));
      expect((p1.settleOpen as jest.Mock).mock.calls).toEqual([[undefined]]);

      const restrictedReplay = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, restrictedNow: true });
      const p2 = port('confirmed', restrictedReplay.calls, restrictedReplay.spy);
      await inRequest(() => restrictedReplay.controller.create(body(), USER, WS, budgeted() as never));
      expect((p2.settleRestricted as jest.Mock).mock.calls).toEqual([[undefined]]);
    });

    it('no header: no budget for either fresh create', async () => {
      const open = build();
      const p1 = port('confirmed', open.calls, open.spy);
      await inRequest(() => open.controller.create(body(), USER, WS, reply() as never));
      expect((p1.settleOpen as jest.Mock).mock.calls).toEqual([[undefined]]);
      const fresh = freshRestricted();
      const p2 = port('confirmed', fresh.calls, fresh.spy);
      await inRequest(() => fresh.controller.create(body({ parentPageId: 'parent-1' }), USER, WS, reply() as never));
      expect((p2.settleRestricted as jest.Mock).mock.calls).toEqual([[undefined]]);
    });
  });

  describe('awaitPropagation: false (a caller that never reads the page right away)', () => {
    it('an open create and the replay of an open page skip the settle and answer no Authz-Propagation', async () => {
      for (const reservation of [undefined, { outcome: 'replay' as const, resourceId: 'page-old' }]) {
        const t = build({ reservation });
        const p = port('confirmed', t.calls, t.spy);
        const r = reply();
        const res = await inRequest(() => t.controller.create(body({ awaitPropagation: false }), USER, WS, r as never));
        expect(res).toMatchObject({ permissions: { canEdit: true, hasRestriction: false }, replayed: !!reservation });
        expect(p.settleOpen).not.toHaveBeenCalled();
        expect(p.settleRestricted).not.toHaveBeenCalled();
        expect(r.header).not.toHaveBeenCalled();
      }
    });

    it('absent or true still settles', async () => {
      for (const awaitPropagation of [undefined, true]) {
        const t = build();
        const p = port('confirmed', t.calls, t.spy);
        const r = reply();
        await inRequest(() => t.controller.create(body({ awaitPropagation }), USER, WS, r as never));
        expect(p.settleOpen).toHaveBeenCalledTimes(1);
        expect(r.header).toHaveBeenCalledWith('Authz-Propagation', 'confirmed');
      }
    });

    it('a restricted create, or the replay of a restricted page, settles anyway', async () => {
      const fresh = freshRestricted();
      const p1 = port('confirmed', fresh.calls, fresh.spy);
      const r1 = reply();
      await inRequest(() => fresh.controller.create(body({ parentPageId: 'parent-1', awaitPropagation: false }), USER, WS, r1 as never));
      expect(p1.settleRestricted).toHaveBeenCalledTimes(1);
      expect(p1.audit).toHaveBeenCalledTimes(1);
      expect(r1.header).toHaveBeenCalledWith('Authz-Propagation', 'confirmed');

      const replay = build({ reservation: { outcome: 'replay', resourceId: 'page-old' }, restrictedNow: true });
      const p2 = port('confirmed', replay.calls, replay.spy);
      const r2 = reply();
      await inRequest(() => replay.controller.create(body({ awaitPropagation: false }), USER, WS, r2 as never));
      expect(p2.settleRestricted).toHaveBeenCalledTimes(1);
      expect(p2.settleOpen).not.toHaveBeenCalled();
      expect(r2.header).toHaveBeenCalledWith('Authz-Propagation', 'confirmed');
    });
  });

  it('a failed create never settles', async () => {
    const t = build({ createThrows: new NotFoundException('Parent page not found') });
    const p = port('confirmed', t.calls, t.spy);
    await expect(inRequest(() => t.controller.create(body(), USER, WS, reply() as never))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(p.settleOpen).not.toHaveBeenCalled();
  });
});

/**
 * A view check the PDP could not answer (`authzUnavailable`, the 503 `PdpPagePermissionRepo` throws when
 * `tryCheckBulk` reports `null`) after a FRESH create committed: the page exists, so the answer is the committed row
 * with the pending permissions and `Authz-Propagation: pending`, audited, never the "nothing changed" 503. A replay
 * changed nothing: its 503 stands. Real client and Postgres: idempotent-page-create.pg.spec.ts.
 */
describe('a view check the PDP cannot answer after the commit', () => {
  const inRequest = <T>(fn: () => Promise<T>) => ClsServiceManager.getClsService().run(fn);
  const reply = () => ({ header: jest.fn(), sent: false });
  const settles = (settleOpen: Propagation | undefined, settleRestricted: Propagation = 'confirmed') =>
    bindCreateEffectsPort({
      mode: 'remote',
      settleRestricted: async () => settleRestricted,
      audit: () => undefined,
      settleOpen: async () => settleOpen,
    });
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());
  const lines = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('CREATE_VIEW_UNDECIDED'));

  it('fresh: 200 with the pending permissions, Authz-Propagation: pending over a confirmed settle, audited, logged', async () => {
    settles('confirmed');
    const t = build({ viewThrows: authzUnavailable() });
    const r = reply();
    const res = await inRequest(() => t.controller.create(body(), USER, WS, r as never));
    expect(res).toEqual({ ...PAGE, permissions: { canEdit: true, hasRestriction: true }, replayed: false });
    expect(r.header.mock.calls).toEqual([
      ['Authz-Propagation', 'confirmed'],
      ['Authz-Propagation', 'pending'],
    ]);
    expect(t.calls.slice(t.calls.indexOf('complete:page-new'))).toEqual([
      'complete:page-new',
      'validateCanView:page-new:begin>commit',
      'audit:page.created:begin>commit',
    ]);
    expect(lines()).toEqual([expect.stringMatching(/^CREATE_VIEW_UNDECIDED_ANSWERED_PENDING route=keyed pageId=page-new: /)]);
  });

  it('fresh with no settle header (awaitPropagation: false): the header is pending, not absent', async () => {
    settles('confirmed');
    const t = build({ viewThrows: authzUnavailable() });
    const r = reply();
    const res = await inRequest(() => t.controller.create(body({ awaitPropagation: false }), USER, WS, r as never));
    expect(res).toMatchObject({ permissions: { canEdit: true, hasRestriction: true }, replayed: false });
    expect(r.header.mock.calls).toEqual([['Authz-Propagation', 'pending']]);
  });

  it('a coded 503 is undecided too (any 503 there follows the commit)', async () => {
    settles(undefined);
    const t = build({ viewThrows: new ServiceUnavailableException({ message: 'busy', code: 'engine_busy' }) });
    const res = await inRequest(() => t.controller.create(body(), USER, WS, reply() as never));
    expect(res).toMatchObject({ permissions: { canEdit: true, hasRestriction: true } });
    expect(t.auditService.log).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an open page', false],
    ['a restricted page the settle confirmed (not the own-pending replay)', true],
  ])('replay of %s: the 503 passes through unchanged, no audit, no pending header', async (_name, restrictedNow) => {
    settles('confirmed');
    const err = authzUnavailable();
    const t = build({
      reservation: { outcome: 'replay', resourceId: 'page-old' },
      viewThrows: err,
      restrictedNow,
      aclRow: { creatorId: 'user-1', ownWriter: true },
    });
    const r = reply();
    await expect(inRequest(() => t.controller.create(body(), USER, WS, r as never))).rejects.toBe(err);
    expect(t.auditService.log).not.toHaveBeenCalled();
    expect(r.header).not.toHaveBeenCalledWith('Authz-Propagation', 'pending');
    expect(lines()).toEqual([]);
  });

  it('fresh + a 403 view check: still the 403 (a real deny is never answered pending), no audit', async () => {
    settles('confirmed');
    const t = build({ canView: false });
    await expect(inRequest(() => t.controller.create(body(), USER, WS, reply() as never))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(t.auditService.log).not.toHaveBeenCalled();
    expect(lines()).toEqual([]);
  });

  it('fresh + any other error in the view check passes through', async () => {
    settles(undefined);
    const err = new Error('boom');
    const t = build({ viewThrows: err });
    await expect(inRequest(() => t.controller.create(body(), USER, WS, reply() as never))).rejects.toBe(err);
  });
});
