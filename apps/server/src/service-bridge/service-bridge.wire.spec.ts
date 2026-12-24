import { Controller, Get, Logger, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { TransformHttpResponseInterceptor } from '../common/interceptors/http-response.interceptor';
import { RemoteOnlyGuard } from '../authz/mode/remote-only.guard';
import { RetryAfterFilter } from '../authz/request-controls/retry-after.filter';
import { attachServiceCredential, RATE_PRINCIPAL_HEADER, rateLimitsFor, ServiceAuthGuard } from './service-auth.guard';
import { ServiceScope } from './service-scope';
import { ServiceWorkspaceController } from './service-workspace.controller';
import { ServiceContentController } from './service-content.controller';
import { AuthzChangeController } from './authz-change.controller';
import { WorkspaceResolver } from './workspace-resolver';
import { ServiceWorkspaceService } from './service-workspace.service';
import { ServiceContentService } from './service-content.service';
import { ServiceSearchService } from './service-search.service';
import { AuthzChangeFeedService } from './authz-change-feed.service';
import { AuthzSnapshotService } from './authz-snapshot.service';
import { PageAuthzStateService } from './page-authz-state.service';
import { ServiceSpaceController } from './service-space.controller';
import { ServiceAttachmentController } from './service-attachment.controller';
import { ServiceAttachmentService } from './service-attachment.service';
import { ServiceSpaceService } from './service-space.service';
import { ServicePageController } from './service-page.controller';
import { ServicePageLifecycleService } from './service-page-lifecycle.service';
import { ServicePageImportService } from './service-page-import.service';
import { spyKysely, SpyQuery } from './kysely-spy.testkit';
import { requestQueue } from '../editor-compat/content-parse/content-parse.service';
import { allowAllCeiling } from './space-grant-ceiling.testkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SnapshotOutcome } from '../authz/page-write/conditional-page.controller';

/**
 * CCC service-bridge — NOT upstream Docmost code. Wire-level proof for #181.
 *
 * The metadata assertion in service-scope-coverage.spec.ts proves every handler DECLARES @SkipTransform();
 * this spec proves the declaration actually defeats the upstream global TransformHttpResponseInterceptor
 * through the real Nest/Fastify pipeline (global prefix + interceptor mounted exactly as main.ts does), so
 * the bodies on the wire are the bare shapes service-bridge.openapi.json declares. The undecorated fixture
 * route is the negative control: it MUST come back wrapped, proving the interceptor is live in this app
 * (the test cannot pass vacuously). Guards are overridden: authorization is covered elsewhere; the subject
 * here is response shape only.
 */
const WS = '01a05517-809b-752b-a0d3-aecc8e7369b4';
const PAGE = '11111111-1111-1111-1111-111111111111';

@Controller('fixture')
class FixtureController {
  @Get('wrapped') // deliberately NO @SkipTransform(): the negative control
  wrapped() {
    return { ok: true };
  }
}

describe('service-bridge wire shape through the real response pipeline', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        ServiceWorkspaceController,
        ServiceContentController,
        ServiceAttachmentController,
        AuthzChangeController,
        FixtureController,
      ],
      providers: [
        { provide: WorkspaceResolver, useValue: { resolveDefaultWorkspaceId: async () => WS } },
        { provide: ServiceWorkspaceService, useValue: { getSettings: async () => ({ name: 'CCC', defaultPageEditMode: 'read' }) } },
        { provide: ServiceContentService, useValue: { listSpacesByIds: async () => ({ items: [] }) } },
        { provide: ServiceSearchService, useValue: { searchContent: async () => ({ items: [] }) } },
        {
          provide: ServiceAttachmentService,
          useValue: {
            resolvePage: async (attachmentId: string) => ({ attachmentId, pageId: PAGE, spaceId: null }),
            listByPage: async () => ({ items: [] }),
          },
        },
        { provide: AuthzChangeFeedService, useValue: {} },
        { provide: AuthzSnapshotService, useValue: { getSnapshot: async () => ({ events: [], nextCursor: null, baseline: '7.0' }) } },
        { provide: PageAuthzStateService, useValue: { read: async () => ({ pages: [], nextAfter: null }) } },
      ],
    })
      .overrideGuard(RemoteOnlyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ServiceAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api'); // main.ts
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector))); // main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => await app?.close());

  it('negative control: an undecorated handler IS wrapped (the interceptor is live in this app)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/fixture/wrapped' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { ok: true }, success: true, status: 200 });
  });

  it('GET /api/service/workspace/default answers exactly { workspaceId } as application/json', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/service/workspace/default' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.json()).toEqual({ workspaceId: WS });
  });

  it('GET /api/service/authz/snapshot answers the bare AuthzSnapshotResponse', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/service/authz/snapshot?limit=1' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ events: [], nextCursor: null, baseline: '7.0' });
  });

  it('POST /api/service/authz/pages/state answers the bare PageAuthzStateResponse with a 200 (#545)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/service/authz/pages/state', payload: { pageIds: [PAGE] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pages: [], nextAfter: null });
  });

  it('POST /api/service/content/spaces/list answers the bare { items } list', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/service/content/spaces/list',
      payload: { ids: [PAGE], limit: 10 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
  });

  it('POST /api/service/content/search answers the bare { items } list', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/service/content/search',
      payload: { userId: WS, query: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
  });

  // #215: the attachment reads skip the envelope too (the coverage spec only pins that they declare it).
  it('GET /api/service/attachments/:id/page answers the bare { attachmentId, pageId, spaceId }', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/service/attachments/${PAGE}/page` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ attachmentId: PAGE, pageId: PAGE, spaceId: null });
  });

  it('GET /api/service/attachments/by-page/:pageId answers the bare { items } list', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/service/attachments/by-page/${PAGE}?limit=5` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
  });
});

