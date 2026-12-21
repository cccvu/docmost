import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { PageRestrictionService } from './page-restriction.service';
import { PageRestrictionController } from './page-restriction.controller';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  AddPagePermissionDto,
  MAX_PAGE_GRANTEES,
  RemovePagePermissionDto,
  RemoveRestrictionDto,
  RestrictionPreviewDto,
  RestrictPageDto,
  UpdatePagePermissionDto,
} from './dto';
import { refusalCodeOf } from '../../service-bridge/resource-version';
import { User } from '@docmost/db/types/entity.types';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { ClsServiceManager } from 'nestjs-cls';
import { drainSettleDeferral, openSettleDeferral } from '../live-access/after-narrowing-settle';
import { NARROWING_ROUTES } from '../live-access/narrowing-routes';

/**
 * CCC authorization integration test (fork compatibility suite) — the page-restriction WRITE surface.
 *
 * INTENDED behavior (page-restriction.service.ts doc-comment + architecture "authorization is
 * server-side and deny-by-default"): managing a page's restriction / grants is gated to a **space
 * admin** — the real CASL rule is `Manage` on space `Settings`, which ONLY a space admin holds
 * (space-ability.factory: writer/reader get `Read` Settings, never `Manage`). A plain reader OR a
 * plain writer must be DENIED (Forbidden). DTOs (class-validator) must reject malformed input
 * (non-uuid ids, unknown permission role) so no bad tuple reaches the outbox → SpiceDB.
 *
 * These are pure unit specs (no DB, no containers) — the CASL gate is exercised with the REAL
 * SpaceAbilityFactory over a mocked SpaceMemberRepo (so the actual role→ability mapping is under test),
 * the repos are jest mocks. Mirrors the direct-construction style of authz/search/pdp-search.service.spec.ts.
 *
 * GitHub Task #16 (test-suite from intended behavior).
 */

const PAGE_ID = '11111111-1111-4111-8111-111111111111';
const SPACE_ID = '22222222-2222-4222-8222-222222222222';
const WS_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const READER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WRITER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TARGET_USER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TARGET_GROUP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ACCESS_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const userOf = (id: string) => ({ id }) as unknown as User;

/** #616: every ACL write answers the ACL's new version and the write's effect. */
const WRITTEN = expect.objectContaining({
  version: expect.stringMatching(/^[0-9a-f]{64}$/),
  effect: expect.objectContaining({ added: expect.any(Array), changed: expect.any(Array), removed: expect.any(Array) }),
});

type Role = 'admin' | 'writer' | 'reader' | undefined;

/**
 * Build a service whose CASL gate uses the REAL SpaceAbilityFactory (role→ability under test) over a
 * mocked SpaceMemberRepo, with the page repo and page-permission repo as jest mocks. `accessSeq` feeds
 * successive `findPageAccessByPageId` returns so a test can model "not yet restricted" vs "restricted".
 */
function makeService(opts: {
  role?: Role;
  page?: { id: string; spaceId: string; workspaceId: string } | undefined;
  accessSeq?: (undefined | { id: string })[];
  /** The grant row `updatePermission` locks (`select … from page_permissions … for update`); none by default. */
  grant?: { id: string; role?: string };
  /** AUTHZ_MODE (default `native`, where restrict keeps upstream's writer self-grant). */
  mode?: 'native' | 'remote';
  /** What `tryCheckBulk` answers for A2/A3 (null = the PDP failed); all-true by default. */
  pdp?: boolean[] | null;
  /**
   * Remote mode's space-admin gate (#542): what the PDP answers for `space#administer` (null = the PDP failed).
   * Defaults to `role === 'admin'`, so the gate decides as the native CASL rule would for the same role.
   */
  pdpAdmin?: boolean | null;
  /** Whether the actor is a member of the groups the A1 probe asks about. */
  inGroup?: boolean;
  /** Whether the page has a restricted ancestor (A2). */
  restrictedAncestor?: boolean;
  /** Whether a direct child of the page has no page_access row (A3, #1172 hides_subpages). */
  darkChild?: boolean;
  /** #1172: the page's lineage above it — a root page (`open`, the default), a restricted ancestor, or an unfinished walk. */
  lineage?: 'open' | 'restricted' | 'incomplete';
  /** The native repo's page-edit answer (A3 in native mode). */
  nativeEdit?: { hasAnyRestriction: boolean; canAccess: boolean; canEdit: boolean };
  /** The socket.io WsService (#501 restriction-cache invalidation); omitted by default. */
  ws?: { invalidateSpaceRestrictionCache: jest.Mock; emitToSpaceExceptUsers?: jest.Mock };
}) {
  const page =
    opts.page === undefined && !('page' in opts)
      ? { id: PAGE_ID, spaceId: SPACE_ID, workspaceId: WS_ID }
      : opts.page === undefined
        ? undefined
        : opts.page;

  const getUserSpaceRoles = jest.fn(async () =>
    opts.role ? [{ userId: 'x', role: opts.role }] : [],
  );
  const spaceAbility = new SpaceAbilityFactory({ getUserSpaceRoles } as any);

  const findById = jest.fn(async () => page as any);

  const seq = opts.accessSeq;
  let calls = 0;
  const findPageAccessByPageId = jest.fn(async () => {
    if (!seq) return undefined;
    const v = seq[Math.min(calls, seq.length - 1)];
    calls++;
    return v as any;
  });

  const pageRepo = { findById };
  const pagePermissionRepo = {
    findPageAccessByPageId,
    insertPageAccess: jest.fn(async () => ({ id: ACCESS_ID })),
    insertPagePermissions: jest.fn(async () => undefined),
    deletePageAccess: jest.fn(async () => undefined),
    deletePagePermissionsByUserIds: jest.fn(async () => undefined),
    deletePagePermissionsByGroupIds: jest.fn(async () => undefined),
    hasRestrictedAncestor: jest.fn(async () => opts.restrictedAncestor ?? false),
    canUserEditPage: jest.fn(
      async () => opts.nativeEdit ?? { hasAnyRestriction: false, canAccess: true, canEdit: true },
    ),
  };

  // The service's own Kysely reads/writes (the grant lookup + update-by-id, the A1 group probe, the A3 child
  // probe) go through the compiling spy.
  // #616: each write re-reads the page's ACL inside its transaction (`readAclState`, one raw statement). The page
  // starts in the state the FIRST `accessSeq` entry models (restricted with no grants, or not restricted).
  const initialAccess = seq?.[0];
  const spy = spyKysely((q: SpyQuery) => {
    if (q.sql.includes('from page_access pa left join page_permissions')) {
      // #797 INV-4: the admin actor holds a writer grant on the restricted page (so its own grants are within the
      // ceiling, which page-grant-ceiling.spec.ts covers), plus the row `grant` names for an update.
      if (!initialAccess) return [];
      type Row = { accessId: string; userId: string | null; groupId: string | null; role: string };
      const rows: Row[] = [{ accessId: initialAccess.id, userId: ADMIN_ID, groupId: null, role: 'writer' }];
      if (opts.grant) {
        const role = opts.grant.role ?? 'reader';
        rows.push({ accessId: initialAccess.id, userId: TARGET_USER, groupId: null, role });
        rows.push({ accessId: initialAccess.id, userId: null, groupId: TARGET_GROUP, role });
      }
      return rows;
    }
    if (q.sql.includes('from "page_permissions"')) return opts.grant ? [{ role: 'reader', ...opts.grant }] : [];
    if (q.sql.includes('from "group_users"')) return opts.inGroup ? [{ groupId: TARGET_GROUP }] : [];
    if (q.sql.includes('from "pages" as "c"')) return opts.darkChild ? [{ id: 'child' }] : [];
    if (q.sql.includes('with recursive anc')) return lineageRows(opts.lineage ?? 'open');
    return [];
  });

  const pdpAdmin = opts.pdpAdmin === undefined ? opts.role === 'admin' : opts.pdpAdmin;
  const authz = {
    tryCheckBulk: jest.fn(async (_s: unknown, checks: unknown[]) => {
      if (isAdminGate(checks)) return pdpAdmin === null ? null : [pdpAdmin];
      return opts.pdp === undefined ? checks.map(() => true) : opts.pdp;
    }),
  };
  /** The PDP calls other than remote mode's space-admin gate (A2's space view/edit, A3's page edit). */
  const contentChecks = () => authz.tryCheckBulk.mock.calls.filter((c) => !isAdminGate(c[1] as unknown[]));

  const service = new PageRestrictionService(
    spy.db,
    pageRepo as any,
    pagePermissionRepo as any,
    spaceAbility,
    opts.mode ?? 'native',
    authz as any,
    opts.ws as any,
  );
  return { service, pageRepo, pagePermissionRepo, getUserSpaceRoles, spy, authz, contentChecks };
}

