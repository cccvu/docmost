import { Logger } from '@nestjs/common';
import { User } from '@docmost/db/types/entity.types';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { PageRestrictionService } from './page-restriction.service';
import {
  AddPagePermissionDto,
  RemovePagePermissionDto,
  RestrictionPreviewDto,
  UpdatePagePermissionDto,
} from './dto';
import { aclVersionOf } from './acl-state';

/**
 * #503 — every APPLIED native page-ACL write emits exactly one domain-audit row, after its transaction commits;
 * a no-op, a refusal, a busy engine and a preview emit nothing; a broken sink never fails the committed write; and
 * the service works with no sink at all (the collaboration app's wiring).
 * #673 — the exception: a write REFUSED as self-dealing (`self_grant`, `actor_cannot_edit`) emits exactly one
 * `page.acl_write_refused` row (ids only), from the real write and never from its preview, and still answers 403
 * whatever the sink does.
 */
const PAGE_ID = '11111111-1111-4111-8111-111111111111';
const SPACE_ID = '22222222-2222-4222-8222-222222222222';
const WS_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TARGET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const GROUP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ACCESS_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const admin = { id: ADMIN_ID } as unknown as User;

type Grant = { userId: string | null; groupId: string | null; role: string };
type Sink = { log: jest.Mock };

function make(opts: {
  role?: 'admin' | 'reader';
  mode?: 'native' | 'remote';
  restricted?: boolean;
  grants?: Grant[];
  /** The ACL the post-write re-read sees; defaults to the state before (a no-op). */
  after?: { restricted: boolean; grants: Grant[] };
  failOn?: (q: SpyQuery) => unknown;
  inGroup?: boolean;
  /** `tryCheckBulk`'s answer (null = PDP unavailable); all-true by default. */
  pdp?: boolean[] | null;
  /** A direct sub-page with no restriction of its own (A3 `exposes_subpages`). */
  darkChild?: boolean;
  /** Whether `updatePermission` finds the grant row; yes by default. */
  grantRow?: boolean;
  nativeCanEdit?: boolean;
  /** The audit sink; `null` = none injected (the collab app). A recording sink by default. */
  audit?: Sink | null;
  /** #1172: the socket.io plane (its tree-refetch emit); none by default. */
  ws?: { invalidateSpaceRestrictionCache: jest.Mock; emitToSpaceExceptUsers: jest.Mock };
}) {
  let reads = 0;
  // #797 INV-4: on a page that stays restricted, the admin actor holds a writer grant of its own (unless the world
  // names the actor's grant itself), so its grants are within the ceiling — page-grant-ceiling.spec.ts covers it.
  const withActor = !opts.after || opts.after.restricted;
  const withActorGrant = (grants: Grant[]): Grant[] =>
    withActor && !grants.some((g) => g.userId === ADMIN_ID)
      ? [...grants, { userId: ADMIN_ID, groupId: null, role: 'writer' }]
      : grants;
  const aclRows = (restricted: boolean, grants: Grant[]) => {
    if (!restricted) return [];
    const all = withActorGrant(grants);
    return all.length
      ? all.map((g) => ({ accessId: ACCESS_ID, ...g }))
      : [{ accessId: ACCESS_ID, userId: null, groupId: null, role: null }];
  };
  const spy = spyKysely((q) => {
    const fail = opts.failOn?.(q);
    if (fail) throw fail;
    if (q.sql.includes('from page_access pa left join page_permissions')) {
      reads++;
      if (reads > 1 && opts.after) return aclRows(opts.after.restricted, opts.after.grants);
      return aclRows(opts.restricted ?? true, opts.grants ?? []);
    }
    if (q.sql.includes('from "group_users"')) return opts.inGroup ? [{ groupId: GROUP }] : [];
    if (q.sql.includes('from "page_permissions"')) {
      // The locked grant row carries the role the ACL read shows for it (#797 re-checks that they agree).
      const role = (opts.grants ?? []).find((g) => g.userId === TARGET)?.role ?? 'reader';
      return opts.grantRow === false ? [] : [{ id: 'perm-1', role }];
    }
    if (q.sql.includes('from "pages" as "c"')) return opts.darkChild ? [{ id: 'child' }] : [];
    // #1172: a root page (no restricted ancestor), so unrestrict's hides_page check passes.
    if (q.sql.includes('with recursive anc')) return [{ id: PAGE_ID, parentPageId: null, depth: 0, restricted: true }];
    return [];
  });
  const page = { id: PAGE_ID, spaceId: SPACE_ID, workspaceId: WS_ID, title: 'Secret title zq9' };
  const repo = {
    findPageAccessByPageId: jest.fn(async () => ((opts.restricted ?? true) ? { id: ACCESS_ID } : undefined)),
    insertPageAccess: jest.fn(async () => ({ id: ACCESS_ID })),
    insertPagePermissions: jest.fn(async () => undefined),
    deletePageAccess: jest.fn(async () => undefined),
    deletePagePermissionsByUserIds: jest.fn(async () => undefined),
    deletePagePermissionsByGroupIds: jest.fn(async () => undefined),
    hasRestrictedAncestor: jest.fn(async () => false),
    canUserEditPage: jest.fn(async () => ({
      hasAnyRestriction: true,
      canAccess: true,
      canEdit: opts.nativeCanEdit ?? true,
    })),
  };
  const spaceAbility = new SpaceAbilityFactory({
    getUserSpaceRoles: async () => [{ userId: ADMIN_ID, role: opts.role ?? 'admin' }],
  } as never);
  // The sink records the transaction's state at the moment it is called: it must be AFTER the commit.
  const txAtLog: string[][] = [];
  const audit: Sink | undefined =
    opts.audit === null
      ? undefined
      : (opts.audit ?? {
          log: jest.fn(() => {
            txAtLog.push([...spy.tx]);
          }),
        });
  const service = new PageRestrictionService(
    spy.db,
    { findById: jest.fn(async () => page) } as never,
    repo as never,
    spaceAbility,
    opts.mode ?? 'native',
    {
      tryCheckBulk: jest.fn(async (_s: unknown, c: unknown[]) => {
        // Remote mode's space-admin gate (#542) allows unless the PDP is down; `pdp` answers A2/A3's checks.
        const gate = c.length === 1 && (c[0] as { permission: string }).permission === 'administer';
        if (gate) return opts.pdp === null ? null : [true];
        return opts.pdp === undefined ? c.map(() => true) : opts.pdp;
      }),
    } as never,
    opts.ws as never,
    audit as never,
  );
  return { service, spy, repo, audit, txAtLog };
}