/**
 * #486 — the member-mutation refusals through the real pipeline: the REAL ServiceSpaceService (over the Kysely
 * spy) behind the real controller, with the global ValidationPipe mounted exactly as main.ts does. The platform
 * maps these by status + body, so the wire shape is the contract: a self-raise is a 403 whose body carries
 * `code: 'self_grant'` (the platform's STATUS_BOUND_CODES key), the last-admin guard a 409, and a re-role without
 * its actor a 400 that never reaches the service.
 */
describe('service-bridge member mutation refusals on the wire (#486)', () => {
  const SPACE = '22222222-2222-4222-8222-222222222222';
  const MEMBER = '33333333-3333-4333-8333-333333333333';
  let app: NestFastifyApplication;
  let calls: SpyQuery[];
  // The member row the spy returns: owned by the actor `ext-me` and the space's sole admin.
  let memberRow: { userId: string | null; groupId: string | null; role: string };

  beforeAll(async () => {
    const spy = spyKysely((query) => {
      const s = query.sql.toLowerCase();
      if (s.includes('for no key update')) return [{ id: SPACE, deletedAt: null }];
      if (s.includes('from spaces s')) {
        return [{ id: SPACE, name: 'S', slug: 's', description: null, visibility: 'private', createdAt: new Date(),
                  deletedAt: null, memberCount: '1' }];
      }
      if (s.includes('from space_members') && s.includes('for update')) return [{ id: MEMBER, ...memberRow }];
      if (s.includes('count(*)::int as n')) return [{ n: 0 }];
      return [];
    });
    calls = spy.calls;
    const bridge = {
      provisionShadowUser: async ({ externalId }: { externalId: string }) => ({ userId: `u-${externalId}`, workspaceId: WS }),
      findShadowUserId: async (externalId: string) => `u-${externalId}`,
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ServiceSpaceController],
      providers: [
        {
          provide: ServiceSpaceService,
          useValue: new ServiceSpaceService(spy.db, { resolveDefaultWorkspaceId: async () => WS } as any, bridge as any, undefined, allowAllCeiling()),
        },
      ],
    })
      .overrideGuard(RemoteOnlyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ServiceAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api'); // main.ts
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true })); // main.ts
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector))); // main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => await app?.close());
  beforeEach(() => {
    calls.length = 0;
    memberRow = { userId: 'u-ext-me', groupId: null, role: 'reader' };
  });

  const selfGrantBody = {
    code: 'self_grant',
    message: expect.stringContaining('another administrator must do this'),
  };

  it('PATCH raising your own membership answers 403 with code self_grant', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/service/spaces/${SPACE}/members/${MEMBER}`,
      payload: { role: 'admin', actorExternalId: 'ext-me' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(selfGrantBody);
  });

  it('POST adding yourself answers 403 with code self_grant', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/service/spaces/${SPACE}/members`,
      payload: { externalId: 'ext-me', role: 'writer', addedByExternalId: 'ext-me' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(selfGrantBody);
  });

  it('PATCH demoting the sole admin answers 409 (the platform maps it to `conflict`)', async () => {
    memberRow = { userId: 'u-ext-other', groupId: null, role: 'admin' };
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/service/spaces/${SPACE}/members/${MEMBER}`,
      payload: { role: 'reader', actorExternalId: 'ext-me' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/at least one admin/);
  });

  it('PATCH without actorExternalId is a 400 that never reaches the service', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/service/spaces/${SPACE}/members/${MEMBER}`,
      payload: { role: 'admin' },
    });
    expect(res.statusCode).toBe(400);
    expect(calls).toEqual([]);
  });
});

