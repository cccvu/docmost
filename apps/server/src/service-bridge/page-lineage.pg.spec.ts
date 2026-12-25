import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../core/page/services/page.service';
import {
  requirePg,
  uuid,
  mkReadModelPg,
  bootstrapSchema,
  mkReadModelDb,
  createReadModelTables,
} from './read-model-pg.testkit';
import { spyKysely } from './kysely-spy.testkit';
import { grantHoldersForPage, pagesGrantedToUser } from './page-lineage';

/**
 * Real-Postgres proof of the page-local grant reads (`grantHoldersForPage`, `pagesGrantedToUser`) that realtime page
 * events and the sidebar intersect with the PDP's view answer under a restricted lineage, and of the sidebar's child
 * listing (`PageService.getSidebarPages`) in a space with no restriction rows of its own: a parent whose own lineage
 * is restricted or unwalkable lists only the children the user may view AND holds a grant on. Lives in the
 * `docmost-authz-pg` CI lane; self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('page grants');

const SCHEMA = 'page_lineage_grants_pg_spec';
const WS = uuid(100);
const FOREIGN_WS = uuid(200);
const SPACE = uuid(1);
const U = uuid(901); // direct grants
const V = uuid(902); // through a group
const X = uuid(903); // no grant
const F = uuid(904); // a user of another workspace with a grant row
const GROUP = uuid(951);
const FOREIGN_GROUP = uuid(952);
const DELETED_GROUP = uuid(953);

const OPEN_PARENT = uuid(10);
const R = uuid(20); // restricted parent
const C1 = uuid(21); // granted to U directly (and to F, another workspace's user)
const C2 = uuid(22); // granted to GROUP (V)
const C3 = uuid(23); // restricted, no grant to U or V
const C4 = uuid(24); // granted to U only through a group of another workspace
const C5 = uuid(25); // granted to U only through a deleted group
const OPEN_CHILD = uuid(26); // no restriction of its own (pre-dates the no-open-child rule)
const UNWALKABLE = uuid(30); // its parent row is missing
const UC1 = uuid(31);
const O1 = uuid(11);
const O2 = uuid(12);

d('page grant reads and the sidebar on real Postgres', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let pdpView: Set<string>;

  const page = (id: string, parent: string | null, ws = WS) =>
    pg`insert into pages (id, space_id, parent_page_id, workspace_id, position, slug_id, title)
       values (${id}, ${SPACE}, ${parent}, ${ws}, ${id}, ${id.slice(-4)}, ${id})`;
  const restrict = async (pageId: string, ws = WS) =>
    (await pg`insert into page_access (page_id, workspace_id) values (${pageId}, ${ws}) returning id`)[0].id as string;
  const grant = (accessId: string, who: { userId?: string; groupId?: string }) =>
    pg`insert into page_permissions (page_access_id, user_id, group_id, role)
       values (${accessId}, ${who.userId ?? null}, ${who.groupId ?? null}, 'reader')`;

  const pagePermissionRepo = {
    hasRestrictedPagesInSpace: async () => false,
    filterAccessiblePageIdsWithPermissions: async (ids: string[]) =>
      ids.filter((id) => pdpView.has(id)).map((id) => ({ id, canEdit: true })),
    getParentIdsWithAccessibleChildren: async (ids: string[]) => ids,
  };
  const service = () => {
    const pageRepo = new PageRepo(db as never, {} as never, {} as never);
    return new PageService(
      pageRepo,
      pagePermissionRepo as never,
      {} as never,
      db as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  };
  const sidebar = async (parent: string, userId: string) =>
    (await service().getSidebarPages(SPACE, { limit: 50 } as never, parent, userId, true)).items.map((p: any) => p.id);

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); // PAGE_LINEAGE_INCOMPLETE for UNWALKABLE
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 4);
    await createReadModelTables(pg);
    await pg`alter table pages add column is_base boolean not null default false`;
    await pg`create table users (id uuid primary key, workspace_id uuid)`;
    await pg`create table groups (id uuid primary key, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`create table group_users (id uuid primary key default gen_random_uuid(), user_id uuid not null, group_id uuid not null)`;
    db = mkReadModelDb(appPg);

    for (const u of [U, V, X]) await pg`insert into users values (${u}, ${WS})`;
    await pg`insert into users values (${F}, ${FOREIGN_WS})`;
    await pg`insert into groups values (${GROUP}, ${WS}, null), (${FOREIGN_GROUP}, ${FOREIGN_WS}, null), (${DELETED_GROUP}, ${WS}, now())`;
    await pg`insert into group_users (user_id, group_id) values
      (${V}, ${GROUP}), (${U}, ${FOREIGN_GROUP}), (${U}, ${DELETED_GROUP})`;

    await page(OPEN_PARENT, null);
    await page(O1, OPEN_PARENT);
    await page(O2, OPEN_PARENT);
    await page(R, null);
    await restrict(R);
    for (const c of [C1, C2, C3, C4, C5, OPEN_CHILD]) await page(c, R);
    const a1 = await restrict(C1);
    await grant(a1, { userId: U });
    await grant(a1, { userId: F });
    await grant(await restrict(C2), { groupId: GROUP });
    await grant(await restrict(C3), { userId: X });
    await grant(await restrict(C4), { groupId: FOREIGN_GROUP });
    await grant(await restrict(C5), { groupId: DELETED_GROUP });
    await page(UNWALKABLE, uuid(99)); // parent row missing: the walk cannot finish
    await page(UC1, UNWALKABLE);
    await grant(await restrict(UC1), { userId: U });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  beforeEach(() => {
    pdpView = new Set([O1, O2, C1, C2, C3, C4, C5, OPEN_CHILD, UC1]);
  });

  describe('grantHoldersForPage', () => {
    it('a direct user grant and a group grant, within the page’s workspace', async () => {
      expect(await grantHoldersForPage(db as never, C1, [U, V, X])).toEqual([U]);
      expect(await grantHoldersForPage(db as never, C2, [U, V, X])).toEqual([V]);
    });

    it('another workspace’s user with a grant row is excluded', async () => {
      expect(await grantHoldersForPage(db as never, C1, [F])).toEqual([]);
    });

    it('a group of another workspace, or a deleted group, grants nothing', async () => {
      expect(await grantHoldersForPage(db as never, C4, [U])).toEqual([]);
      expect(await grantHoldersForPage(db as never, C5, [U])).toEqual([]);
    });

    it('a page with no restriction of its own has no grant holders; no candidates is empty', async () => {
      expect(await grantHoldersForPage(db as never, OPEN_CHILD, [U, V, X])).toEqual([]);
      expect(await grantHoldersForPage(db as never, C1, [])).toEqual([]);
    });
  });

  describe('pagesGrantedToUser', () => {
    const ALL = [C1, C2, C3, C4, C5, OPEN_CHILD];
    it('direct and group grants only', async () => {
      expect(await pagesGrantedToUser(db as never, U, ALL)).toEqual([C1]);
      expect(await pagesGrantedToUser(db as never, V, ALL)).toEqual([C2]);
      expect(await pagesGrantedToUser(db as never, X, ALL)).toEqual([C3]);
    });

    it('another workspace’s user gets nothing, even with a grant row', async () => {
      expect(await pagesGrantedToUser(db as never, F, ALL)).toEqual([]);
    });
  });

  describe('getSidebarPages in a space with no restriction rows of its own', () => {
    it('an open parent lists every child (upstream)', async () => {
      expect((await sidebar(OPEN_PARENT, X)).sort()).toEqual([O1, O2].sort());
    });

    it('a restricted parent lists only children the user may view AND holds a grant on', async () => {
      expect(await sidebar(R, U)).toEqual([C1]);
      expect(await sidebar(R, V)).toEqual([C2]);
    });

    it('PDP view alone is not enough, and a grant alone is not enough', async () => {
      pdpView.delete(C1);
      expect(await sidebar(R, U)).toEqual([]);
    });

    it('a parent whose lineage walk cannot finish takes the same filtered path', async () => {
      expect(await sidebar(UNWALKABLE, U)).toEqual([UC1]);
      expect(await sidebar(UNWALKABLE, X)).toEqual([]);
    });
  });
});

describe('getSidebarPages failure modes (query spy)', () => {
  afterEach(() => jest.restoreAllMocks());

  const child = { id: 'c1', position: 'a0', parent_page_id: 'r', has_children: false };
  const build = (respond: (sql: string) => unknown[]) => {
    const spy = spyKysely((q) => respond(q.sql));
    const repo = {
      hasRestrictedPagesInSpace: async () => false,
      filterAccessiblePageIdsWithPermissions: async (ids: string[]) => ids.map((id) => ({ id, canEdit: true })),
      getParentIdsWithAccessibleChildren: async (ids: string[]) => ids,
    };
    const pageRepo = new PageRepo(spy.db, {} as never, {} as never);
    const svc = new PageService(
      pageRepo,
      repo as never,
      {} as never,
      spy.db,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return () => svc.getSidebarPages('s', { limit: 50 } as never, 'r', 'u', true);
  };

  it('a failed grant read under a restricted parent is a 503, never an empty or partial list', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const run = build((sql) => {
      if (sql.includes('with recursive anc')) return [{ id: 'r', parent_page_id: null, depth: 0, restricted: true }];
      if (sql.includes('from page_access pa')) throw new Error('db down');
      return [child];
    });
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a failed lineage read on the parent takes the filtered path (granted children only)', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const run = build((sql) => {
      if (sql.includes('with recursive anc')) throw new Error('db down');
      if (sql.includes('from page_access pa')) return [];
      return [child];
    });
    await expect(run()).resolves.toMatchObject({ items: [] });
  });
});