const reader = (userId: string): Grant => ({ userId, groupId: null, role: 'reader' });
/** The ACL `make` serves for a page that stays restricted: the world's grants plus the actor's own writer grant. */
const withAdmin = (s: { restricted: boolean; grants: Grant[] }) => ({
  ...s,
  grants: [...s.grants, { userId: ADMIN_ID, groupId: null, role: 'writer' }],
});
const addDto = (b: Partial<AddPagePermissionDto> = {}) =>
  ({ pageId: PAGE_ID, role: 'reader', userIds: [TARGET], ...b }) as AddPagePermissionDto;
const removeDto = (b: Partial<RemovePagePermissionDto> = {}) =>
  ({ pageId: PAGE_ID, userIds: [TARGET], ...b }) as RemovePagePermissionDto;
const updateDto = (b: Partial<UpdatePagePermissionDto> = {}) =>
  ({ pageId: PAGE_ID, role: 'writer', userId: TARGET, ...b }) as UpdatePagePermissionDto;

describe('page-ACL domain audit (#503)', () => {
  it('restrict → one page.restricted row, after the commit, with the self-grant and retained role', async () => {
    const { service, audit, txAtLog } = make({
      restricted: false,
      after: { restricted: true, grants: [{ userId: ADMIN_ID, groupId: null, role: 'writer' }] },
    });
    await service.restrict(PAGE_ID, admin);
    expect(audit!.log).toHaveBeenCalledTimes(1);
    expect(txAtLog).toEqual([['begin', 'commit']]);
    expect(audit!.log).toHaveBeenCalledWith({
      event: 'page.restricted',
      resourceType: 'page',
      resourceId: PAGE_ID,
      spaceId: SPACE_ID,
      changes: { before: { restricted: false }, after: { restricted: true } },
      metadata: {
        surface: 'engine',
        operation: 'restricted',
        added: [{ userId: ADMIN_ID, role: 'writer' }],
        changed: [],
        removed: [],
        retainedRole: 'writer',
      },
    });
  });

  it('unrestrict → one page.restriction_removed row listing the cascaded grants', async () => {
    const { service, audit, txAtLog } = make({ grants: [reader(TARGET)], after: { restricted: false, grants: [] } });
    await service.unrestrict(PAGE_ID, admin);
    expect(audit!.log).toHaveBeenCalledTimes(1);
    expect(txAtLog).toEqual([['begin', 'commit']]);
    expect(audit!.log.mock.calls[0][0]).toMatchObject({
      event: 'page.restriction_removed',
      resourceId: PAGE_ID,
      spaceId: SPACE_ID,
      changes: { before: { restricted: true }, after: { restricted: false } },
      metadata: { surface: 'engine', operation: 'unrestricted', removed: [{ userId: TARGET, role: 'reader' }] },
    });
  });

  it('add → one page.permission_added (granted) row', async () => {
    const { service, audit, txAtLog } = make({ after: { restricted: true, grants: [reader(TARGET)] } });
    await service.addPermission(addDto(), admin);
    expect(audit!.log).toHaveBeenCalledTimes(1);
    expect(txAtLog).toEqual([['begin', 'commit']]);
    expect(audit!.log.mock.calls[0][0]).toMatchObject({
      event: 'page.permission_added',
      metadata: { surface: 'engine', operation: 'granted', added: [{ userId: TARGET, role: 'reader' }], changed: [], removed: [] },
    });
  });

  it('update → one page.permission_added (role_changed) row', async () => {
    const { service, audit, txAtLog } = make({
      grants: [reader(TARGET)],
      after: { restricted: true, grants: [{ ...reader(TARGET), role: 'writer' }] },
    });
    await service.updatePermission(updateDto(), admin);
    expect(audit!.log).toHaveBeenCalledTimes(1);
    expect(txAtLog).toEqual([['begin', 'commit']]);
    expect(audit!.log.mock.calls[0][0]).toMatchObject({
      event: 'page.permission_added',
      metadata: {
        surface: 'engine',
        operation: 'role_changed',
        added: [],
        changed: [{ userId: TARGET, fromRole: 'reader', toRole: 'writer' }],
        removed: [],
      },
    });
  });

  it('remove → one page.permission_removed (revoked) row', async () => {
    const { service, audit, txAtLog } = make({ grants: [reader(TARGET)], after: { restricted: true, grants: [] } });
    await service.removePermission(removeDto(), admin);
    expect(audit!.log).toHaveBeenCalledTimes(1);
    expect(txAtLog).toEqual([['begin', 'commit']]);
    expect(audit!.log.mock.calls[0][0]).toMatchObject({
      event: 'page.permission_removed',
      metadata: { surface: 'engine', operation: 'revoked', removed: [{ userId: TARGET, role: 'reader' }] },
    });
  });

  it('no row carries the page title', async () => {
    const { service, audit } = make({ after: { restricted: true, grants: [reader(TARGET)] } });
    await service.addPermission(addDto(), admin);
    expect(JSON.stringify(audit!.log.mock.calls)).not.toContain('zq9');
  });

  describe('a write that changes nothing emits no row', () => {
    it.each<[string, Parameters<typeof make>[0], (s: PageRestrictionService) => Promise<unknown>]>([
      ['restrict on an already-restricted page (early return)', { restricted: true }, (s) => s.restrict(PAGE_ID, admin)],
      [
        'restrict on an already-restricted page (in-transaction, with expectedVersion)',
        { restricted: true },
        (s) => s.restrict(PAGE_ID, admin, { expectedVersion: '*' }),
      ],
      ['unrestrict on an unrestricted page', { restricted: false }, (s) => s.unrestrict(PAGE_ID, admin)],
      ['a re-grant with the same role', { grants: [reader(TARGET)] }, (s) => s.addPermission(addDto(), admin)],
      ['removing a non-grantee', { grants: [] }, (s) => s.removePermission(removeDto(), admin)],
      [
        'a re-role to the role already held',
        { grants: [{ ...reader(TARGET), role: 'writer' }] },
        (s) => s.updatePermission(updateDto(), admin),
      ],
    ])('%s', async (_l, world, op) => {
      const { service, audit } = make(world);
      await op(service);
      expect(audit!.log).not.toHaveBeenCalled();
    });
  });

  describe('a refused or failed write emits no row', () => {
    const stale = 'b'.repeat(64);
    const busy = (q: SpyQuery) =>
      q.sql.includes('pg_advisory_xact_lock') ? Object.assign(new Error('busy'), { code: '55P03' }) : undefined;
    const wouldApply = { after: { restricted: true, grants: [reader(TARGET)] } };
    it.each<[string, Parameters<typeof make>[0], (s: PageRestrictionService) => Promise<unknown>, number]>([
      ['not a space admin (403, before the page is authorized)', { role: 'reader', ...wouldApply }, (s) => s.addPermission(addDto(), admin), 403],
      [
        'unrestrict exposing a sub-page (409 exposes_subpages)',
        { darkChild: true, after: { restricted: false, grants: [] } },
        (s) => s.unrestrict(PAGE_ID, admin),
        409,
      ],
      [
        'update of a non-grantee (404 grant_not_found)',
        { grantRow: false, ...wouldApply },
        (s) => s.updatePermission(updateDto(), admin),
        404,
      ],
      ['add on an unrestricted page (400 not_restricted)', { restricted: false, ...wouldApply }, (s) => s.addPermission(addDto(), admin), 400],
      [
        'a stale expectedVersion (412)',
        wouldApply,
        (s) => s.addPermission(addDto({ expectedVersion: stale }), admin),
        412,
      ],
      [
        'the PDP is unavailable (503)',
        { mode: 'remote', restricted: false, pdp: null, after: { restricted: true, grants: [] } },
        (s) => s.restrict(PAGE_ID, admin),
        503,
      ],
      ['a busy engine (503 engine_busy)', { failOn: busy, ...wouldApply }, (s) => s.addPermission(addDto(), admin), 503],
    ])('%s', async (_l, world, op, status) => {
      const { service, audit } = make(world);
      await expect(op(service)).rejects.toMatchObject({ status });
      expect(audit!.log).not.toHaveBeenCalled();
    });
  });

  describe('#673: a write refused as self-dealing emits exactly one page.acl_write_refused row', () => {
    const wouldApply = { after: { restricted: true, grants: [reader(TARGET)] } };
    const cases: Array<[string, Parameters<typeof make>[0], (s: PageRestrictionService) => Promise<unknown>, string, string]> = [
      ['add naming the actor', wouldApply, (s) => s.addPermission(addDto({ userIds: [ADMIN_ID] }), admin), 'add', 'self_grant'],
      [
        "add naming the actor's group",
        { inGroup: true, ...wouldApply },
        (s) => s.addPermission(addDto({ userIds: [], groupIds: [GROUP] }), admin),
        'add',
        'self_grant',
      ],
      ['update re-roling the actor', { grants: [reader(ADMIN_ID)] }, (s) => s.updatePermission(updateDto({ userId: ADMIN_ID }), admin), 'update', 'self_grant'],
      ['unrestrict, native: the actor cannot edit', { nativeCanEdit: false }, (s) => s.unrestrict(PAGE_ID, admin), 'unrestrict', 'actor_cannot_edit'],
      [
        'unrestrict, remote: the PDP denies page#edit (a view-less admin)',
        { mode: 'remote', pdp: [false] },
        (s) => s.unrestrict(PAGE_ID, admin),
        'unrestrict',
        'actor_cannot_edit',
      ],
    ];

    it.each(cases)('%s → 403, one row, nothing written', async (_l, world, op, action, reason) => {
      const { service, audit, spy, repo } = make(world);
      const err = await op(service).catch((e) => e);
      expect(err).toMatchObject({ status: 403 });
      expect(audit!.log).toHaveBeenCalledTimes(1);
      expect(audit!.log).toHaveBeenCalledWith({
        event: 'page.acl_write_refused',
        resourceType: 'page',
        resourceId: PAGE_ID,
        spaceId: SPACE_ID,
        metadata: { surface: 'engine', outcome: 'denied', action, reason },
      });
      expect(JSON.stringify(audit!.log.mock.calls)).not.toContain('zq9'); // never the title
      expect(spy.tx).toEqual([]); // refused before any transaction
      expect(repo.deletePageAccess).not.toHaveBeenCalled();
      expect(repo.insertPagePermissions).not.toHaveBeenCalled();
    });

    it.each(cases)('%s: its preview reports the refusal and emits no row', async (_l, world, _op, action, reason) => {
      const { service, audit } = make(world);
      const body: Record<string, Partial<RestrictionPreviewDto>> = {
        add: _l.includes('group') ? { action: 'add', role: 'reader', groupIds: [GROUP] } : { action: 'add', role: 'reader', userIds: [ADMIN_ID] },
        update: { action: 'update', role: 'writer', userId: ADMIN_ID },
        unrestrict: { action: 'unrestrict' },
      };
      await expect(service.preview({ pageId: PAGE_ID, ...body[action] } as RestrictionPreviewDto, admin)).resolves.toMatchObject({
        outcome: 'refused',
        code: reason,
      });
      expect(audit!.log).not.toHaveBeenCalled();
    });

    it('a sink that throws never changes the 403', async () => {
      const log = jest.fn(() => {
        throw new Error('sink down');
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const { service } = make({ nativeCanEdit: false, audit: { log } });
        const err = await service.unrestrict(PAGE_ID, admin).catch((e) => e);
        expect(err).toMatchObject({ status: 403, message: 'you can only remove the restriction from a page you can edit' });
        expect(log).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('PAGE_ACL_AUDIT_FAILED action=unrestrict'));
      } finally {
        warn.mockRestore();
      }
    });

    it('a sink that rejects never changes the 403 (and is not an unhandled rejection)', async () => {
      const log = jest.fn(async () => {
        throw new Error('sink down');
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const { service } = make({ ...wouldApply, audit: { log } });
        await expect(service.addPermission(addDto({ userIds: [ADMIN_ID] }), admin)).rejects.toMatchObject({
          status: 403,
          response: { code: 'self_grant' },
        });
        await new Promise((r) => setImmediate(r)); // drain microtasks: the rejection's .catch has run
        expect(log).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('PAGE_ACL_AUDIT_FAILED action=add'));
      } finally {
        warn.mockRestore();
      }
    });

    it('without a sink (the collaboration app), the refusal is still a 403', async () => {
      const { service } = make({ audit: null, nativeCanEdit: false });
      await expect(service.unrestrict(PAGE_ID, admin)).rejects.toMatchObject({ status: 403 });
    });
  });

  it.each<[string, Partial<RestrictionPreviewDto>, Parameters<typeof make>[0]]>([
    ['restrict', { action: 'restrict' }, { restricted: false, after: { restricted: true, grants: [] } }],
    ['unrestrict', { action: 'unrestrict' }, { grants: [reader(TARGET)], after: { restricted: false, grants: [] } }],
    ['add', { action: 'add', role: 'reader', userIds: [TARGET] }, { after: { restricted: true, grants: [reader(TARGET)] } }],
    [
      'update',
      { action: 'update', role: 'writer', userId: TARGET },
      { grants: [reader(TARGET)], after: { restricted: true, grants: [{ ...reader(TARGET), role: 'writer' }] } },
    ],
    ['remove', { action: 'remove', userIds: [TARGET] }, { grants: [reader(TARGET)], after: { restricted: true, grants: [] } }],
  ])('a %s preview that would apply emits no row', async (_l, body, world) => {
    const { service, audit } = make(world);
    await expect(service.preview({ pageId: PAGE_ID, ...body } as RestrictionPreviewDto, admin)).resolves.toMatchObject({
      outcome: 'would_apply',
    });
    expect(audit!.log).not.toHaveBeenCalled();
  });

  it('a sink that throws never fails the committed write', async () => {
    const after = { restricted: true, grants: [reader(TARGET)] };
    const { service, audit, spy } = make({
      after,
      audit: {
        log: jest.fn(() => {
          throw new Error('sink down');
        }),
      },
    });
    await expect(service.addPermission(addDto(), admin)).resolves.toMatchObject({
      version: aclVersionOf(PAGE_ID, withAdmin(after)),
    });
    expect(audit!.log).toHaveBeenCalledTimes(1);
    expect(spy.tx).toEqual(['begin', 'commit']);
  });

  it('a sink that rejects never fails the write (and is not an unhandled rejection)', async () => {
    const after = { restricted: true, grants: [reader(TARGET)] };
    const log = jest.fn(async () => {
      throw new Error('sink down');
    });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { service } = make({ after, audit: { log } });
      await expect(service.addPermission(addDto(), admin)).resolves.toMatchObject({ version: aclVersionOf(PAGE_ID, withAdmin(after)) });
      await new Promise((r) => setImmediate(r)); // drain microtasks: the rejection's .catch has run
      expect(log).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('PAGE_ACL_AUDIT_FAILED action=add'));
    } finally {
      warn.mockRestore();
    }
  });

  it('without a sink (the collaboration app), every write still works', async () => {
    const restricted = make({ audit: null, restricted: false, after: { restricted: true, grants: [] } });
    await expect(restricted.service.restrict(PAGE_ID, admin)).resolves.toMatchObject({ version: expect.any(String) });
    const added = make({ audit: null, after: { restricted: true, grants: [reader(TARGET)] } });
    await expect(added.service.addPermission(addDto(), admin)).resolves.toMatchObject({
      effect: { added: [reader(TARGET)] },
    });
  });
});

