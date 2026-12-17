import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  RequestMethod,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { join } from 'path';
import { User } from '@docmost/db/types/entity.types';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { scanRoutes } from '../route-guard/static-route-scan';
import { classify, guardsAuthenticate } from '../route-guard/route-classification';
import { REMOTE_STEP_UP_ROUTES } from '../step-up/remote-step-up.table';
import { NARROWING_ROUTES } from '../live-access/narrowing-routes';
import { REMOTE_REFUSED_ROUTES } from '../remote-refusal/remote-refusal.table';
import { PageRestrictionService } from './page-restriction.service';
import { PageRestrictionReadController } from './page-restriction-read.controller';
import { ListPageGrantsDto, PageRestrictionInfoDto } from './dto';

/**
 * CCC authorization integration test — NOT upstream Docmost code (#1172).
 *
 * The Access tab's two reads: `POST /api/pages/permission-info` and `POST /api/pages/permissions`. Pinned here without a
 * database (the tree predicates run on real Postgres in page-restriction.pg.spec.ts):
 *   - the authorization matrix: the writes' gate (`space#administer`; missing page 404, denied 403, PDP unknown 503),
 *     remote only (404 in native, at the guard and in the service);
 *   - `userAccess` is ONE strict bulk read of the caller's page view/edit; no answer → 503, never a guess;
 *   - the list strips `email` and `memberCount`, is empty when the page has no restriction of its own, and refuses a
 *     cursor it never issued;
 *   - the routes: their own controller, RemoteOnlyGuard before JwtAuthGuard, authenticated (fail-closed APP_GUARD), not
 *     stepped up, not narrowing, not refused, and their handlers reach no ACL write.
 */
const PAGE_ID = '11111111-1111-4111-8111-111111111111';
const SPACE_ID = '22222222-2222-4222-8222-222222222222';
const WS_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCESS_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const GRANTEE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const GROUP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const admin = { id: ADMIN_ID } as unknown as User;
const ME = { provider: 'docmost', externalId: ADMIN_ID };

type Lineage = 'open' | 'restricted' | 'incomplete';

function make(
  opts: {
    mode?: 'native' | 'remote';
    page?: boolean;
    /** `space#administer` (null = the PDP failed). */
    administer?: boolean | null;
    /** The caller's page [view, edit] (null = the PDP failed). */
    access?: boolean[] | null;
    restricted?: boolean;
    lineage?: Lineage;
    darkChild?: boolean;
  } = {},
) {
  const spy = spyKysely((q: SpyQuery) => {
    if (q.sql.includes('from "pages" as "c"')) return opts.darkChild ? [{ id: 'child' }] : [];
    if (q.sql.includes('with recursive anc')) {
      const self = { id: PAGE_ID, parentPageId: 'parent', depth: 0, restricted: !!opts.restricted };
      const lineage = opts.lineage ?? 'open';
      if (lineage === 'incomplete') return [self];
      return [self, { id: 'parent', parentPageId: null, depth: 1, restricted: lineage === 'restricted' }];
    }
    if (q.sql.includes('from "page_access" where')) return opts.restricted ? [{ id: ACCESS_ID }] : [];
    return [];
  });
  const tryCheckBulk = jest.fn(async (_s: unknown, checks: Array<{ permission: string }>) => {
    if (checks.length === 1 && checks[0].permission === 'administer') {
      const a = opts.administer === undefined ? true : opts.administer;
      return a === null ? null : [a];
    }
    return opts.access === undefined ? [true, false] : opts.access;
  });
  const paginated = {
    items: [
      { id: GRANTEE, name: 'Ada', email: 'u-x@shadow.wiki-v2.internal', avatarUrl: null, type: 'user', role: 'reader', createdAt: new Date(0) },
      { id: GROUP, name: 'Team', memberCount: 42, isDefault: false, type: 'group', role: 'writer', createdAt: new Date(0) },
    ],
    meta: { limit: 20, hasNextPage: true, hasPrevPage: false, nextCursor: 'next', prevCursor: null },
  };
  const repo = {
    findPageAccessByPageId: jest.fn(async () => (opts.restricted ? { id: ACCESS_ID } : undefined)),
    getPagePermissionsPaginated: jest.fn(async () => paginated),
  };
  const page = opts.page === false ? undefined : { id: PAGE_ID, spaceId: SPACE_ID, workspaceId: WS_ID };
  const service = new PageRestrictionService(
    spy.db,
    { findById: jest.fn(async () => page) } as never,
    repo as never,
    { createForUser: jest.fn() } as never,
    opts.mode ?? 'remote',
    { tryCheckBulk } as never,
  );
  return { service, spy, repo, tryCheckBulk };
}