/** #1172: what `readPageLineage`'s walk returns (self first, at depth 0) for each lineage shape. */
function lineageRows(kind: 'open' | 'restricted' | 'incomplete') {
  const self = { id: PAGE_ID, parentPageId: 'parent', depth: 0, restricted: true };
  if (kind === 'incomplete') return [self]; // the parent could not be read: the walk never reached a root
  return [self, { id: 'parent', parentPageId: null, depth: 1, restricted: kind === 'restricted' }];
}

/** Remote mode's space-admin gate in `authorize` (#542): ONE check, `space#administer`. */
function isAdminGate(checks: unknown[]): boolean {
  const [c] = checks as Array<{ permission: string; resourceType: string }>;
  return checks.length === 1 && c.permission === 'administer' && c.resourceType === 'space';
}

describe('PageRestrictionService — who may restrict a page (space-admin gate)', () => {
  // Invariant: a space admin (Manage Settings) may restrict; the write happens and the actor is
  // self-granted writer so they cannot lock themselves out.
  it('lets a space admin restrict a page and self-grants the actor writer', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'admin',
      accessSeq: [undefined, { id: ACCESS_ID }],
    });

    await expect(
      service.restrict(PAGE_ID, userOf(ADMIN_ID)),
    ).resolves.toEqual(WRITTEN);

    expect(pagePermissionRepo.insertPageAccess).toHaveBeenCalledTimes(1);
    expect((pagePermissionRepo.insertPageAccess.mock.calls[0] as any[])[0]).toMatchObject({
      pageId: PAGE_ID,
      workspaceId: WS_ID,
      spaceId: SPACE_ID,
      accessLevel: 'members',
      creatorId: ADMIN_ID,
    });
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledWith([
      { pageAccessId: ACCESS_ID, userId: ADMIN_ID, role: 'writer', addedById: ADMIN_ID },
    ], expect.anything() /* #616: the write's transaction */);
  });

  // Invariant (P0, deny-by-default): a plain space READER may NOT restrict — Forbidden, and NO write.
  it('denies a plain space reader from restricting a page (Forbidden, no write)', async () => {
    const { service, pagePermissionRepo } = makeService({ role: 'reader' });

    await expect(service.restrict(PAGE_ID, userOf(READER_ID))).rejects.toThrow(
      ForbiddenException,
    );
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  // Invariant (P0): a plain space WRITER is NOT a space admin — writer holds only `Read` Settings, so
  // restricting must be Forbidden. This is the load-bearing distinction (write access != admin access).
  it('denies a plain space writer from restricting a page (a writer is not a space admin)', async () => {
    const { service, pagePermissionRepo } = makeService({ role: 'writer' });

    await expect(service.restrict(PAGE_ID, userOf(WRITER_ID))).rejects.toThrow(
      ForbiddenException,
    );
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
  });

  // Invariant: a non-member (no space role at all) cannot restrict — denied, no write.
  it('denies a non-member from restricting a page (no space role → denied, no write)', async () => {
    const { service, pagePermissionRepo } = makeService({ role: undefined });

    await expect(service.restrict(PAGE_ID, userOf('99999999-9999-4999-8999-999999999999'))).rejects.toThrow();
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
  });

  // Invariant: restricting an already-restricted page is an idempotent no-op (no duplicate access row).
  it('is idempotent — restricting an already-restricted page writes nothing', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.restrict(PAGE_ID, userOf(ADMIN_ID)),
    ).resolves.toEqual(WRITTEN);
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  // Invariant: a missing page is NotFound and short-circuits before the ability check / any write.
  it('throws NotFound for a missing page (before ability check or write)', async () => {
    const { service, pagePermissionRepo, getUserSpaceRoles } = makeService({
      role: 'admin',
      page: undefined,
    });

    await expect(service.restrict(PAGE_ID, userOf(ADMIN_ID))).rejects.toThrow(
      NotFoundException,
    );
    expect(getUserSpaceRoles).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
  });

  // Invariant: only a space admin may remove a restriction; a reader is Forbidden and nothing is deleted.
  it('lets a space admin unrestrict a page', async () => {
    const { service, pagePermissionRepo } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }] });
    await expect(
      service.unrestrict(PAGE_ID, userOf(ADMIN_ID)),
    ).resolves.toEqual(WRITTEN);
    expect(pagePermissionRepo.deletePageAccess).toHaveBeenCalledWith(PAGE_ID, expect.anything() /* #616: the write's transaction */);
  });

  it('denies a plain space reader from unrestricting a page (Forbidden, no delete)', async () => {
    const { service, pagePermissionRepo } = makeService({ role: 'reader' });
    await expect(
      service.unrestrict(PAGE_ID, userOf(READER_ID)),
    ).rejects.toThrow(ForbiddenException);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
  });
});