describe('#1172: the space tree refetch event follows each of the five writes, after its commit', () => {
  const EVENT = { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE_ID };
  const WRITES: Array<[string, Parameters<typeof make>[0], (s: PageRestrictionService) => Promise<unknown>]> = [
    [
      'restrict',
      { restricted: false, after: { restricted: true, grants: [{ userId: ADMIN_ID, groupId: null, role: 'writer' }] } },
      (s) => s.restrict(PAGE_ID, admin),
    ],
    ['unrestrict', { grants: [reader(TARGET)], after: { restricted: false, grants: [] } }, (s) => s.unrestrict(PAGE_ID, admin)],
    ['add', { after: { restricted: true, grants: [reader(TARGET)] } }, (s) => s.addPermission(addDto(), admin)],
    [
      'update',
      { grants: [reader(TARGET)], after: { restricted: true, grants: [{ ...reader(TARGET), role: 'writer' }] } },
      (s) => s.updatePermission(updateDto(), admin),
    ],
    ['remove', { grants: [reader(TARGET)], after: { restricted: true, grants: [] } }, (s) => s.removePermission(removeDto(), admin)],
  ];

  it.each(WRITES)('%s: one data-free event to the whole space room, emitted after the commit', async (_n, world, op) => {
    const seen: string[][] = [];
    let spyRef: { tx: string[] } | undefined;
    const ws = {
      invalidateSpaceRestrictionCache: jest.fn(async () => undefined),
      emitToSpaceExceptUsers: jest.fn(async () => void seen.push([...spyRef!.tx])),
    };
    const built = make({ ...world, ws });
    spyRef = built.spy;
    await op(built.service);
    expect(ws.emitToSpaceExceptUsers).toHaveBeenCalledTimes(1);
    expect(ws.emitToSpaceExceptUsers).toHaveBeenCalledWith(SPACE_ID, [], EVENT);
    expect(seen).toEqual([['begin', 'commit']]);
  });

  it.each([
    ['a re-grant with the same role (no-op)', { grants: [reader(TARGET)] }, (s: PageRestrictionService) => s.addPermission(addDto(), admin)],
    ['a self-grant refusal', {}, (s: PageRestrictionService) => s.addPermission(addDto({ userIds: [ADMIN_ID] }), admin)],
    ['an unrestrict exposing a sub-page', { darkChild: true }, (s: PageRestrictionService) => s.unrestrict(PAGE_ID, admin)],
  ])('none for %s', async (_n, world, op) => {
    const ws = { invalidateSpaceRestrictionCache: jest.fn(async () => undefined), emitToSpaceExceptUsers: jest.fn(async () => undefined) };
    const { service } = make({ ...world, ws });
    await op(service).catch(() => undefined);
    expect(ws.emitToSpaceExceptUsers).not.toHaveBeenCalled();
  });
});