const cursorOf = (isGroup: string, id: string) =>
  Buffer.from(new URLSearchParams([['isGroup', isGroup], ['id', id]]).toString(), 'utf8').toString('base64url');

describe('permission-info (#1172)', () => {
  it('answers the four facts, and nothing else (no ancestor named)', async () => {
    const { service } = make({ restricted: true, lineage: 'restricted', darkChild: true, access: [true, true] });
    await expect(service.restrictionInfo(PAGE_ID, admin)).resolves.toStrictEqual({
      hasDirectRestriction: true,
      hasInheritedRestriction: true,
      userAccess: { canView: true, canEdit: true, canManage: true },
      hasUnrestrictedSubpages: true,
    });
  });

  it('a root page with restricted children only: nothing inherited, no open sub-page', async () => {
    const { service } = make({ restricted: false, lineage: 'open', darkChild: false, access: [true, false] });
    await expect(service.restrictionInfo(PAGE_ID, admin)).resolves.toStrictEqual({
      hasDirectRestriction: false,
      hasInheritedRestriction: false,
      userAccess: { canView: true, canEdit: false, canManage: true },
      hasUnrestrictedSubpages: false,
    });
  });

  it('an incomplete lineage walk reads as inherited (fails closed)', async () => {
    const { service } = make({ lineage: 'incomplete' });
    await expect(service.restrictionInfo(PAGE_ID, admin)).resolves.toMatchObject({ hasInheritedRestriction: true });
  });

  it('the three tree facts come from one snapshot (one repeatable-read transaction)', async () => {
    const { service, spy } = make();
    await service.restrictionInfo(PAGE_ID, admin);
    expect(spy.tx).toEqual(['begin', 'commit']);
  });

  it('userAccess is ONE strict bulk read of the caller’s page view and edit', async () => {
    const { service, tryCheckBulk } = make();
    await service.restrictionInfo(PAGE_ID, admin);
    const content = tryCheckBulk.mock.calls.filter((c) => c[1].length !== 1 || c[1][0].permission !== 'administer');
    expect(content).toEqual([
      [
        ME,
        [
          { permission: 'view', resourceType: 'page', resourceId: PAGE_ID },
          { permission: 'edit', resourceType: 'page', resourceId: PAGE_ID },
        ],
      ],
    ]);
  });

  it.each([
    ['no answer', null],
    ['a short answer', [true]],
  ])('userAccess with %s → 503, never a guess', async (_n, access) => {
    const { service } = make({ access });
    await expect(service.restrictionInfo(PAGE_ID, admin)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('the reads’ authorization matrix (#1172): the writes’ gate', () => {
  const READS: Array<[string, (s: PageRestrictionService) => Promise<unknown>]> = [
    ['permission-info', (s) => s.restrictionInfo(PAGE_ID, admin)],
    ['permissions', (s) => s.listGrants({ pageId: PAGE_ID } as ListPageGrantsDto, admin)],
  ];

  it.each(READS)('%s: a space admin reads', async (_n, read) => {
    const { service } = make({ restricted: true });
    await expect(read(service)).resolves.toBeDefined();
  });

  it.each(READS)('%s: no space#administer → 403, no tree read', async (_n, read) => {
    const { service, spy, repo } = make({ administer: false, restricted: true });
    await expect(read(service)).rejects.toBeInstanceOf(ForbiddenException);
    expect(spy.calls).toHaveLength(0);
    expect(repo.getPagePermissionsPaginated).not.toHaveBeenCalled();
  });

  it.each(READS)('%s: the PDP cannot answer the gate → 503, never a deny-shaped 403/404', async (_n, read) => {
    const { service } = make({ administer: null });
    await expect(read(service)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it.each(READS)('%s: a missing page → 404, the PDP never asked', async (_n, read) => {
    const { service, tryCheckBulk } = make({ page: false });
    await expect(read(service)).rejects.toBeInstanceOf(NotFoundException);
    expect(tryCheckBulk).not.toHaveBeenCalled();
  });

  it.each(READS)('%s: native mode → 404 in the service too (no PDP to ask)', async (_n, read) => {
    const { service, tryCheckBulk } = make({ mode: 'native' });
    await expect(read(service)).rejects.toBeInstanceOf(NotFoundException);
    expect(tryCheckBulk).not.toHaveBeenCalled();
  });
});

describe('permissions (#1172)', () => {
  it('lists the page’s own grants without e-mail or group member count', async () => {
    const { service, repo } = make({ restricted: true });
    const res = await service.listGrants({ pageId: PAGE_ID } as ListPageGrantsDto, admin);
    expect(res.items).toStrictEqual([
      { id: GRANTEE, name: 'Ada', avatarUrl: null, type: 'user', role: 'reader', createdAt: new Date(0) },
      { id: GROUP, name: 'Team', isDefault: false, type: 'group', role: 'writer', createdAt: new Date(0) },
    ]);
    expect(JSON.stringify(res)).not.toMatch(/shadow|email|memberCount/);
    expect(res.meta).toMatchObject({ hasNextPage: true, nextCursor: 'next' });
    expect(repo.getPagePermissionsPaginated).toHaveBeenCalledWith(ACCESS_ID, { limit: 20, cursor: undefined });
  });

  it('passes the limit and a cursor it issued; never a search query', async () => {
    const { service, repo } = make({ restricted: true });
    const cursor = cursorOf('1', GROUP);
    await service.listGrants({ pageId: PAGE_ID, limit: 100, cursor, query: 'a@b' } as never, admin);
    expect(repo.getPagePermissionsPaginated).toHaveBeenCalledWith(ACCESS_ID, { limit: 100, cursor });
  });

  it('a page with no restriction of its own → an empty page (an ancestor’s grants never apply to it)', async () => {
    const { service, repo } = make({ restricted: false });
    await expect(service.listGrants({ pageId: PAGE_ID, limit: 5 } as ListPageGrantsDto, admin)).resolves.toEqual({
      items: [],
      meta: { limit: 5, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null },
    });
    expect(repo.getPagePermissionsPaginated).not.toHaveBeenCalled();
  });

  it.each([
    ['not base64url', 'a b'],
    ['wrong fields', Buffer.from('id=x&isGroup=1').toString('base64url')],
    ['a non-uuid id', cursorOf('0', 'x')],
    ['an isGroup out of range', cursorOf('2', GROUP)],
    ['an extra field', Buffer.from(`isGroup=0&id=${GROUP}&x=1`).toString('base64url')],
  ])('a cursor it never issued (%s) → 400, before the gate', async (_n, cursor) => {
    const { service, tryCheckBulk } = make({ restricted: true });
    await expect(service.listGrants({ pageId: PAGE_ID, cursor } as ListPageGrantsDto, admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(tryCheckBulk).not.toHaveBeenCalled();
  });
});

describe('the read DTOs through the app ValidationPipe (#1172)', () => {
  const pipe = new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true });
  const body = (metatype: unknown, value: unknown) => pipe.transform(value, { type: 'body', metatype: metatype as never });

  it('accepts the contract and strips anything else', async () => {
    await expect(body(PageRestrictionInfoDto, { pageId: PAGE_ID, x: 1 })).resolves.toEqual({ pageId: PAGE_ID });
    await expect(body(ListPageGrantsDto, { pageId: PAGE_ID, cursor: 'abc', limit: 1, query: 'q' })).resolves.toEqual({
      pageId: PAGE_ID,
      cursor: 'abc',
      limit: 1,
    });
    await expect(body(ListPageGrantsDto, { pageId: PAGE_ID, limit: 100 })).resolves.toEqual({ pageId: PAGE_ID, limit: 100 });
  });

  it.each([
    ['a non-uuid pageId', { pageId: 'abc' }],
    ['limit 0', { pageId: PAGE_ID, limit: 0 }],
    ['limit 101', { pageId: PAGE_ID, limit: 101 }],
    ['a fractional limit', { pageId: PAGE_ID, limit: 1.5 }],
    ['a string limit', { pageId: PAGE_ID, limit: '20' }],
    ['an over-long cursor', { pageId: PAGE_ID, cursor: 'a'.repeat(513) }],
  ])('rejects %s with a 400', async (_n, value) => {
    await expect(body(ListPageGrantsDto, value)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a non-uuid pageId on permission-info', async () => {
    await expect(body(PageRestrictionInfoDto, { pageId: 'x' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('PageRestrictionReadController routes and fitness (#1172)', () => {
  const KEYS = ['PageRestrictionReadController.permissionInfo', 'PageRestrictionReadController.permissions'];
  const routes = scanRoutes(join(__dirname, '..', '..'));
  const mine = routes.filter((r) => KEYS.includes(`${r.controller}.${r.handler}`));

  it('POST /api/pages/permission-info and POST /api/pages/permissions', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PageRestrictionReadController)).toBe('pages');
    const proto = PageRestrictionReadController.prototype;
    expect(Reflect.getMetadata(PATH_METADATA, proto.permissionInfo)).toBe('permission-info');
    expect(Reflect.getMetadata(PATH_METADATA, proto.permissions)).toBe('permissions');
    expect(Reflect.getMetadata(METHOD_METADATA, proto.permissionInfo)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(METHOD_METADATA, proto.permissions)).toBe(RequestMethod.POST);
    expect(mine.map((r) => r.httpPath).sort()).toEqual(['/api/pages/permission-info', '/api/pages/permissions']);
  });

  it('guards: RemoteOnlyGuard BEFORE JwtAuthGuard, class-level (native answers 404 for every caller)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PageRestrictionReadController)).toEqual([RemoteOnlyGuard, JwtAuthGuard]);
    expect(() => new RemoteOnlyGuard('native').canActivate()).toThrow(NotFoundException);
  });

  it('both classify as authenticated routes (the fail-closed APP_GUARD)', () => {
    expect(mine).toHaveLength(2);
    for (const r of mine) {
      expect(
        classify({ isPublic: r.isPublic, isForkAuthz: r.isForkAuthz, hasAuthGuard: guardsAuthenticate(r.guardNames), isLedgered: false }),
      ).toBe('authenticated');
    }
  });

  // remote-step-up.fitness.spec.ts separately pins that no route but the gated five reaches an ACL write's call.
  it('reads: not stepped up, not narrowing, not refused, and no handler calls a write', () => {
    for (const k of KEYS) {
      expect([k, REMOTE_STEP_UP_ROUTES.has(k), NARROWING_ROUTES.has(k), REMOTE_REFUSED_ROUTES.has(k)]).toEqual([
        k,
        false,
        false,
        false,
      ]);
    }
    for (const r of mine) {
      expect([r.handler, /\.(?:restrict|unrestrict|addPermission|removePermission|updatePermission)\s*\(/.test(r.handlerText)]).toEqual([
        r.handler,
        false,
      ]);
    }
  });

  it('delegates to the service as the authenticated user', async () => {
    const service = { restrictionInfo: jest.fn(async () => 'info'), listGrants: jest.fn(async () => 'list') };
    const c = new PageRestrictionReadController(service as never);
    await expect(c.permissionInfo({ pageId: PAGE_ID }, admin)).resolves.toBe('info');
    expect(service.restrictionInfo).toHaveBeenCalledWith(PAGE_ID, admin);
    const dto = { pageId: PAGE_ID, limit: 3 } as ListPageGrantsDto;
    await expect(c.permissions(dto, admin)).resolves.toBe('list');
    expect(service.listGrants).toHaveBeenCalledWith(dto, admin);
  });
});