describe('PageRestrictionService — who may grant/revoke/update a page permission (space-admin gate)', () => {
  // Invariant: a space admin may grant; add is idempotent — it replaces any existing grant for the
  // subjects (delete-by-userIds/groupIds) then inserts the new grant with the requested role.
  it('lets a space admin grant a permission (replace-then-insert with the requested role)', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.addPermission(
        { pageId: PAGE_ID, role: 'reader', userIds: [TARGET_USER] } as AddPagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).resolves.toEqual(WRITTEN);

    expect(pagePermissionRepo.deletePagePermissionsByUserIds).toHaveBeenCalledWith(
      ACCESS_ID,
      [TARGET_USER],
      expect.anything() /* #616: the write's transaction */,
    );
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledWith([
      { pageAccessId: ACCESS_ID, userId: TARGET_USER, role: 'reader', addedById: ADMIN_ID },
    ], expect.anything() /* #616: the write's transaction */);
  });

  // Invariant (P0): a plain reader may NOT grant — Forbidden, and no delete/insert reaches the repo.
  it('denies a plain space reader from granting a permission (Forbidden, no write)', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'reader',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.addPermission(
        { pageId: PAGE_ID, role: 'writer', userIds: [TARGET_USER] } as AddPagePermissionDto,
        userOf(READER_ID),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
    expect(pagePermissionRepo.deletePagePermissionsByUserIds).not.toHaveBeenCalled();
  });

  // Invariant (P0): a plain writer may NOT grant either (write != admin).
  it('denies a plain space writer from granting a permission (Forbidden)', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'writer',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.addPermission(
        { pageId: PAGE_ID, role: 'writer', groupIds: [TARGET_GROUP] } as AddPagePermissionDto,
        userOf(WRITER_ID),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  // Invariant: an admin grant with neither userIds nor groupIds is a BadRequest (no empty grant).
  it('rejects an add with neither userIds nor groupIds (BadRequest)', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.addPermission(
        { pageId: PAGE_ID, role: 'reader' } as AddPagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  // Invariant: granting on a page that is not restricted is a BadRequest (there is no access row).
  it('rejects a grant on a page that is not restricted (BadRequest)', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'admin',
      accessSeq: [undefined],
    });

    await expect(
      service.addPermission(
        { pageId: PAGE_ID, role: 'reader', userIds: [TARGET_USER] } as AddPagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  // Invariant: only a space admin may revoke a grant; a writer is Forbidden.
  it('lets a space admin revoke a permission', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.removePermission(
        { pageId: PAGE_ID, userIds: [TARGET_USER] } as RemovePagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).resolves.toEqual(WRITTEN);
    expect(pagePermissionRepo.deletePagePermissionsByUserIds).toHaveBeenCalledWith(
      ACCESS_ID,
      [TARGET_USER],
      expect.anything() /* #616: the write's transaction */,
    );
  });

  it('denies a plain space writer from revoking a permission (Forbidden, no delete)', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: 'writer',
      accessSeq: [{ id: ACCESS_ID }],
    });

    await expect(
      service.removePermission(
        { pageId: PAGE_ID, userIds: [TARGET_USER] } as RemovePagePermissionDto,
        userOf(WRITER_ID),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(pagePermissionRepo.deletePagePermissionsByUserIds).not.toHaveBeenCalled();
  });

  // Invariant: only a space admin may change a subject's role; a reader is Forbidden. The existing grant is
  // locked (FOR UPDATE) in one transaction and updated by its row id (#486).
  it('lets a space admin update a permission role (lock the grant, update it by id, commit)', async () => {
    const { service, spy } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
      grant: { id: 'perm-1' },
    });

    await expect(
      service.updatePermission(
        { pageId: PAGE_ID, role: 'writer', userId: TARGET_USER } as UpdatePagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).resolves.toEqual(WRITTEN);
    expect(spy.tx).toEqual(['begin', 'commit']);
    const [select, update] = spy.calls.filter((c) => c.sql.includes('"page_permissions"'));
    expect(select.sql).toContain('from "page_permissions"');
    expect(select.sql).toContain('"user_id" =');
    expect(select.sql).toContain('for update');
    expect(select.parameters).toEqual([ACCESS_ID, TARGET_USER]);
    expect(update.sql).toMatch(/^update "page_permissions" set "role" = \$1, "updated_at" = \$2 where "id" = \$3$/);
    expect(update.parameters[0]).toBe('writer');
    expect(update.parameters[2]).toBe('perm-1');
  });

  it('keys a group grant on group_id', async () => {
    const { service, spy } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
      grant: { id: 'perm-2' },
    });
    await service.updatePermission(
      { pageId: PAGE_ID, role: 'reader', groupId: TARGET_GROUP } as UpdatePagePermissionDto,
      userOf(ADMIN_ID),
    );
    const select = spy.calls.find((c) => c.sql.includes('from "page_permissions"'))!;
    expect(select.sql).toContain('"group_id" =');
    expect(select.sql).not.toContain('"user_id"');
    expect(select.parameters).toEqual([ACCESS_ID, TARGET_GROUP]);
  });

  // #486: upstream's updatePagePermissionRole returns void, so a PATCH for a non-grantee would "succeed".
  it('404s when the subject holds no grant on the page (rolled back, no UPDATE)', async () => {
    const { service, spy } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }] });
    await expect(
      service.updatePermission(
        { pageId: PAGE_ID, role: 'writer', userId: TARGET_USER } as UpdatePagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).rejects.toThrow(NotFoundException);
    expect(spy.tx).toEqual(['begin', 'rollback']);
    expect(spy.calls.some((c) => c.sql.startsWith('update'))).toBe(false);
  });

  it('400s a page that is not restricted', async () => {
    const { service, spy } = makeService({ role: 'admin', accessSeq: [undefined] });
    await expect(
      service.updatePermission(
        { pageId: PAGE_ID, role: 'writer', userId: TARGET_USER } as UpdatePagePermissionDto,
        userOf(ADMIN_ID),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(spy.calls).toEqual([]);
  });

  // #486: exactly one subject — neither is ambiguous, and both would silently update only the user grant.
  it.each([
    ['neither', {}],
    ['both', { userId: TARGET_USER, groupId: TARGET_GROUP }],
  ])('400s when %s of userId/groupId is given (before any read or write)', async (_label, ids) => {
    const { service, spy, pageRepo } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }], grant: { id: 'p' } });
    await expect(
      service.updatePermission({ pageId: PAGE_ID, role: 'writer', ...ids } as UpdatePagePermissionDto, userOf(ADMIN_ID)),
    ).rejects.toThrow(BadRequestException);
    expect(pageRepo.findById).not.toHaveBeenCalled();
    expect(spy.calls).toEqual([]);
  });

  it('denies a plain space reader from updating a permission role (Forbidden, no update)', async () => {
    const { service, spy } = makeService({
      role: 'reader',
      accessSeq: [{ id: ACCESS_ID }],
      grant: { id: 'perm-1' },
    });

    await expect(
      service.updatePermission(
        { pageId: PAGE_ID, role: 'writer', userId: TARGET_USER } as UpdatePagePermissionDto,
        userOf(READER_ID),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(spy.calls).toEqual([]);
  });
});

/** Assert a rejection is the 403 whose body carries `code: 'self_grant'` (#486). */
async function expectSelfGrant(p: Promise<unknown>) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ForbiddenException);
  expect((err as ForbiddenException).getResponse()).toMatchObject({ code: 'self_grant' });
}

describe('PageRestrictionService — A1: no self page-grant (#486)', () => {
  const grant = (ids: Partial<AddPagePermissionDto>) =>
    ({ pageId: PAGE_ID, role: 'writer', ...ids }) as AddPagePermissionDto;

  it.each([
    ['yourself', { userIds: [TARGET_USER, ADMIN_ID] }],
    ['yourself, upper-cased', { userIds: [ADMIN_ID.toUpperCase()] }],
  ])('refuses granting %s (403 self_grant, nothing deleted or inserted)', async (_l, ids) => {
    const { service, pagePermissionRepo } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }] });
    await expectSelfGrant(service.addPermission(grant(ids), userOf(ADMIN_ID)));
    expect(pagePermissionRepo.deletePagePermissionsByUserIds).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  it('refuses granting a group the actor belongs to (probed in group_users for the actor)', async () => {
    const { service, pagePermissionRepo, spy } = makeService({
      role: 'admin',
      accessSeq: [{ id: ACCESS_ID }],
      inGroup: true,
    });
    await expectSelfGrant(service.addPermission(grant({ groupIds: [TARGET_GROUP] }), userOf(ADMIN_ID)));
    const probe = spy.calls.find((c) => c.sql.includes('from "group_users"'))!;
    expect(probe.parameters).toEqual([ADMIN_ID, TARGET_GROUP]);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  it('allows granting other users; a group the actor is not in passes A1 and is then refused by INV-6 (#797)', async () => {
    const { service, pagePermissionRepo } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }] });
    await expect(service.addPermission(grant({ userIds: [TARGET_USER] }), userOf(ADMIN_ID))).resolves.toEqual(WRITTEN);
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledTimes(1);
    const err = await service
      .addPermission(grant({ userIds: [TARGET_USER], groupIds: [TARGET_GROUP] }), userOf(ADMIN_ID))
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(refusalCodeOf(err)).toBe('group_grant_not_allowed_on_restricted_page');
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledTimes(1);
  });

  it('refuses re-roling your own grant or your own group grant (no transaction opened)', async () => {
    const self = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }], grant: { id: 'p' } });
    await expectSelfGrant(
      self.service.updatePermission(
        { pageId: PAGE_ID, role: 'writer', userId: ADMIN_ID } as UpdatePagePermissionDto,
        userOf(ADMIN_ID),
      ),
    );
    expect(self.spy.tx).toEqual([]);

    const group = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }], grant: { id: 'p' }, inGroup: true });
    await expectSelfGrant(
      group.service.updatePermission(
        { pageId: PAGE_ID, role: 'reader', groupId: TARGET_GROUP } as UpdatePagePermissionDto,
        userOf(ADMIN_ID),
      ),
    );
    expect(group.spy.calls.some((c) => c.sql.startsWith('update'))).toBe(false);
  });

  it('always allows revoking your own grant', async () => {
    const { service, pagePermissionRepo } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }] });
    await expect(
      service.removePermission({ pageId: PAGE_ID, userIds: [ADMIN_ID] } as RemovePagePermissionDto, userOf(ADMIN_ID)),
    ).resolves.toEqual(WRITTEN);
    expect(pagePermissionRepo.deletePagePermissionsByUserIds).toHaveBeenCalledWith(ACCESS_ID, [ADMIN_ID], expect.anything() /* #616: the write's transaction */);
  });
});