/**
 * #616 Stage 2 — the versioned member / space writes and the member preview through the real pipeline (global
 * ValidationPipe exactly as main.ts mounts it, which strips unknown keys and would silently drop an undeclared
 * `expectedVersion`): a stale version is a 412 whose body carries `code: 'precondition_failed'` (the platform maps
 * it by code), the optional DELETE / archive body is parsed and validated, a body-less archive / removal is the
 * unguarded request, and the preview answers its bare body with a 200 and writes nothing.
 */
describe('service-bridge versioned writes + member preview on the wire (#616)', () => {
  const SPACE = '22222222-2222-4222-8222-222222222222';
  const MEMBER = '33333333-3333-4333-8333-333333333333';
  let app: NestFastifyApplication;
  let calls: SpyQuery[];
  const STALE = 'f'.repeat(64);

  beforeAll(async () => {
    const spy = spyKysely((query) => {
      const s = query.sql.toLowerCase();
      if (s.includes('for no key update')) return [{ id: SPACE, deletedAt: null }];
      if (s.includes('from space_members') && s.includes('for update')) {
        return [{ id: MEMBER, userId: 'u-ext-other', groupId: null, role: 'writer', deletedAt: null }];
      }
      if (s.includes('update spaces set')) return [{ id: SPACE, deletedAt: new Date() }];
      if (s.includes('select 1 from spaces')) return [{}];
      if (s.includes('select id, user_id, group_id, role, created_at')) {
        return [{ id: MEMBER, userId: 'u-1', groupId: null, role: 'reader', createdAt: new Date('2026-01-01T00:00:00.000Z') }];
      }
      return [];
    });
    calls = spy.calls;
    const bridge = {
      provisionShadowUser: async () => {
        throw new Error('a preview must never provision');
      },
      // `ext-new` has never been provisioned: the preview must report it, never create it.
      findShadowUserId: async (externalId: string) => (externalId === 'ext-new' ? null : `u-${externalId}`),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ServiceSpaceController],
      providers: [
        {
          provide: ServiceSpaceService,
          useValue: new ServiceSpaceService(spy.db, { resolveDefaultWorkspaceId: async () => WS } as any, bridge as any, undefined, allowAllCeiling()),
        },
      ],
    })
      .overrideGuard(RemoteOnlyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ServiceAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api'); // main.ts
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true })); // main.ts
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector))); // main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => await app?.close());
  beforeEach(() => {
    calls.length = 0;
  });

  const VERSION = expect.stringMatching(/^[0-9a-f]{64}$/);
  const wrote = () => calls.some((c) => /^\s*(update|delete|insert)/i.test(c.sql));

  it('contract 1: GET members answers the bare { items } of RawSpaceMember (paged or not)', async () => {
    const item = { memberId: MEMBER, userId: 'u-1', groupId: null, role: 'reader', createdAt: '2026-01-01T00:00:00.000Z', version: VERSION };
    for (const url of [`/api/service/spaces/${SPACE}/members`, `/api/service/spaces/${SPACE}/members?limit=10`]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [item] });
    }
  });

  it('PATCH member with a stale expectedVersion answers 412 precondition_failed and writes nothing', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/service/spaces/${SPACE}/members/${MEMBER}`,
      payload: { role: 'reader', actorExternalId: 'ext-me', expectedVersion: STALE },
    });
    expect(res.statusCode).toBe(412);
    expect(res.json()).toEqual({ code: 'precondition_failed', message: expect.any(String) });
    expect(wrote()).toBe(false);
  });

  it('PATCH member with "*" (exists) applies and answers { ok, version }', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/service/spaces/${SPACE}/members/${MEMBER}`,
      payload: { role: 'reader', actorExternalId: 'ext-me', expectedVersion: '*' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: VERSION });
  });

  it('DELETE member parses its optional JSON body: a stale version is a 412, and no body at all is the old request', async () => {
    const stale = await app.inject({
      method: 'DELETE',
      url: `/api/service/spaces/${SPACE}/members/${MEMBER}`,
      payload: { expectedVersion: STALE },
    });
    expect(stale.statusCode).toBe(412);
    expect(wrote()).toBe(false);
    const bare = await app.inject({ method: 'DELETE', url: `/api/service/spaces/${SPACE}/members/${MEMBER}` });
    expect(bare.statusCode).toBe(200);
    expect(bare.json()).toEqual({ ok: true });
  });

  it('an over-long expectedVersion is a 400 (validated, never stripped)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/service/spaces/${SPACE}/archive`,
      payload: { expectedVersion: 'x'.repeat(129) },
    });
    expect(res.statusCode).toBe(400);
  });

  it('POST archive without a body answers { ok, version } (the pre-#616 request, a new field in the answer)', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/service/spaces/${SPACE}/archive` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: VERSION });
  });

  it('POST members/preview answers the bare preview with a 200, provisions nobody and writes nothing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/service/spaces/${SPACE}/members/preview`,
      payload: { action: 'add', externalId: 'ext-new', role: 'writer', addedByExternalId: 'ext-me' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      outcome: 'would_apply',
      version: null,
      effect: { roleBefore: null, roleAfter: 'writer', provisionsAccount: true },
    });
    expect(wrote()).toBe(false);
  });

  it('POST members/preview without a field its action requires is a 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/service/spaces/${SPACE}/members/preview`,
      payload: { action: 'update', role: 'reader', actorExternalId: 'ext-me' },
    });
    expect(res.statusCode).toBe(400);
  });
});

