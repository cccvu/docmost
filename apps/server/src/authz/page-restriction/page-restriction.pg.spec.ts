import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { PageRestrictionService } from './page-restriction.service';
import {
  requirePg,
  uuid,
  mkReadModelPg,
  bootstrapSchema,
  mkReadModelDb,
  createReadModelTables,
} from '../../service-bridge/read-model-pg.testkit';

/**
 * Real-Postgres proof of the page-restriction self-dealing SQL (#486). The unit spec
 * (`page-restriction.service.spec.ts`) pins these statements through a Kysely spy, which cannot tell a correct
 * correlated subquery from a wrong one — so the queries that decide a refusal run here against real tables:
 *   - A3: EVERY unrestrict (#673: with or without `requireActorCoverage`) is refused (409) while a DIRECT sub-page has
 *     no `page_access` row of its own — a trashed one included (it can be restored) — and allowed when every direct
 *     child is restricted, whatever lies deeper; the dark-subtree procedure (restrict the child, then lift the
 *     parent) leaves the child restricted, and works for a trashed child (restrict accepts it, through the real
 *     upstream `PageRepo.findById`, which reads trashed rows);
 *   - A1: a grant or re-role naming a group the actor belongs to is refused, found through `group_users`;
 *   - A2: restricting under a restricted ancestor keeps the actor nothing (upstream's recursive
 *     `hasRestrictedAncestor`, read-only), and asks the PDP nothing;
 *   - `updatePermission`: a subject with no grant is a 404; a grant is re-roled in place;
 *   - #1172: no restrict or unrestrict leaves a page visible to nobody — restrict 409s `hides_subpages` over an
 *     unrestricted direct child (trashed included), unrestrict 409s `hides_page` under a restricted or unwalkable
 *     lineage; the Access tab's read answers the same predicates (parity over a set of tree shapes); bottom-up
 *     restrict then top-down unrestrict goes through.
 *
 * The upstream `PagePermissionRepo` is the real one (its SQL is part of what is under test); the PDP, the space
 * ability and the page lookup are stubs. Lives in the `docmost-authz-pg` CI lane, which collects
 * `src/(service-bridge|authz)/**.pg.spec.ts`; self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('page-restriction');

const SCHEMA = 'page_restriction_pg_spec';
const WS = uuid(100);
const SPACE = uuid(1);
const ACTOR = uuid(10);
const OTHER = uuid(11);
const MY_GROUP = uuid(60);
const THEIR_GROUP = uuid(61);

d('PageRestrictionService self-dealing SQL on real Postgres (#486)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let svc: PageRestrictionService;
  /** The same service over the REAL upstream `PageRepo` (its `findById` is what a trashed page must get through). */
  let svcRealPages: PageRestrictionService;
  let pdpAnswer: boolean[] | null;
  const pdpCalls: unknown[] = [];
  const actor = { id: ACTOR, workspaceId: WS } as any;

  const page = (
    id: string,
    parent: string | null,
    opts: { trashed?: boolean } = {},
  ) =>
    pg`insert into pages (id, space_id, parent_page_id, workspace_id, deleted_at)
       values (${id}, ${SPACE}, ${parent}, ${WS}, ${opts.trashed ? pg`now()` : null})`;
  const restrictRow = (pageId: string) =>
    pg`insert into page_access (page_id, workspace_id, space_id, access_level) values (${pageId}, ${WS}, ${SPACE}, 'members')`;
  const isRestricted = async (pageId: string) =>
    (await pg`select 1 from page_access where page_id = ${pageId}`).length > 0;
  const grants = (pageId: string) =>
    pg<{ userId: string | null; groupId: string | null; role: string }[]>`
      select pp.user_id as "userId", pp.group_id as "groupId", pp.role
        from page_permissions pp join page_access pa on pa.id = pp.page_access_id
       where pa.page_id = ${pageId} order by pp.role`;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 2);
    appPg = mkReadModelPg(SCHEMA, 4);
    await createReadModelTables(pg);
    // Columns the upstream repo writes that the shared read-model kit does not carry, plus group membership.
    await pg`alter table page_access add column space_id uuid, add column access_level varchar,
             add column creator_id uuid, add column created_at timestamptz not null default now(),
             add column updated_at timestamptz not null default now()`;
    await pg`alter table page_permissions add column added_by_id uuid,
             add column updated_at timestamptz not null default now()`;
    await pg`create table group_users (user_id uuid not null, group_id uuid not null, primary key (user_id, group_id))`;
    // #797: INV-4's settle fence reads the max committed outbox position (empty here: nothing is projected).
    await pg`create table authz_outbox (xact_id xid8 not null default pg_current_xact_id(), id bigserial not null)`;
    // The rest of upstream `PageRepo.findById`'s base fields, so the real repo can run here.
    await pg`alter table pages add column cover_photo varchar, add column is_locked boolean not null default false,
             add column is_base boolean not null default false, add column contributor_ids uuid[]`;
    await pg`insert into group_users (user_id, group_id) values (${ACTOR}, ${MY_GROUP}), (${OTHER}, ${THEIR_GROUP})`;
    db = mkReadModelDb(appPg);

    const permissionRepo = new PagePermissionRepo(
      db as any,
      {} as any,
      {} as any,
    );
    const pageRepo = {
      findById: async (id: string) =>
        db
          .selectFrom('pages')
          .select(['id', 'spaceId', 'workspaceId', 'parentPageId'])
          .where('id', '=', id)
          .executeTakeFirst(),
    };
    const spaceAbility = {
      createForUser: async () => ({ cannot: () => false }),
    };
    const authz = {
      tryCheckBulk: async (subject: unknown, checks: unknown[]) => {
        // #542: remote mode's space-admin gate (`authorize`) asks space#administer first. It is not under test
        // here (the unit spec pins it), so it always allows and is kept out of `pdpCalls`/`pdpAnswer`.
        const [c] = checks as Array<{ permission: string; resourceType: string }>;
        if (checks.length === 1 && c.permission === 'administer' && c.resourceType === 'space') return [true];
        // #797 INV-4's ceiling (space view + workspace admin_cascade, then the settled page check) is not under test
        // here either (page-grant-ceiling.pg.spec.ts is): it allows, outside `pdpCalls`/`pdpAnswer`.
        // #1172: the Access tab read's `userAccess` (page view + edit, one bulk read) is not under test here either.
        const pageRead = checks.length === 2 && checks.every((x) => (x as { resourceType: string }).resourceType === 'page');
        if (pageRead) return [true, true];
        const ceiling = checks.some((x) => (x as { permission: string }).permission === 'admin_cascade');
        if (ceiling || (checks.length === 1 && c.resourceType === 'page' && c.permission === 'view')) {
          return checks.map(() => true);
        }
        pdpCalls.push({ subject, checks });
        return pdpAnswer;
      },
      settleProjection: async () => ({ status: 'confirmed' as const }),
    };
    svc = new PageRestrictionService(
      db as any,
      pageRepo as any,
      permissionRepo,
      spaceAbility as any,
      'remote',
      authz as any,
    );
    svcRealPages = new PageRestrictionService(
      db as any,
      new PageRepo(db as any, {} as any, {} as any),
      permissionRepo,
      spaceAbility as any,
      'remote',
      authz as any,
    );
  });

  afterAll(async () => {
    await appPg?.end({ timeout: 5 });
    await pg?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await pg`truncate pages, page_access, page_permissions`;
    pdpAnswer = [true];
    pdpCalls.length = 0;
  });

  describe('A3: every unrestrict (#486, #673)', () => {
    const P = uuid(200);
    const C1 = uuid(201);
    const C2 = uuid(202);
    const G = uuid(203);

    it('refuses (409) while a direct sub-page is unrestricted, and leaves the restriction in place', async () => {
      await page(P, null);
      await page(C1, P);
      await page(C2, P);
      await restrictRow(P);
      await restrictRow(C1); // C2 is dark: locked only through P
      await expect(
        svc.unrestrict(P, actor),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await isRestricted(P)).toBe(true);
    });

    it('counts a TRASHED unrestricted sub-page (a restore would expose it)', async () => {
      await page(P, null);
      await page(C1, P, { trashed: true });
      await restrictRow(P);
      await expect(
        svc.unrestrict(P, actor),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await isRestricted(P)).toBe(true);
    });

    it('allows it when every direct sub-page is restricted — an unrestricted GRANDchild sits behind its restricted parent', async () => {
      await page(P, null);
      await page(C1, P);
      await page(G, C1); // unrestricted, but still locked through C1 after P is lifted
      await restrictRow(P);
      await restrictRow(C1);
      await svc.unrestrict(P, actor);
      expect(await isRestricted(P)).toBe(false);
      expect(await isRestricted(C1)).toBe(true);
    });

    it('allows a leaf page', async () => {
      await page(P, null);
      await restrictRow(P);
      await svc.unrestrict(P, actor);
      expect(await isRestricted(P)).toBe(false);
    });

    it('ignores other pages’ children (the subquery is correlated to THIS page)', async () => {
      const Q = uuid(210);
      await page(P, null);
      await page(Q, null);
      await page(C1, Q); // an unrestricted child of a DIFFERENT page
      await restrictRow(P);
      await svc.unrestrict(P, actor);
      expect(await isRestricted(P)).toBe(false);
    });

    it('an already-unrestricted page is a no-op, with or without a version: a retry is not refused by its ordinary sub-pages (#703)', async () => {
      await page(P, null);
      await page(C1, P); // an ordinary (unrestricted) sub-page: A3's 409 would fire if it ran
      const { version } = await svc.preview({ pageId: P, action: 'unrestrict' } as never, actor);
      await expect(svc.unrestrict(P, actor)).resolves.toMatchObject({ version, effect: { restrictedAfter: false } });
      await expect(svc.unrestrict(P, actor, { expectedVersion: version })).resolves.toMatchObject({ version });
      await expect(svc.preview({ pageId: P, action: 'unrestrict' } as never, actor)).resolves.toMatchObject({
        outcome: 'noop',
        version,
      });
      expect(await isRestricted(P)).toBe(false);
    });

    it('refuses (403) when the actor cannot edit the page, before looking at children', async () => {
      pdpAnswer = [false];
      await page(P, null);
      await restrictRow(P);
      await expect(
        svc.unrestrict(P, actor),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await isRestricted(P)).toBe(true);
    });

    it('#673: a flag-less call (the native route) is refused (409) over an unrestricted sub-page — no break-glass, rows unchanged', async () => {
      await page(P, null);
      await page(C1, P);
      await restrictRow(P);
      await pg`insert into page_permissions (page_access_id, user_id, role)
               select id, ${OTHER}, 'writer' from page_access where page_id = ${P}`;
      const rows = async () => ({
        access: await pg`select id, page_id from page_access order by id`,
        perms: await pg`select id, page_access_id, user_id, group_id, role from page_permissions order by id`,
      });
      const before = await rows();
      await expect(svc.unrestrict(P, actor)).rejects.toMatchObject({ status: 409 });
      await expect(
        svc.unrestrict(P, actor, { requireActorCoverage: false } as never), // a stale caller's explicit opt-out
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await rows()).toEqual(before);
    });

    it('the dark-subtree procedure: restrict the sub-page, then lift the parent — the sub-page stays restricted', async () => {
      await page(P, null);
      await page(C1, P);
      await restrictRow(P);
      await expect(svc.unrestrict(P, actor)).rejects.toBeInstanceOf(ConflictException);
      // Restricting C1 under a restricted P keeps the actor nothing (A2) and asks the PDP nothing.
      pdpCalls.length = 0;
      await svc.restrict(C1, actor);
      expect(pdpCalls).toEqual([]);
      expect(await isRestricted(C1)).toBe(true);
      await svc.unrestrict(P, actor);
      expect(await isRestricted(P)).toBe(false);
      expect(await isRestricted(C1)).toBe(true);
      expect(await grants(C1)).toEqual([]);
    });

    it('the procedure includes a TRASHED sub-page: restrict accepts it (upstream findById reads trashed rows), then the parent lifts', async () => {
      // The recovery runbook says "restrict each unrestricted direct child first, trashed ones included": that only
      // works if restrict accepts a page with deleted_at set. Through the real upstream PageRepo, not the stub.
      await page(P, null);
      await page(C1, P, { trashed: true });
      await page(C2, P);
      await restrictRow(P);
      await restrictRow(C2);
      await expect(svcRealPages.unrestrict(P, actor)).rejects.toBeInstanceOf(ConflictException); // the trashed child counts
      await svcRealPages.restrict(C1, actor);
      expect(await isRestricted(C1)).toBe(true);
      await svcRealPages.unrestrict(P, actor);
      expect(await isRestricted(P)).toBe(false);
      expect(await isRestricted(C1)).toBe(true);
      expect((await pg`select deleted_at from pages where id = ${C1}`)[0].deleted_at).not.toBeNull(); // still trashed
    });
  });

  describe('A1: no self-grant through a group', () => {
    const P = uuid(300);

    it('refuses a grant to a group the actor belongs to, and writes nothing', async () => {
      await page(P, null);
      await restrictRow(P);
      await expect(
        svc.addPermission(
          { pageId: P, groupIds: [MY_GROUP], role: 'writer' } as any,
          actor,
        ),
      ).rejects.toMatchObject({ response: { code: 'self_grant' } });
      expect(await grants(P)).toEqual([]);
    });

    it('a group the actor is not in passes A1, then INV-6 refuses it (#797: per-user grants only), writing nothing', async () => {
      await page(P, null);
      await restrictRow(P);
      await expect(
        svc.addPermission(
          { pageId: P, groupIds: [THEIR_GROUP], role: 'reader' } as any,
          actor,
        ),
      ).rejects.toMatchObject({ response: { code: 'group_grant_not_allowed_on_restricted_page' } });
      expect(await grants(P)).toEqual([]);
    });

    it('refuses re-roling a group grant the actor belongs to', async () => {
      await page(P, null);
      await restrictRow(P);
      await pg`insert into page_permissions (page_access_id, group_id, role)
               select id, ${MY_GROUP}, 'reader' from page_access where page_id = ${P}`;
      await expect(
        svc.updatePermission(
          { pageId: P, groupId: MY_GROUP, role: 'writer' } as any,
          actor,
        ),
      ).rejects.toMatchObject({ response: { code: 'self_grant' } });
      expect(await grants(P)).toEqual([
        { userId: null, groupId: MY_GROUP, role: 'reader' },
      ]);
    });
  });

  describe('A2: restrict under a restricted ancestor', () => {
    it('keeps the actor nothing and asks the PDP nothing', async () => {
      const A = uuid(400);
      const P = uuid(401);
      await page(A, null);
      await page(P, A);
      await restrictRow(A);
      await svc.restrict(P, actor);
      expect(await isRestricted(P)).toBe(true);
      expect(await grants(P)).toEqual([]);
      expect(pdpCalls).toEqual([]);
    });

    it('keeps reader for an actor who can only view the space', async () => {
      const P = uuid(410);
      await page(P, null);
      pdpAnswer = [true, false];
      await svc.restrict(P, actor);
      expect(await grants(P)).toEqual([
        { userId: ACTOR, groupId: null, role: 'reader' },
      ]);
    });
  });

  describe('updatePermission', () => {
    const P = uuid(500);

    it('is a 404 when the subject holds no grant on the page', async () => {
      await page(P, null);
      await restrictRow(P);
      await expect(
        svc.updatePermission(
          { pageId: P, userId: OTHER, role: 'writer' } as any,
          actor,
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('re-roles an existing grant in place', async () => {
      await page(P, null);
      await restrictRow(P);
      await pg`insert into page_permissions (page_access_id, user_id, role)
               select id, ${OTHER}, 'reader' from page_access where page_id = ${P}`;
      await svc.updatePermission(
        { pageId: P, userId: OTHER, role: 'writer' } as any,
        actor,
      );
      expect(await grants(P)).toEqual([
        { userId: OTHER, groupId: null, role: 'writer' },
      ]);
    });

    it('is a 400 on an unrestricted page', async () => {
      await page(P, null);
      await expect(
        svc.updatePermission(
          { pageId: P, userId: OTHER, role: 'writer' } as any,
          actor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });
  describe('#1172: no restrict or unrestrict leaves a page visible to nobody', () => {
    const A = uuid(600);
    const P = uuid(601);
    const C = uuid(602);
    const C2 = uuid(603);
    const G = uuid(604);
    const OTHER_WS_PARENT = uuid(605);
    const codeOf = (p: Promise<unknown>) =>
      p.then(
        () => 'applied',
        (e) => `${(e as { getStatus?: () => number }).getStatus?.() ?? 'error'}:${(e as { getResponse?: () => { code?: string } }).getResponse?.()?.code ?? ''}`,
      );

    describe('restrict → 409 hides_subpages', () => {
      it('refuses over an unrestricted direct child, and writes nothing', async () => {
        await page(P, null);
        await page(C, P);
        expect(await codeOf(svc.restrict(P, actor))).toBe('409:hides_subpages');
        expect(await isRestricted(P)).toBe(false);
        expect(await pg`select 1 from page_permissions`).toHaveLength(0);
      });

      it('counts a TRASHED unrestricted child (a restore would bring it back dark)', async () => {
        await page(P, null);
        await page(C, P, { trashed: true });
        expect(await codeOf(svc.restrict(P, actor))).toBe('409:hides_subpages');
        expect(await isRestricted(P)).toBe(false);
      });

      it('applies when every direct child carries its own restriction — whatever lies deeper', async () => {
        await page(P, null);
        await page(C, P);
        await page(G, C); // unrestricted, but behind C's own restriction
        await restrictRow(C);
        expect(await codeOf(svc.restrict(P, actor))).toBe('applied');
        expect(await isRestricted(P)).toBe(true);
      });

      it('ignores other pages’ children (the probe is correlated to THIS page)', async () => {
        await page(P, null);
        await page(A, null);
        await page(C, A);
        expect(await codeOf(svc.restrict(P, actor))).toBe('applied');
      });
    });

    describe('unrestrict → 409 hides_page', () => {
      it('refuses a nested restricted page under a restricted ancestor (any depth), and deletes nothing', async () => {
        await page(A, null);
        await page(C2, A);
        await page(P, C2);
        await restrictRow(A);
        await restrictRow(C2);
        await restrictRow(P);
        expect(await codeOf(svc.unrestrict(P, actor))).toBe('409:hides_page');
        // C2's parent A is restricted too: the refusal is about any restricted ancestor, not just the parent.
        await pg`delete from page_access where page_id = ${C2}`;
        expect(await codeOf(svc.unrestrict(P, actor))).toBe('409:hides_page');
        expect(await isRestricted(P)).toBe(true);
      });

      it.each([
        ['a missing parent row', async () => page(P, uuid(699))],
        [
          'a parent in another workspace (the walk never leaves the page’s workspace)',
          async () => {
            await pg`insert into pages (id, space_id, parent_page_id, workspace_id) values (${OTHER_WS_PARENT}, ${SPACE}, null, ${uuid(101)})`;
            await page(P, OTHER_WS_PARENT);
          },
        ],
        [
          'a cycle',
          async () => {
            await page(P, A);
            await page(A, P);
          },
        ],
      ])('fails closed on an incomplete lineage walk: %s', async (_n, setup) => {
        await setup();
        await restrictRow(P);
        expect(await codeOf(svc.unrestrict(P, actor))).toBe('409:hides_page');
        expect(await isRestricted(P)).toBe(true);
        await expect(svc.restrictionInfo(P, actor)).resolves.toMatchObject({ hasInheritedRestriction: true });
      });

      it('applies once the ancestor is lifted (control)', async () => {
        await page(A, null);
        await page(P, A);
        await restrictRow(A);
        await restrictRow(P);
        expect(await codeOf(svc.unrestrict(A, actor))).toBe('applied');
        expect(await codeOf(svc.unrestrict(P, actor))).toBe('applied');
      });
    });

    describe('parity: hasUnrestrictedSubpages ⇔ restrict 409 hides_subpages ⇔ unrestrict 409 exposes_subpages', () => {
      const SHAPES: Array<[string, () => Promise<void>]> = [
        ['a leaf', async () => undefined],
        ['an open child', async () => void (await page(C, P))],
        ['a trashed open child', async () => void (await page(C, P, { trashed: true }))],
        ['a restricted child', async () => (await page(C, P), void (await restrictRow(C)))],
        ['a restricted child with an open grandchild', async () => (await page(C, P), await page(G, C), void (await restrictRow(C)))],
        ['one restricted and one open child', async () => (await page(C, P), await page(C2, P), void (await restrictRow(C)))],
        ['an open child of another page', async () => (await page(A, null), void (await page(C, A)))],
      ];

      it.each(SHAPES)('%s', async (_n, shape) => {
        await page(P, null);
        await shape();
        const info = await svc.restrictionInfo(P, actor);
        const restrict = await codeOf(svc.restrict(P, actor));
        expect(restrict).toBe(info.hasUnrestrictedSubpages ? '409:hides_subpages' : 'applied');
        if (!(await isRestricted(P))) await restrictRow(P);
        const after = await svc.restrictionInfo(P, actor);
        expect(after.hasUnrestrictedSubpages).toBe(info.hasUnrestrictedSubpages);
        expect(after.hasDirectRestriction).toBe(true);
        const unrestrict = await codeOf(svc.unrestrict(P, actor));
        expect(unrestrict).toBe(info.hasUnrestrictedSubpages ? '409:exposes_subpages' : 'applied');
      });

      it('hasInheritedRestriction ⇔ unrestrict 409 hides_page', async () => {
        await page(A, null);
        await page(P, A);
        await restrictRow(P);
        for (const ancestorRestricted of [false, true]) {
          if (ancestorRestricted) await restrictRow(A);
          const info = await svc.restrictionInfo(P, actor);
          expect(info.hasInheritedRestriction).toBe(ancestorRestricted);
          const preview = await svc.preview({ pageId: P, action: 'unrestrict' } as never, actor);
          expect(preview.outcome === 'refused' && preview.code === 'hides_page').toBe(ancestorRestricted);
        }
      });
    });

    it('bottom-up restrict, then top-down unrestrict, goes through — and the wrong order is refused at each step', async () => {
      // A ─ B(C2) ─ C
      //   └ P
      await page(A, null);
      await page(C2, A);
      await page(C, C2);
      await page(P, A);
      expect(await codeOf(svc.restrict(A, actor))).toBe('409:hides_subpages');
      expect(await codeOf(svc.restrict(C2, actor))).toBe('409:hides_subpages');
      for (const id of [C, C2, P]) expect([id, await codeOf(svc.restrict(id, actor))]).toEqual([id, 'applied']);
      expect(await codeOf(svc.restrict(A, actor))).toBe('applied');

      expect(await codeOf(svc.unrestrict(C, actor))).toBe('409:hides_page');
      expect(await codeOf(svc.unrestrict(C2, actor))).toBe('409:hides_page');
      expect(await codeOf(svc.unrestrict(A, actor))).toBe('applied');
      for (const id of [C2, P, C]) expect([id, await codeOf(svc.unrestrict(id, actor))]).toEqual([id, 'applied']);
      expect(await pg`select 1 from page_access`).toHaveLength(0);
    });
  });

  describe('#1172: the Access tab’s grant list', () => {
    const P = uuid(700);
    it('lists only the page’s own grants, without e-mail or member count; empty without a restriction of its own', async () => {
      await pg`create table if not exists users (id uuid primary key, name varchar, email varchar, avatar_url varchar)`;
      await pg`create table if not exists groups (id uuid primary key, name varchar, is_default boolean not null default false)`;
      await pg`insert into users (id, name, email) values (${OTHER}, 'Other', 'other@shadow.example') on conflict do nothing`;
      // The upstream list query selects the group member count through the real GroupRepo (this spec's repo has none).
      (svc as unknown as { pagePermissionRepo: { groupRepo: unknown } }).pagePermissionRepo.groupRepo = new GroupRepo(db as never);
      await page(P, null);
      expect((await svc.listGrants({ pageId: P } as never, actor)).items).toEqual([]);
      await restrictRow(P);
      await pg`insert into page_permissions (page_access_id, user_id, role)
               select id, ${OTHER}, 'reader' from page_access where page_id = ${P}`;
      const res = await svc.listGrants({ pageId: P, limit: 1 } as never, actor);
      expect(res.items).toEqual([
        { id: OTHER, name: 'Other', avatarUrl: null, type: 'user', role: 'reader', createdAt: expect.any(Date) },
      ]);
      expect(JSON.stringify(res)).not.toContain('shadow.example');
    });

    it('follows nextCursor across 3 grants at limit 1: every grant once, in order, then no next page', async () => {
      const THIRD = uuid(12);
      await pg`create table if not exists users (id uuid primary key, name varchar, email varchar, avatar_url varchar)`;
      await pg`create table if not exists groups (id uuid primary key, name varchar, is_default boolean not null default false)`;
      await pg`insert into users (id, name) values (${OTHER}, 'Other'), (${THIRD}, 'Third') on conflict do nothing`;
      await pg`insert into groups (id, name) values (${THEIR_GROUP}, 'Their group') on conflict do nothing`;
      (svc as unknown as { pagePermissionRepo: { groupRepo: unknown } }).pagePermissionRepo.groupRepo = new GroupRepo(db as never);
      await page(P, null);
      await restrictRow(P);
      await pg`insert into page_permissions (page_access_id, user_id, group_id, role)
               select pa.id, g.user_id, g.group_id, 'reader' from page_access pa,
                 (values (${OTHER}::uuid, null::uuid), (${THIRD}::uuid, null::uuid), (null::uuid, ${THEIR_GROUP}::uuid))
                   as g(user_id, group_id)
                where pa.page_id = ${P}`;

      const seen: string[] = [];
      const cursors: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 4; i++) {
        const res = await svc.listGrants({ pageId: P, limit: 1, ...(cursor ? { cursor } : {}) } as never, actor);
        expect(res.items).toHaveLength(1);
        seen.push(res.items[0].id);
        if (!res.meta.hasNextPage) {
          expect(res.meta.nextCursor).toBeNull();
          break;
        }
        expect(typeof res.meta.nextCursor).toBe('string');
        cursor = res.meta.nextCursor!;
        cursors.push(cursor);
      }
      // Groups first, then users by grant id; each grant exactly once; the walk ends on the third page.
      expect(seen).toHaveLength(3);
      expect(seen[0]).toBe(THEIR_GROUP);
      expect(new Set(seen)).toEqual(new Set([THEIR_GROUP, OTHER, THIRD]));
      expect(new Set(cursors).size).toBe(2);
    });
  });
});