describe('PageRestrictionService — remote mode gates on the PDP\'s space#administer (#542)', () => {
  // The native space role needs space#view (#542), so a view-less space admin (manage_members only, ADR 0025)
  // has NO CASL role. In remote mode the gate asks the PDP's space#administer instead, which keeps the /v1 ACL relay
  // working for them; native mode keeps upstream's CASL rule.
  const ADMIN_GATE = [{ permission: 'administer', resourceType: 'space', resourceId: SPACE_ID }];

  it('allows a view-less space admin (no CASL role) when the PDP grants space#administer', async () => {
    const { service, pagePermissionRepo, authz, getUserSpaceRoles } = makeService({
      role: undefined, // what PdpSpaceMemberRepo now answers for administer without view
      pdpAdmin: true,
      mode: 'remote',
      accessSeq: [{ id: ACCESS_ID }],
    });
    await expect(
      service.addPermission({ pageId: PAGE_ID, userIds: [TARGET_USER], role: 'reader' } as AddPagePermissionDto, userOf(ADMIN_ID)),
    ).resolves.toEqual(WRITTEN);
    expect(authz.tryCheckBulk).toHaveBeenCalledWith({ provider: 'docmost', externalId: ADMIN_ID }, ADMIN_GATE);
    expect(getUserSpaceRoles).not.toHaveBeenCalled(); // CASL is not consulted in remote mode
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledTimes(1);
  });

  it('a view-less space admin restricting keeps nothing (A2): restricted, no self-grant', async () => {
    const { service, pagePermissionRepo } = makeService({
      role: undefined,
      pdpAdmin: true,
      mode: 'remote',
      pdp: [false, false], // space view, space edit
      accessSeq: [undefined, { id: ACCESS_ID }],
    });
    await expect(service.restrict(PAGE_ID, userOf(ADMIN_ID))).resolves.toEqual(WRITTEN);
    expect(pagePermissionRepo.insertPageAccess).toHaveBeenCalledTimes(1);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  it.each([
    ['restrict', (svc: PageRestrictionService) => svc.restrict(PAGE_ID, userOf(WRITER_ID))],
    ['unrestrict', (svc: PageRestrictionService) => svc.unrestrict(PAGE_ID, userOf(WRITER_ID))],
    [
      'addPermission',
      (svc: PageRestrictionService) =>
        svc.addPermission({ pageId: PAGE_ID, userIds: [TARGET_USER], role: 'reader' } as AddPagePermissionDto, userOf(WRITER_ID)),
    ],
    [
      'removePermission',
      (svc: PageRestrictionService) =>
        svc.removePermission({ pageId: PAGE_ID, userIds: [TARGET_USER] } as RemovePagePermissionDto, userOf(WRITER_ID)),
    ],
    [
      'updatePermission',
      (svc: PageRestrictionService) =>
        svc.updatePermission({ pageId: PAGE_ID, userId: TARGET_USER, role: 'writer' } as UpdatePagePermissionDto, userOf(WRITER_ID)),
    ],
    [
      'preview',
      (svc: PageRestrictionService) => svc.preview({ pageId: PAGE_ID, action: 'restrict' } as any, userOf(WRITER_ID)),
    ],
  ] as const)('%s: PDP denies space#administer → 403 even with a CASL admin role, nothing written', async (_n, call) => {
    const { service, pagePermissionRepo, spy, getUserSpaceRoles } = makeService({
      role: 'admin', // a CASL admin the PDP does not back: the PDP decides
      pdpAdmin: false,
      mode: 'remote',
      accessSeq: [{ id: ACCESS_ID }],
      grant: { id: 'g1' },
    });
    await expect(call(service)).rejects.toThrow(new ForbiddenException('only a space admin may manage page restrictions'));
    expect(getUserSpaceRoles).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
    expect(pagePermissionRepo.deletePagePermissionsByUserIds).not.toHaveBeenCalled();
    expect(spy.calls).toHaveLength(0); // refused before any transaction
  });

  it('a PDP failure on the gate is a 503 with nothing written (never a guess)', async () => {
    const { service, pagePermissionRepo, spy } = makeService({
      role: 'admin',
      pdpAdmin: null,
      mode: 'remote',
      accessSeq: [undefined, { id: ACCESS_ID }],
    });
    const err = await service.restrict(PAGE_ID, userOf(ADMIN_ID)).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as Error).message).toMatch(/retry/);
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
    expect(spy.calls).toHaveLength(0);
  });

  it('a missing page is still a 404 before the PDP is asked', async () => {
    const { service, authz } = makeService({ page: undefined, mode: 'remote', pdpAdmin: true });
    await expect(service.restrict(PAGE_ID, userOf(ADMIN_ID))).rejects.toThrow(NotFoundException);
    expect(authz.tryCheckBulk).not.toHaveBeenCalled();
  });

  it('native mode keeps the CASL rule and never asks the PDP: a view-less admin (no role) is refused', async () => {
    const none = makeService({ role: undefined, pdpAdmin: true, mode: 'native', accessSeq: [{ id: ACCESS_ID }] });
    await expect(none.service.unrestrict(PAGE_ID, userOf(ADMIN_ID))).rejects.toThrow(NotFoundException);
    expect(none.authz.tryCheckBulk).not.toHaveBeenCalled();

    const admin = makeService({ role: 'admin', pdpAdmin: false, mode: 'native', accessSeq: [{ id: ACCESS_ID }] });
    await expect(admin.service.unrestrict(PAGE_ID, userOf(ADMIN_ID))).resolves.toEqual(WRITTEN);
    expect(admin.getUserSpaceRoles).toHaveBeenCalled();
    expect(admin.authz.tryCheckBulk).not.toHaveBeenCalled();
  });
});