/**
 * #616 Stage 3 — the keyed space create through the real pipeline: the global ValidationPipe (which would silently
 * strip an undeclared key field) keeps the three keyed fields and refuses a partial key before the service runs; the
 * body is the bare create shape plus `replayed`; the ledger sees the credential the guard admitted; a mismatch is a
 * 409 whose body carries `code: 'idempotency_key_reused'` (the platform maps it by code); unkeyed carries no `replayed`.
 */
describe('service-bridge keyed space create on the wire (#616)', () => {
  const FP = 'c'.repeat(64);
  const KEYED = { name: 'Eng', creatorExternalId: 'ext-me', idempotencyKey: 'k-1', idempotencyNamespace: 'user:ext-me', fingerprint: FP };
  let app: NestFastifyApplication;
  let calls: SpyQuery[];
  let reservation: unknown;
  const reserve = jest.fn(async (_trx: unknown, _claim: unknown) => reservation);

  beforeAll(async () => {
    const spy = spyKysely((query) => {
      const s = query.sql.toLowerCase();
      if (s.includes('insert into spaces')) return [{ id: 'sp-new', slug: 'eng', name: 'Eng' }];
      if (s.includes('select id, slug, name from spaces')) return [{ id: 'sp-old', slug: 'eng', name: 'Eng' }];
      return [];
    });
    calls = spy.calls;
    const bridge = { provisionShadowUser: async ({ externalId }: { externalId: string }) => ({ userId: `u-${externalId}`, workspaceId: WS }) };
    const ledger = { reserve, complete: async () => undefined };
    const moduleRef = await Test.createTestingModule({
      controllers: [ServiceSpaceController],
      providers: [
        {
          provide: ServiceSpaceService,
          useValue: new ServiceSpaceService(spy.db, { resolveDefaultWorkspaceId: async () => WS } as any, bridge as any, ledger as any, allowAllCeiling()),
        },
      ],
    })
      .overrideGuard(RemoteOnlyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ServiceAuthGuard) // stands in for the real guard: admits, recording its credential as it does
      .useValue({ canActivate: (ctx: any) => (attachServiceCredential(ctx.switchToHttp().getRequest(), 'shared'), true) })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api'); // main.ts
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true })); // main.ts
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector))); // main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => await app?.close());
  beforeEach(() => {
    calls.length = 0;
    reserve.mockClear();
  });

  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/service/spaces', payload });

  it('a fresh keyed create answers the bare body with replayed:false; the ledger got the key bound to the credential', async () => {
    reservation = { outcome: 'fresh', slot: {} };
    const res = await post(KEYED);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'sp-new', slug: 'eng', name: 'Eng', replayed: false });
    expect(reserve.mock.calls[0][1]).toEqual({
      workspaceId: WS,
      principal: 'service:shared/user:u-ext-me',
      namespace: 'user:ext-me',
      op: 'space.create',
      key: 'k-1',
      fingerprint: FP,
    });
  });

  it('a replay answers the space the key created with replayed:true and inserts nothing', async () => {
    reservation = { outcome: 'replay', resourceId: 'sp-old' };
    const res = await post(KEYED);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'sp-old', slug: 'eng', name: 'Eng', replayed: true });
    expect(calls.some((c) => c.sql.toLowerCase().includes('insert into'))).toBe(false);
  });

  it('a mismatch is a 409 whose body carries code idempotency_key_reused', async () => {
    reservation = { outcome: 'mismatch' };
    const res = await post(KEYED);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('a partial key is a 400 that never reaches the service', async () => {
    const { fingerprint: _fp, ...partial } = KEYED;
    const res = await post(partial);
    expect(res.statusCode).toBe(400);
    expect(calls).toEqual([]);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('unkeyed answers the pre-#616 body (no replayed) and never touches the ledger', async () => {
    const res = await post({ name: 'Eng', creatorExternalId: 'ext-me' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'sp-new', slug: 'eng', name: 'Eng' });
    expect(reserve).not.toHaveBeenCalled();
  });
});

/**
 * #616 Stage 5 — the page-import helpers through the real pipeline (global ValidationPipe exactly as main.ts mounts
 * it, so the NESTED item validation is the one that runs in production): bare `{ results }` / `{ matches }` bodies,
 * per-item codes, content and titles never echoed, and a malformed batch is a 400 that never reaches the parser.
 */
describe('service-bridge page-import helpers on the wire (#616)', () => {
  const SPACE = '22222222-2222-4222-8222-222222222222';
  let app: NestFastifyApplication;
  let calls: SpyQuery[];
  const parsed: string[] = [];
  /** #642: the converter turn each parse would take. */
  const turns: string[] = [];

  beforeAll(async () => {
    const spy = spyKysely((query) =>
      /select id, title from pages/i.test(query.sql)
        ? [{ id: 'p-1', title: 'Secret plan' }, { id: 'p-2', title: 'Secret plan (2)' }, { id: 'p-3', title: 'Other' }]
        : [],
    );
    calls = spy.calls;
    const parser = {
      parse: async (content: string) => {
        parsed.push(content);
        turns.push(requestQueue().principal);
        if (content.includes('BROKEN')) throw new Error(`cannot parse: ${content}`);
        return {};
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ServicePageController],
      providers: [
        { provide: ServiceContentService, useValue: {} },
        { provide: ServicePageLifecycleService, useValue: {} },
        {
          provide: ServicePageImportService,
          useValue: new ServicePageImportService(spy.db, { resolveDefaultWorkspaceId: async () => WS } as any, parser as any),
        },
      ],
    })
      .overrideGuard(RemoteOnlyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ServiceAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api'); // main.ts
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true })); // main.ts
    app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector))); // main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => await app?.close());
  beforeEach(() => {
    calls.length = 0;
    parsed.length = 0;
    turns.length = 0;
  });

  it("#642 POST validate-content with actorUserId converts on that user's turn; without one, on the shared background turn", async () => {
    const actorUserId = '33333333-3333-4333-8333-333333333333';
    const items = [
      { format: 'markdown', content: '# a' },
      { format: 'html', content: '<p>b</p>' },
    ];
    const named = await app.inject({ method: 'POST', url: '/api/service/pages/validate-content', payload: { items, actorUserId } });
    expect(named.statusCode).toBe(200);
    expect(turns).toEqual([`user:${actorUserId}`, `user:${actorUserId}`]);
    turns.length = 0;
    const bare = await app.inject({ method: 'POST', url: '/api/service/pages/validate-content', payload: { items } });
    expect(bare.statusCode).toBe(200);
    expect(turns).toEqual(['background', 'background']);
  });

  it('POST validate-content answers the bare { results } with per-item codes and never echoes content', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/service/pages/validate-content',
      payload: {
        items: [
          { format: 'markdown', content: '# ok' },
          { format: 'html', content: '<p>BROKEN secret</p>' },
          { format: 'html', content: '  ' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      results: [
        { idx: 0, ok: true },
        { idx: 1, ok: false, code: 'invalid_content' },
        { idx: 2, ok: false, code: 'empty_content' },
      ],
    });
    expect(res.body).not.toMatch(/secret|BROKEN|cannot parse/);
  });

  it.each([
    ['no items', {}],
    ['an empty batch', { items: [] }],
    ['51 items', { items: Array.from({ length: 51 }, () => ({ format: 'html', content: 'x' })) }],
    ['a json item', { items: [{ format: 'json', content: '{}' }] }],
    ['an item without content', { items: [{ format: 'html' }] }],
    ['an actorUserId that is not a uuid (#642)', { items: [{ format: 'html', content: 'x' }], actorUserId: 'user:1' }],
  ])('POST validate-content with %s is a 400 that parses nothing', async (_what, payload) => {
    const res = await app.inject({ method: 'POST', url: '/api/service/pages/validate-content', payload });
    expect(res.statusCode).toBe(400);
    expect(parsed).toEqual([]);
  });

  it('POST title-candidates answers the bare { matches }: ids, indices and suffixes — never a title', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/service/pages/title-candidates',
      payload: { spaceId: SPACE, parentPageId: null, titles: ['Secret plan', 'Nope'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      matches: [
        { titleIdx: 0, pageId: 'p-1', suffix: null },
        { titleIdx: 0, pageId: 'p-2', suffix: 2 },
      ],
    });
    expect(res.body).not.toMatch(/Secret|Other/);
  });

  it('POST title-candidates with a bad parent id or an over-long title is a 400 that reads nothing', async () => {
    for (const payload of [
      { spaceId: SPACE, parentPageId: 'nope', titles: ['A'] },
      { spaceId: SPACE, titles: ['t'.repeat(256)] },
      { spaceId: 'nope', titles: ['A'] },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/service/pages/title-candidates', payload });
      expect(res.statusCode).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});

/**
 * wiki-v2 #521: the `snapshot` that the relayed `POST /api/pages/conditional-update` answers to `snapshotBefore` (inside
 * the upstream envelope, at `data.snapshot`) is the integrator's undo handle. Its declared schema
 * (`ConditionalUpdateSnapshot`) is tied to the fork type the route returns: a key or a status added or dropped on
 * either side fails here (the `satisfies` maps refuse a missing or an extra key at compile time).
 */
describe('conditional-update snapshot reply: declared schema = the fork type (#521)', () => {
  const SPEC = JSON.parse(
    readFileSync(join(__dirname, '../../../../docs/integrations/authorization/service-bridge.openapi.json'), 'utf8'),
  );
  const schema = SPEC.components.schemas.ConditionalUpdateSnapshot;
  const KEYS = { status: true, historyId: true } satisfies Record<keyof SnapshotOutcome, true>;
  const STATUSES = { saved: true, unchanged: true } satisfies Record<SnapshotOutcome['status'], true>;

  it('declares exactly the fork keys, all required, closed', () => {
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(KEYS).sort());
    expect([...schema.required].sort()).toEqual(Object.keys(KEYS).sort());
    expect(schema.additionalProperties).toBe(false);
  });

  it('status is exactly the fork union; historyId is a nullable uuid', () => {
    expect(schema.properties.status).toMatchObject({ type: 'string' });
    expect([...schema.properties.status.enum].sort()).toEqual(Object.keys(STATUSES).sort());
    expect(schema.properties.historyId).toMatchObject({ type: ['string', 'null'], format: 'uuid' });
  });
});

/**
 * The rate limit through the real pipeline: the REAL ServiceAuthGuard (every block above stands one in) with the
 * `APP_FILTER` AuthzModule registers. What an integrator reads is the status, the body's `code` and `Retry-After`.
 */
describe('service-bridge rate limit on the wire', () => {
  const SECRET = 'wire-service-secret-0123456789';
  let app: NestFastifyApplication;
  let saved: string | undefined;

  beforeAll(async () => {
    saved = process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SECRET;
    const moduleRef = await Test.createTestingModule({
      controllers: [ServicePageController],
      providers: [
        { provide: ServiceContentService, useValue: {} },
        { provide: ServicePageLifecycleService, useValue: {} },
        { provide: ServicePageImportService, useValue: { titleCandidates: async () => ({ matches: [] }) } },
        { provide: APP_FILTER, useClass: RetryAfterFilter },
      ],
    })
      .overrideGuard(RemoteOnlyGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api'); // main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    if (saved === undefined) delete process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
    else process.env.PLATFORM_AUTHZ_SERVICE_SECRET = saved;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('the attributed call past its bucket answers 429 rate_limited with Retry-After', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(performance, 'now').mockReturnValue(performance.now()); // a stopped clock: no refill mid-run
    const call = () =>
      app.inject({
        method: 'POST',
        url: '/api/service/pages/title-candidates',
        headers: { 'x-authz-service-secret': SECRET, [RATE_PRINCIPAL_HEADER]: `user:${PAGE}` },
        payload: { spaceId: WS, titles: ['A'] },
      });
    const limit = rateLimitsFor(ServiceScope.PagesImportRead).principal;
    const admitted: number[] = [];
    for (let i = 0; i < limit; i++) admitted.push((await call()).statusCode);
    expect(admitted).toEqual(Array(limit).fill(200));

    const res = await call();
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ message: 'service rate limit exceeded', code: 'rate_limited' });
    expect(res.headers['retry-after']).toBe('1');
  });
});
