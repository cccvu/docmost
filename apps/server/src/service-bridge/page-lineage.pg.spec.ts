import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import {
  requirePg,
  uuid,
  mkReadModelPg,
  bootstrapSchema,
  mkReadModelDb,
  createReadModelTables,
} from './read-model-pg.testkit';
import { grantHoldersForPage, pagesGrantedToUser, parentsWithGrantedChildren } from './page-lineage';

/**
 * Real-Postgres proof of the page-local grant reads (`grantHoldersForPage`, `pagesGrantedToUser`,
 * `parentsWithGrantedChildren`) that realtime page events and the sidebar (`authz/page-list/`, its own pg spec)
 * intersect with the PDP's view answer under a restricted lineage. Lives in the `docmost-authz-pg` CI lane;
 * self-skips without AUTHZ_TEST_PG_URL.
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

const R = uuid(20); // restricted parent
const C1 = uuid(21); // granted to U directly (and to F, another workspace's user)
const C2 = uuid(22); // granted to GROUP (V)
const C3 = uuid(23); // restricted, no grant to U or V
const C4 = uuid(24); // granted to U only through a group of another workspace
const C5 = uuid(25); // granted to U only through a deleted group
const OPEN_CHILD = uuid(26); // no restriction of its own (pre-dates the no-open-child rule)
const G1 = uuid(41); // child of C1, granted to X only
const G2 = uuid(42); // child of C2, trashed, granted to U

d('page grant reads on real Postgres', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;

  const page = (id: string, parent: string | null, ws = WS) =>
    pg`insert into pages (id, space_id, parent_page_id, workspace_id, position, slug_id, title)
       values (${id}, ${SPACE}, ${parent}, ${ws}, ${id}, ${id.slice(-4)}, ${id})`;
  const restrict = async (pageId: string, ws = WS) =>
    (await pg`insert into page_access (page_id, workspace_id) values (${pageId}, ${ws}) returning id`)[0].id as string;
  const grant = (accessId: string, who: { userId?: string; groupId?: string }) =>
    pg`insert into page_permissions (page_access_id, user_id, group_id, role)
       values (${accessId}, ${who.userId ?? null}, ${who.groupId ?? null}, 'reader')`;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 4);
    await createReadModelTables(pg);
    await pg`create table users (id uuid primary key, workspace_id uuid)`;
    await pg`create table groups (id uuid primary key, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`create table group_users (id uuid primary key default gen_random_uuid(), user_id uuid not null, group_id uuid not null)`;
    db = mkReadModelDb(appPg);

    for (const u of [U, V, X]) await pg`insert into users values (${u}, ${WS})`;
    await pg`insert into users values (${F}, ${FOREIGN_WS})`;
    await pg`insert into groups values (${GROUP}, ${WS}, null), (${FOREIGN_GROUP}, ${FOREIGN_WS}, null), (${DELETED_GROUP}, ${WS}, now())`;
    await pg`insert into group_users (user_id, group_id) values
      (${V}, ${GROUP}), (${U}, ${FOREIGN_GROUP}), (${U}, ${DELETED_GROUP})`;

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
    await page(G1, C1);
    await grant(await restrict(G1), { userId: X });
    await page(G2, C2);
    await pg`update pages set deleted_at = now() where id = ${G2}`;
    await grant(await restrict(G2), { userId: U });
  });

  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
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

  describe('parentsWithGrantedChildren', () => {
    it('a parent counts only for a live child whose own restriction grants the user', async () => {
      expect(await parentsWithGrantedChildren(db as never, X, [C1, C2])).toEqual([C1]);
      expect(await parentsWithGrantedChildren(db as never, U, [C1, C2])).toEqual([]); // G2 is trashed
      expect(await parentsWithGrantedChildren(db as never, V, [R])).toEqual([R]);
      expect(await parentsWithGrantedChildren(db as never, F, [R])).toEqual([]);
      expect(await parentsWithGrantedChildren(db as never, U, [])).toEqual([]);
    });
  });

  it('every grant read gives the same answer for the same rows', async () => {
    const pages = [C1, C2, C3, C4, C5, OPEN_CHILD];
    const users = [U, V, X, F];
    const expected: Record<string, string[]> = { [U]: [C1], [V]: [C2], [X]: [C3], [F]: [] };
    for (const u of users) {
      expect((await pagesGrantedToUser(db as never, u, pages)).sort()).toEqual(expected[u].sort());
      expect(await parentsWithGrantedChildren(db as never, u, [R])).toEqual(expected[u].length > 0 ? [R] : []);
      for (const p of pages) {
        expect(await grantHoldersForPage(db as never, p, users)).toEqual(
          Object.keys(expected).filter((k) => expected[k].includes(p)),
        );
      }
    }
  });
});