describe('PageRestrictionService — A2: restrict keeps only the access the actor already had (#486)', () => {
  const restrictAs = (opts: Parameters<typeof makeService>[0]) =>
    makeService({ role: 'admin', accessSeq: [undefined, { id: ACCESS_ID }], mode: 'remote', ...opts });

  it.each([
    ['space view + edit → writer', [true, true], 'writer'],
    ['space view only → reader', [true, false], 'reader'],
  ] as const)('%s', async (_l, pdp, role) => {
    const { service, pagePermissionRepo, authz } = restrictAs({ pdp: [...pdp] });
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    expect(authz.tryCheckBulk).toHaveBeenCalledWith({ provider: 'docmost', externalId: ADMIN_ID }, [
      { permission: 'view', resourceType: 'space', resourceId: SPACE_ID },
      { permission: 'edit', resourceType: 'space', resourceId: SPACE_ID },
    ]);
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledWith([
      { pageAccessId: ACCESS_ID, userId: ADMIN_ID, role, addedById: ADMIN_ID },
    ], expect.anything() /* #616: the write's transaction */);
  });

  it('no space view → the page is restricted but the actor is granted nothing', async () => {
    const { service, pagePermissionRepo } = restrictAs({ pdp: [false, false] });
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    expect(pagePermissionRepo.insertPageAccess).toHaveBeenCalledTimes(1);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  it('under a restricted ancestor → no grant, and the PDP is not even asked', async () => {
    const { service, pagePermissionRepo, contentChecks } = restrictAs({ restrictedAncestor: true });
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    expect(pagePermissionRepo.hasRestrictedAncestor).toHaveBeenCalledWith(PAGE_ID);
    expect(contentChecks()).toHaveLength(0); // only the space-admin gate (#542) was asked
    expect(pagePermissionRepo.insertPageAccess).toHaveBeenCalledTimes(1);
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  it('a PDP failure is a 503 with NOTHING written (not even the restriction)', async () => {
    const { service, pagePermissionRepo } = restrictAs({ pdp: null });
    await expect(service.restrict(PAGE_ID, userOf(ADMIN_ID))).rejects.toThrow(ServiceUnavailableException);
    expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
  });

  it('native mode keeps the upstream writer self-grant and never calls the PDP', async () => {
    const { service, pagePermissionRepo, authz } = restrictAs({ mode: 'native', pdp: [false, false] });
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    expect(authz.tryCheckBulk).not.toHaveBeenCalled();
    expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalledWith([
      { pageAccessId: ACCESS_ID, userId: ADMIN_ID, role: 'writer', addedById: ADMIN_ID },
    ], expect.anything() /* #616: the write's transaction */);
  });

  it('never asks the PDP for `locked` (issue 499)', async () => {
    const { service, authz } = restrictAs({});
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    const asked = authz.tryCheckBulk.mock.calls.flatMap((c) => (c[1] as Array<{ permission: string }>));
    expect(asked.map((c) => c.permission)).not.toContain('locked');
  });
});

describe('PageRestrictionService — A3: every unrestrict is covered, on every path (#486, #673)', () => {
  // #673: A3 is unconditional — never gated on a CLIENT flag (`requireActorCoverage` is accepted and ignored), or a
  // raw native call without it would let any space admin, even a view-less one, lift a restriction on a page they
  // cannot edit. These go through the real controller so the body a native caller sends is what is under test.
  // The page is restricted unless a test says otherwise (an unrestricted one is a no-op before A3, #703).
  const unrestrictAs = (opts: Parameters<typeof makeService>[0]) =>
    makeService({ role: 'admin', mode: 'remote', accessSeq: [{ id: ACCESS_ID }], ...opts });
  const PAGE_EDIT = [{ permission: 'edit', resourceType: 'page', resourceId: PAGE_ID }];
  const ME = { provider: 'docmost', externalId: ADMIN_ID };
  const BODIES = [
    ['no flag (a raw native call)', { pageId: PAGE_ID }],
    ['requireActorCoverage: false', { pageId: PAGE_ID, requireActorCoverage: false }],
    ['requireActorCoverage: true (the platform relay)', { pageId: PAGE_ID, requireActorCoverage: true }],
  ] as const;
  const removeVia = (service: PageRestrictionService, body: object, user = userOf(ADMIN_ID)) =>
    new PageRestrictionController(service).removeRestriction(body as RemoveRestrictionDto, user);

  it.each(BODIES)('%s: asks the PDP page#edit and 403s actor_cannot_edit when it is denied, nothing deleted', async (_l, body) => {
    const { service, pagePermissionRepo, authz, spy } = unrestrictAs({ pdp: [false] });
    const err = await removeVia(service, body).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(refusalCodeOf(err)).toBe('actor_cannot_edit');
    expect(authz.tryCheckBulk).toHaveBeenCalledWith(ME, PAGE_EDIT);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
    expect(spy.calls).toHaveLength(0); // refused before any transaction
  });

  it.each(BODIES)('%s: 409s exposes_subpages when a direct sub-page is unrestricted, nothing deleted', async (_l, body) => {
    const { service, pagePermissionRepo, spy } = unrestrictAs({ pdp: [true], darkChild: true });
    const err = await removeVia(service, body).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(refusalCodeOf(err)).toBe('exposes_subpages');
    // An unrestricted child of a restricted page is editable by nobody, so restoring or purging a trashed one is no
    // advice to give: the text ends at the trash note.
    expect(err.getResponse().message).toMatch(/restrict those sub-pages first; a sub-page in the trash counts too$/);
    const probe = spy.calls.find((c) => c.sql.includes('from "pages" as "c"'))!;
    expect(probe.sql).toContain('"c"."parent_page_id" =');
    expect(probe.sql).toContain('not exists');
    expect(probe.sql).not.toContain('deleted_at'); // trashed children count: they can be restored
    expect(probe.parameters[0]).toBe(PAGE_ID);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
  });

  it('a view-less space admin (space#administer, no page#edit) cannot lift a restriction (#673)', async () => {
    const { service, pagePermissionRepo, authz } = unrestrictAs({ role: undefined, pdpAdmin: true, pdp: [false] });
    const err = await removeVia(service, { pageId: PAGE_ID }).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(refusalCodeOf(err)).toBe('actor_cannot_edit');
    expect(authz.tryCheckBulk.mock.calls.map((c) => c[1])).toEqual([
      [{ permission: 'administer', resourceType: 'space', resourceId: SPACE_ID }],
      PAGE_EDIT,
    ]);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
  });

  it('removes the restriction when the actor can edit and every sub-page is restricted', async () => {
    const { service, pagePermissionRepo, authz } = unrestrictAs({ pdp: [true], darkChild: false });
    await expect(service.unrestrict(PAGE_ID, userOf(ADMIN_ID))).resolves.toEqual(WRITTEN);
    expect(authz.tryCheckBulk).toHaveBeenCalledWith(ME, PAGE_EDIT);
    expect(pagePermissionRepo.deletePageAccess).toHaveBeenCalledWith(PAGE_ID, expect.anything() /* #616: the write's transaction */);
  });

  it('a PDP failure on page#edit is a 503 and nothing is deleted (never a guess)', async () => {
    const { service, pagePermissionRepo, spy } = unrestrictAs({ pdp: null });
    await expect(service.unrestrict(PAGE_ID, userOf(ADMIN_ID))).rejects.toThrow(ServiceUnavailableException);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
    expect(spy.calls).toHaveLength(0);
  });

  it('native mode decides page edit with upstream semantics (no PDP call), with no flag', async () => {
    const { service, pagePermissionRepo, authz } = unrestrictAs({
      mode: 'native',
      nativeEdit: { hasAnyRestriction: true, canAccess: true, canEdit: false },
    });
    const err = await service.unrestrict(PAGE_ID, userOf(ADMIN_ID)).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(refusalCodeOf(err)).toBe('actor_cannot_edit');
    expect(authz.tryCheckBulk).not.toHaveBeenCalled();
    expect(pagePermissionRepo.canUserEditPage).toHaveBeenCalledWith(ADMIN_ID, PAGE_ID);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
  });

  it('native mode refuses an exposed sub-page too (409), with no flag', async () => {
    const { service, pagePermissionRepo } = unrestrictAs({ mode: 'native', darkChild: true });
    await expect(service.unrestrict(PAGE_ID, userOf(ADMIN_ID))).rejects.toThrow(ConflictException);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
  });

  it('an unrestricted page is a no-op before A3: no PDP page#edit, no child probe, nothing deleted (#703)', async () => {
    const { service, pagePermissionRepo, contentChecks, spy } = unrestrictAs({ accessSeq: undefined, pdp: [false], darkChild: true });
    await expect(service.unrestrict(PAGE_ID, userOf(ADMIN_ID))).resolves.toMatchObject({
      effect: { restrictedBefore: false, restrictedAfter: false },
    });
    await expect(
      service.preview({ pageId: PAGE_ID, action: 'unrestrict' } as RestrictionPreviewDto, userOf(ADMIN_ID)),
    ).resolves.toMatchObject({ outcome: 'noop' });
    expect(contentChecks()).toHaveLength(0);
    expect(spy.calls.some((c) => c.sql.includes('from "pages" as "c"'))).toBe(false);
    expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
  });

  it('the space-admin gate still runs first: a writer is Forbidden before any coverage check', async () => {
    const { service, contentChecks } = unrestrictAs({ role: 'writer' });
    await expect(service.unrestrict(PAGE_ID, userOf(WRITER_ID))).rejects.toThrow(ForbiddenException);
    expect(contentChecks()).toHaveLength(0);
  });

  describe('the preview mirrors the write, whatever flag it carries', () => {
    const previewAs = (service: PageRestrictionService, extra: object = {}, user = userOf(ADMIN_ID)) =>
      service.preview({ pageId: PAGE_ID, action: 'unrestrict', ...extra } as RestrictionPreviewDto, user);

    it.each([[{}], [{ requireActorCoverage: false }], [{ requireActorCoverage: true }]])(
      '%j: page#edit denied → refused actor_cannot_edit, nothing deleted',
      async (extra) => {
        const { service, pagePermissionRepo, authz } = unrestrictAs({ pdp: [false], accessSeq: [{ id: ACCESS_ID }] });
        await expect(previewAs(service, extra)).resolves.toMatchObject({ outcome: 'refused', code: 'actor_cannot_edit' });
        expect(authz.tryCheckBulk).toHaveBeenCalledWith(ME, PAGE_EDIT);
        expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
      },
    );

    it('a view-less space admin → refused actor_cannot_edit', async () => {
      const { service } = unrestrictAs({ role: undefined, pdpAdmin: true, pdp: [false], accessSeq: [{ id: ACCESS_ID }] });
      await expect(previewAs(service)).resolves.toMatchObject({ outcome: 'refused', code: 'actor_cannot_edit' });
    });

    it('an unrestricted direct sub-page → refused exposes_subpages', async () => {
      const { service } = unrestrictAs({ pdp: [true], darkChild: true, accessSeq: [{ id: ACCESS_ID }] });
      await expect(previewAs(service)).resolves.toMatchObject({ outcome: 'refused', code: 'exposes_subpages' });
    });

    it('a PDP failure on page#edit is a 503, as the write answers', async () => {
      const { service } = unrestrictAs({ pdp: null, accessSeq: [{ id: ACCESS_ID }] });
      await expect(previewAs(service)).rejects.toThrow(ServiceUnavailableException);
    });

    it('covered and clean → not refused (the delete ran, then rolled back)', async () => {
      const { service, pagePermissionRepo } = unrestrictAs({ pdp: [true], accessSeq: [{ id: ACCESS_ID }] });
      // The spy's ACL re-read cannot model the delete, so the effect reads as a no-op: what matters is not refused.
      await expect(previewAs(service)).resolves.toMatchObject({ outcome: expect.stringMatching(/^(would_apply|noop)$/) });
      expect(pagePermissionRepo.deletePageAccess).toHaveBeenCalledTimes(1); // ran, then rolled back
    });
  });
});

describe('page-restriction DTO validation (class-validator rejects malformed bodies)', () => {
  const props = (errs: { property: string }[]) => errs.map((e) => e.property);

  // Invariant: a page id must be a UUID — a malformed id never reaches the service/outbox.
  it('RestrictPageDto rejects a non-uuid pageId', async () => {
    const errs = await validate(plainToInstance(RestrictPageDto, { pageId: 'not-a-uuid' }));
    expect(props(errs)).toContain('pageId');
  });

  it('RestrictPageDto accepts a valid uuid pageId', async () => {
    const errs = await validate(plainToInstance(RestrictPageDto, { pageId: PAGE_ID }));
    expect(errs).toHaveLength(0);
  });

  // Invariant: the permission role vocabulary is exactly {reader, writer} — an unknown role is rejected
  // so it can never be projected to an unintended SpiceDB relation.
  it('AddPagePermissionDto rejects an unknown permission role', async () => {
    const errs = await validate(
      plainToInstance(AddPagePermissionDto, {
        pageId: PAGE_ID,
        role: 'owner',
        userIds: [TARGET_USER],
      }),
    );
    expect(props(errs)).toContain('role');
  });

  // Invariant: every subject id in a grant must be a UUID (each: true) — a malformed member id is rejected.
  it('AddPagePermissionDto rejects a malformed uuid inside userIds', async () => {
    const errs = await validate(
      plainToInstance(AddPagePermissionDto, {
        pageId: PAGE_ID,
        role: 'reader',
        userIds: ['nope'],
      }),
    );
    expect(props(errs)).toContain('userIds');
  });

  it('AddPagePermissionDto accepts a well-formed grant', async () => {
    const errs = await validate(
      plainToInstance(AddPagePermissionDto, {
        pageId: PAGE_ID,
        role: 'writer',
        userIds: [TARGET_USER],
        groupIds: [TARGET_GROUP],
      }),
    );
    expect(errs).toHaveLength(0);
  });

  it('UpdatePagePermissionDto rejects an unknown role', async () => {
    const errs = await validate(
      plainToInstance(UpdatePagePermissionDto, {
        pageId: PAGE_ID,
        role: 'superadmin',
        userId: TARGET_USER,
      }),
    );
    expect(props(errs)).toContain('role');
  });

  // #486: the grantee batch is capped (the platform relay's 256) on every add/remove id list.
  it.each([
    ['AddPagePermissionDto', AddPagePermissionDto, 'userIds'],
    ['AddPagePermissionDto', AddPagePermissionDto, 'groupIds'],
    ['RemovePagePermissionDto', RemovePagePermissionDto, 'userIds'],
    ['RemovePagePermissionDto', RemovePagePermissionDto, 'groupIds'],
  ] as const)('%s caps %s at MAX_PAGE_GRANTEES (256 ok, 257 rejected)', async (_n, cls, field) => {
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const body = (n: number) => ({ pageId: PAGE_ID, role: 'reader', [field]: ids(n) });
    expect(MAX_PAGE_GRANTEES).toBe(256);
    expect(await validate(plainToInstance(cls as any, body(MAX_PAGE_GRANTEES)))).toHaveLength(0);
    expect(props(await validate(plainToInstance(cls as any, body(MAX_PAGE_GRANTEES + 1))))).toContain(field);
  });

  // #486 A3: the coverage flag is a strict boolean (a form-encoded "true" must not read as set) and optional.
  it('RemoveRestrictionDto accepts an optional boolean requireActorCoverage and rejects a string', async () => {
    expect(await validate(plainToInstance(RemoveRestrictionDto, { pageId: PAGE_ID }))).toHaveLength(0);
    expect(
      await validate(plainToInstance(RemoveRestrictionDto, { pageId: PAGE_ID, requireActorCoverage: true })),
    ).toHaveLength(0);
    const errs = await validate(plainToInstance(RemoveRestrictionDto, { pageId: PAGE_ID, requireActorCoverage: 'true' }));
    expect(props(errs)).toContain('requireActorCoverage');
  });

  it('RemovePagePermissionDto rejects a malformed uuid inside groupIds', async () => {
    const errs = await validate(
      plainToInstance(RemovePagePermissionDto, {
        pageId: PAGE_ID,
        groupIds: ['x'],
      }),
    );
    expect(props(errs)).toContain('groupIds');
  });
});

describe('PageRestrictionController (auth guard + delegation)', () => {
  // Invariant: the write surface requires authentication — the controller is guarded by JwtAuthGuard.
  it('is protected by JwtAuthGuard', () => {
    const guards = Reflect.getMetadata('__guards__', PageRestrictionController) ?? [];
    expect(guards).toContain(JwtAuthGuard);
  });

  const makeController = () => {
    const service = {
      restrict: jest.fn(async () => undefined),
      unrestrict: jest.fn(async () => undefined),
      addPermission: jest.fn(async () => undefined),
      removePermission: jest.fn(async () => undefined),
      updatePermission: jest.fn(async () => undefined),
    };
    return { controller: new PageRestrictionController(service as any), service };
  };

  it('restrict delegates (pageId, user) to the service and returns {restricted:true}', async () => {
    const { controller, service } = makeController();
    const admin = userOf(ADMIN_ID);
    await expect(
      controller.restrict({ pageId: PAGE_ID } as RestrictPageDto, admin),
    ).resolves.toEqual({ restricted: true });
    expect(service.restrict).toHaveBeenCalledWith(PAGE_ID, admin, {}); // #616: + the optional compare (none sent)
  });

  it('remove-restriction delegates and returns {restricted:false}', async () => {
    const { controller, service } = makeController();
    const admin = userOf(ADMIN_ID);
    await expect(
      controller.removeRestriction({ pageId: PAGE_ID } as RemoveRestrictionDto, admin),
    ).resolves.toEqual({ restricted: false });
    expect(service.unrestrict).toHaveBeenCalledWith(PAGE_ID, admin, {});
  });

  // #673: A3 is unconditional, so the flag never reaches the service — whatever a caller sends, the service decides.
  it.each([[undefined], [false], [true]])(
    'remove-restriction ignores requireActorCoverage=%p (accepted for rolling-deploy compatibility, never forwarded)',
    async (flag) => {
      const { controller, service } = makeController();
      const admin = userOf(ADMIN_ID);
      await controller.removeRestriction({ pageId: PAGE_ID, requireActorCoverage: flag } as RemoveRestrictionDto, admin);
      expect(service.unrestrict).toHaveBeenLastCalledWith(PAGE_ID, admin, {});
      const v = 'a'.repeat(64);
      await controller.removeRestriction(
        { pageId: PAGE_ID, requireActorCoverage: flag, expectedVersion: v } as RemoveRestrictionDto,
        admin,
      );
      expect(service.unrestrict).toHaveBeenLastCalledWith(PAGE_ID, admin, { expectedVersion: v });
    },
  );

  it('add-permission delegates the dto + user and returns {success:true}', async () => {
    const { controller, service } = makeController();
    const admin = userOf(ADMIN_ID);
    const dto = { pageId: PAGE_ID, role: 'reader', userIds: [TARGET_USER] } as AddPagePermissionDto;
    await expect(controller.addPermission(dto, admin)).resolves.toEqual({ success: true });
    expect(service.addPermission).toHaveBeenCalledWith(dto, admin);
  });

  // Invariant: the space-admin gate lives in the service, so a Forbidden it raises propagates out of
  // the controller (the controller must not swallow it into a success response).
  it('propagates a ForbiddenException raised by the service gate', async () => {
    const { controller, service } = makeController();
    service.addPermission.mockRejectedValueOnce(new ForbiddenException('nope'));
    await expect(
      controller.addPermission(
        { pageId: PAGE_ID, role: 'reader', userIds: [TARGET_USER] } as AddPagePermissionDto,
        userOf(READER_ID),
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});

describe('PageRestrictionService — socket.io restriction cache (#501)', () => {
  // The notifications plane caches "does this space have any restriction" for 30 s and sends tree/comment
  // events to the WHOLE space room while it says no. A space's first restriction must drop that entry.
  it('invalidates the space restriction cache when a page becomes restricted', async () => {
    const ws = { invalidateSpaceRestrictionCache: jest.fn(async () => undefined) };
    const { service } = makeService({ role: 'admin', accessSeq: [undefined, { id: ACCESS_ID }], ws });
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    expect(ws.invalidateSpaceRestrictionCache).toHaveBeenCalledWith(SPACE_ID);
  });

  it('does not touch the cache when the page was already restricted (nothing written)', async () => {
    const ws = { invalidateSpaceRestrictionCache: jest.fn(async () => undefined) };
    const { service } = makeService({ role: 'admin', accessSeq: [{ id: ACCESS_ID }], ws });
    await service.restrict(PAGE_ID, userOf(ADMIN_ID));
    expect(ws.invalidateSpaceRestrictionCache).not.toHaveBeenCalled();
  });

  it('a cache failure never fails the restrict (the entry just expires in 30 s)', async () => {
    const ws = { invalidateSpaceRestrictionCache: jest.fn(async () => { throw new Error('redis down'); }) };
    const { service } = makeService({ role: 'admin', accessSeq: [undefined, { id: ACCESS_ID }], ws });
    await expect(service.restrict(PAGE_ID, userOf(ADMIN_ID))).resolves.toEqual(WRITTEN);
  });
});

describe('PageRestrictionService — no write leaves a page visible to nobody (#1172)', () => {
  const admin = userOf(ADMIN_ID);
  const childProbe = (q: SpyQuery) => q.sql.includes('from "pages" as "c"');
  const lineageWalk = (q: SpyQuery) => q.sql.includes('with recursive anc');

  describe('restrict → 409 hides_subpages', () => {
    const restrictAs = (opts: Parameters<typeof makeService>[0] = {}) =>
      makeService({ role: 'admin', mode: 'remote', accessSeq: [undefined, { id: ACCESS_ID }], ...opts });

    it('refuses while a direct sub-page has no restriction: coded 409 body, rolled back, no grant written', async () => {
      const { service, pagePermissionRepo, spy } = restrictAs({ darkChild: true });
      const err = await service.restrict(PAGE_ID, admin).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(refusalCodeOf(err)).toBe('hides_subpages');
      expect(err.getResponse()).toMatchObject({ code: 'hides_subpages' });
      // The blocker may be in the trash, where the page tree does not show it: the text says how to clear it.
      expect(err.getResponse().message).toMatch(/in the trash counts too, so restore and restrict it, or delete it permanently/);
      // Restoring a trashed sub-page opens it to the whole space until it is restricted: the text says so.
      expect(err.getResponse().message).toMatch(/ Restoring makes it, and the sub-pages trashed with it, readable to everyone in the space until each is restricted\.$/);
      expect(pagePermissionRepo.insertPagePermissions).not.toHaveBeenCalled();
      expect(spy.tx).toEqual(['begin', 'rollback']); // the page_access insert is undone with the transaction
      const probe = spy.calls.find(childProbe)!;
      expect(probe.sql).not.toContain('deleted_at'); // trashed children count: they can be restored
      expect(probe.parameters[0]).toBe(PAGE_ID);
    });

    it('probes the children AFTER its own page_access insert (so it holds the workspace lock g0 takes)', async () => {
      const { service, pagePermissionRepo, spy } = restrictAs({ darkChild: true });
      let probesBeforeInsert = -1;
      pagePermissionRepo.insertPageAccess.mockImplementation(async () => {
        probesBeforeInsert = spy.calls.filter(childProbe).length;
        return { id: ACCESS_ID };
      });
      await service.restrict(PAGE_ID, admin).catch(() => undefined);
      expect(probesBeforeInsert).toBe(0);
      expect(spy.calls.filter(childProbe)).toHaveLength(1);
    });

    it('applies when every direct sub-page carries its own restriction (control)', async () => {
      const { service, pagePermissionRepo } = restrictAs({ darkChild: false });
      await expect(service.restrict(PAGE_ID, admin)).resolves.toEqual(WRITTEN);
      expect(pagePermissionRepo.insertPagePermissions).toHaveBeenCalled();
    });

    it('an already-restricted page stays a no-op: no probe, nothing written', async () => {
      const { service, pagePermissionRepo, spy } = restrictAs({ darkChild: true, accessSeq: [{ id: ACCESS_ID }] });
      await expect(service.restrict(PAGE_ID, admin)).resolves.toEqual(WRITTEN);
      expect(pagePermissionRepo.insertPageAccess).not.toHaveBeenCalled();
      expect(spy.calls.filter(childProbe)).toHaveLength(0);
    });

    it('the preview reports the same refusal and writes nothing', async () => {
      const { service, spy } = restrictAs({ darkChild: true });
      await expect(
        service.preview({ pageId: PAGE_ID, action: 'restrict' } as RestrictionPreviewDto, admin),
      ).resolves.toMatchObject({ outcome: 'refused', code: 'hides_subpages' });
      expect(spy.tx).toEqual(['begin', 'rollback']);
    });
  });

  describe('unrestrict → 409 hides_page', () => {
    const unrestrictAs = (opts: Parameters<typeof makeService>[0] = {}) =>
      makeService({ role: 'admin', mode: 'remote', accessSeq: [{ id: ACCESS_ID }], pdp: [true], ...opts });

    it.each(['restricted', 'incomplete'] as const)(
      'refuses under a %s lineage (an incomplete walk fails closed): coded 409, nothing deleted, rolled back',
      async (lineage) => {
        const { service, pagePermissionRepo, spy } = unrestrictAs({ lineage });
        const err = await service.unrestrict(PAGE_ID, admin).catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect(refusalCodeOf(err)).toBe('hides_page');
        expect(err.getResponse()).toMatchObject({ code: 'hides_page' });
        expect(pagePermissionRepo.deletePageAccess).not.toHaveBeenCalled();
        expect(spy.tx).toEqual(['begin', 'rollback']);
        const walk = spy.calls.find(lineageWalk)!;
        expect(walk.parameters).toContain(PAGE_ID);
        expect(walk.parameters).toContain(WS_ID); // the walk is pinned to the page's workspace
      },
    );

    it('walks the lineage under the ACL lock AND the workspace lock g0/g2 take (a delete fires no guard)', async () => {
      const { service, spy } = unrestrictAs({ lineage: 'restricted' });
      await service.unrestrict(PAGE_ID, admin).catch(() => undefined);
      const at = (needle: string) => spy.calls.findIndex((c) => c.sql.includes(needle));
      const acl = at('pg_advisory_xact_lock(616616');
      const ws = at('pg_advisory_xact_lock(485485');
      expect(acl).toBeGreaterThanOrEqual(0);
      expect(ws).toBeGreaterThan(acl);
      expect(spy.calls[ws].parameters).toEqual([WS_ID]);
      expect(spy.calls.findIndex(lineageWalk)).toBeGreaterThan(ws);
    });

    it('applies on a root page (control)', async () => {
      const { service, pagePermissionRepo } = unrestrictAs({ lineage: 'open' });
      await expect(service.unrestrict(PAGE_ID, admin)).resolves.toEqual(WRITTEN);
      expect(pagePermissionRepo.deletePageAccess).toHaveBeenCalled();
    });

    it('order: actor_cannot_edit first (before the lock, no tree read), then hides_page, then exposes_subpages', async () => {
      const cannotEdit = unrestrictAs({ pdp: [false], lineage: 'restricted', darkChild: true });
      const e1 = await cannotEdit.service.unrestrict(PAGE_ID, admin).catch((e) => e);
      expect(refusalCodeOf(e1)).toBe('actor_cannot_edit');
      expect(cannotEdit.spy.calls).toHaveLength(0);

      const both = unrestrictAs({ lineage: 'restricted', darkChild: true });
      expect(refusalCodeOf(await both.service.unrestrict(PAGE_ID, admin).catch((e) => e))).toBe('hides_page');

      const childOnly = unrestrictAs({ lineage: 'open', darkChild: true });
      const e3 = await childOnly.service.unrestrict(PAGE_ID, admin).catch((e) => e);
      expect(refusalCodeOf(e3)).toBe('exposes_subpages');
      expect(e3.getResponse()).toMatchObject({ code: 'exposes_subpages' });
    });

    it('an unrestricted page stays a no-op before any check', async () => {
      const { service, spy } = unrestrictAs({ accessSeq: [undefined], lineage: 'restricted' });
      await expect(service.unrestrict(PAGE_ID, admin)).resolves.toEqual(WRITTEN);
      expect(spy.calls.filter(lineageWalk)).toHaveLength(0);
    });

    it('the preview reports the same refusal', async () => {
      const { service } = unrestrictAs({ lineage: 'incomplete' });
      await expect(
        service.preview({ pageId: PAGE_ID, action: 'unrestrict' } as RestrictionPreviewDto, admin),
      ).resolves.toMatchObject({ outcome: 'refused', code: 'hides_page' });
    });
  });

  describe('the space tree refetch event after each committed ACL write', () => {
    const EVENT = { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE_ID };
    const wsWith = (spy: () => { tx: string[] }, emit?: jest.Mock) => {
      const seen: string[][] = [];
      const ws = {
        invalidateSpaceRestrictionCache: jest.fn(async () => undefined),
        emitToSpaceExceptUsers:
          emit ??
          jest.fn(async () => {
            seen.push([...spy().tx]); // the transaction's state at the moment of the emit
          }),
      };
      return { ws, seen };
    };
    const build = (opts: Parameters<typeof makeService>[0], emit?: jest.Mock) => {
      let built: ReturnType<typeof makeService>;
      const { ws, seen } = wsWith(() => built.spy, emit);
      built = makeService({ role: 'admin', mode: 'remote', ...opts, ws });
      return { ...built, ws, seen };
    };
    // Every one of the five writes, each with a real before/after ACL, is in page-restriction.audit.spec.ts.
    it('restrict: emits the data-free event once, to the whole space room, after the commit', async () => {
      const { service, ws, seen, spy } = build({ accessSeq: [undefined, { id: ACCESS_ID }] });
      await service.restrict(PAGE_ID, admin);
      expect(spy.tx).toEqual(['begin', 'commit']);
      expect(ws.emitToSpaceExceptUsers).toHaveBeenCalledTimes(1);
      expect(ws.emitToSpaceExceptUsers).toHaveBeenCalledWith(SPACE_ID, [], EVENT);
      expect(seen).toEqual([['begin', 'commit']]);
    });

    it.each([
      ['a refusal (hides_subpages)', { accessSeq: [undefined, { id: ACCESS_ID }], darkChild: true }, (s: PageRestrictionService) => s.restrict(PAGE_ID, admin)],
      ['a refusal (hides_page)', { accessSeq: [{ id: ACCESS_ID }], lineage: 'restricted' as const }, (s: PageRestrictionService) => s.unrestrict(PAGE_ID, admin)],
      ['a no-op', { accessSeq: [{ id: ACCESS_ID }] }, (s: PageRestrictionService) => s.restrict(PAGE_ID, admin)],
      ['a preview', { accessSeq: [undefined, { id: ACCESS_ID }] }, (s: PageRestrictionService) => s.preview({ pageId: PAGE_ID, action: 'restrict' } as RestrictionPreviewDto, admin)],
      ['a 403', { accessSeq: [{ id: ACCESS_ID }], pdpAdmin: false }, (s: PageRestrictionService) => s.unrestrict(PAGE_ID, admin)],
    ])('emits nothing on %s', async (_n, opts, run) => {
      const { service, ws } = build(opts);
      await run(service).catch(() => undefined);
      expect(ws.emitToSpaceExceptUsers).not.toHaveBeenCalled();
    });

    it.each([
      ['rejects', jest.fn(async () => { throw new Error('socket plane down'); })],
      ['throws synchronously', jest.fn(() => { throw new Error('no server'); })],
    ])('an emit that %s never fails the committed write', async (_n, emit) => {
      const { service } = build({ accessSeq: [undefined, { id: ACCESS_ID }] }, emit);
      await expect(service.restrict(PAGE_ID, admin)).resolves.toEqual(WRITTEN);
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it('no socket plane (the collaboration app): the write still applies', async () => {
      const { service } = makeService({ role: 'admin', mode: 'remote', accessSeq: [undefined, { id: ACCESS_ID }] });
      await expect(service.restrict(PAGE_ID, admin)).resolves.toEqual(WRITTEN);
    });

    // The settle interceptor opens the deferral before the handler and drains it once the PDP settle resolved: the
    // event must wait for that drain, or a narrowed member's re-read beats the relay and keeps the page.
    it('inside a settled request: held until the settle drains it, then sent once', async () => {
      const { service, ws } = build({ accessSeq: [undefined, { id: ACCESS_ID }] });
      await ClsServiceManager.getClsService().run(async () => {
        const deferral = openSettleDeferral();
        expect(deferral).not.toBeNull();
        await service.restrict(PAGE_ID, admin);
        expect(ws.emitToSpaceExceptUsers).not.toHaveBeenCalled(); // committed, but not yet settled
        drainSettleDeferral(deferral);
        drainSettleDeferral(deferral);
      });
      expect(ws.emitToSpaceExceptUsers).toHaveBeenCalledTimes(1);
      expect(ws.emitToSpaceExceptUsers).toHaveBeenCalledWith(SPACE_ID, [], EVENT);
    });

    it('inside a settled request: a refusal queues nothing for the drain', async () => {
      const { service, ws } = build({ accessSeq: [undefined, { id: ACCESS_ID }], darkChild: true });
      await ClsServiceManager.getClsService().run(async () => {
        const deferral = openSettleDeferral();
        await service.restrict(PAGE_ID, admin).catch(() => undefined);
        expect(deferral?.queued).toHaveLength(0);
        drainSettleDeferral(deferral);
      });
      expect(ws.emitToSpaceExceptUsers).not.toHaveBeenCalled();
    });

    // The deferral only works because every one of the five writes is a route the interceptor settles.
    it.each(['restrict', 'removeRestriction', 'addPermission', 'removePermission', 'updatePermission'])(
      'PageRestrictionController.%s is a narrowing route (its emit waits for a settle)',
      (handler) => {
        expect(NARROWING_ROUTES.has(`PageRestrictionController.${handler}`)).toBe(true);
      },
    );
  });
});
