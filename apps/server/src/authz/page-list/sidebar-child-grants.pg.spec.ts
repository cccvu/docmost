import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import {
  requirePg,
  uuid,
  mkReadModelPg,
  bootstrapSchema,
  mkReadModelDb,
  createReadModelTables,
} from '../../service-bridge/read-model-pg.testkit';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';

/**
 * Real-Postgres proof of the sidebar's child listing (`PageService.getSidebarPages` through `sidebar-child-grants.ts`)
 * in a space with no restriction rows of its own: a parent whose own lineage is restricted or unwalkable lists only the
 * children the user may view AND holds a grant on, and a filtered listing shows a child's expand arrow exactly when
 * that child's own listing would be non-empty. The root listing and a space with restriction rows stay on upstream's
 * path. Lives in the `docmost-authz-pg` CI lane;
 * self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('sidebar child grants');

const SCHEMA = 'sidebar_child_grants_pg_spec';
const WS = uuid(100);
const SPACE = uuid(1);
const U = uuid(901); // direct grants
const V = uuid(902); // through a group
const X = uuid(903); // a grant on C3 only
const GROUP = uuid(951);

const OPEN_PARENT = uuid(10);
const O1 = uuid(11);
const O2 = uuid(12);
const R = uuid(20); // restricted parent
const C1 = uuid(21); // granted to U
const C2 = uuid(22); // granted to GROUP (V)
const C3 = uuid(23); // granted to X
const OPEN_CHILD = uuid(26); // no restriction of its own (pre-dates the no-open-child rule)
const G1 = uuid(41); // child of C1, granted to X only
const G2 = uuid(42); // child of C1, trashed, granted to U
const G3 = uuid(43); // child of C2, granted to GROUP (V)
const UNWALKABLE = uuid(30); // its parent row is missing
const UC1 = uuid(31);

// Expand-arrow rows a–g: R2 is restricted, W holds a grant on every PA..PG and may view each; their children differ.
const W = uuid(904);
const GROUP_W = uuid(952);
const OTHER_SPACE = uuid(2);
const R2 = uuid(50);
const PA = uuid(51); // a: a child W may view and holds a grant on
const PB = uuid(52); // b: a child W may view but holds no grant on (c1)
const PC = uuid(53); // c: a child W holds a grant on but may not view (c2)
const PD = uuid(54); // d: a granted, viewable child that is trashed
const PE = uuid(55); // e: a child granted to W's group
const PF = uuid(56); // f: a granted, viewable child in another space
const PG = uuid(57); // g: 300 granted children, only the last viewable (several PDP rounds)
const ROWS = [PA, PB, PC, PD, PE, PF, PG];
const A1 = uuid(61);
const B1 = uuid(62);
const C2_ = uuid(63);
const D1 = uuid(64);
const E1 = uuid(65);
const F1 = uuid(66);
const G_KIDS = Array.from({ length: 300 }, (_, i) => uuid(1000 + i));

d('getSidebarPages in a space with no restriction rows of its own (real Postgres)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let pdpView: Set<string>;
  let hasRestrictions: boolean;
  let pdpCalls: string[][];

  const page = (id: string, parent: string | null, space = SPACE) =>
    pg`insert into pages (id, space_id, parent_page_id, workspace_id, position, slug_id, title)
       values (${id}, ${space}, ${parent}, ${WS}, ${id}, ${id.slice(-4)}, ${id})`;
  const restrict = async (pageId: string) =>
    (await pg`insert into page_access (page_id, workspace_id) values (${pageId}, ${WS}) returning id`)[0].id as string;
  const grant = (accessId: string, who: { userId?: string; groupId?: string }) =>
    pg`insert into page_permissions (page_access_id, user_id, group_id, role)
       values (${accessId}, ${who.userId ?? null}, ${who.groupId ?? null}, 'reader')`;

  const pagePermissionRepo = {
    hasRestrictedPagesInSpace: async () => hasRestrictions,
    filterAccessiblePageIdsWithPermissions: async (ids: string[]) => {
      pdpCalls.push(ids);
      return ids.filter((id) => pdpView.has(id)).map((id) => ({ id, canEdit: true }));
    },
  };
  // one page holds every child, so an empty listing means the whole listing
  const listing = (parent: string | undefined, userId: string) =>
    new PageService(
      new PageRepo(db as never, {} as never, {} as never),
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
    ).getSidebarPages(SPACE, { limit: 1000 } as never, parent, userId, true);
  const sidebar = async (parent: string | undefined, userId: string) =>
    (await listing(parent, userId)).items.map((p: any) => p.id).sort();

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

    for (const u of [U, V, X, W]) await pg`insert into users values (${u}, ${WS})`;
    await pg`insert into groups values (${GROUP}, ${WS}, null)`;
    await pg`insert into group_users (user_id, group_id) values (${V}, ${GROUP})`;
    await pg`insert into groups values (${GROUP_W}, ${WS}, null)`;
    await pg`insert into group_users (user_id, group_id) values (${W}, ${GROUP_W})`;

    await page(OPEN_PARENT, null);
    await page(O1, OPEN_PARENT);
    await page(O2, OPEN_PARENT);
    await page(R, null);
    await restrict(R);
    for (const c of [C1, C2, C3, OPEN_CHILD]) await page(c, R);
    await grant(await restrict(C1), { userId: U });
    await grant(await restrict(C2), { groupId: GROUP });
    await grant(await restrict(C3), { userId: X });
    await page(G1, C1);
    await grant(await restrict(G1), { userId: X });
    await page(G2, C1);
    await pg`update pages set deleted_at = now() where id = ${G2}`;
    await grant(await restrict(G2), { userId: U });
    await page(G3, C2);
    await grant(await restrict(G3), { groupId: GROUP });
    await page(UNWALKABLE, uuid(99)); // parent row missing: the walk cannot finish
    await page(UC1, UNWALKABLE);
    await grant(await restrict(UC1), { userId: U });

    await page(R2, null);
    await restrict(R2);
    for (const p of ROWS) {
      await page(p, R2);
      await grant(await restrict(p), { userId: W });
    }
    const child = async (id: string, parent: string, who: { userId?: string; groupId?: string }, space = SPACE) => {
      await page(id, parent, space);
      await grant(await restrict(id), who);
    };
    await child(A1, PA, { userId: W });
    await child(B1, PB, { userId: X });
    await child(C2_, PC, { userId: W });
    await child(D1, PD, { userId: W });
    await pg`update pages set deleted_at = now() where id = ${D1}`;
    await child(E1, PE, { groupId: GROUP_W });
    await child(F1, PF, { userId: W }, OTHER_SPACE);
    for (const g of G_KIDS) await child(g, PG, { userId: W });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  beforeEach(() => {
    hasRestrictions = false;
    pdpCalls = [];
    pdpView = new Set([O1, O2, C1, C2, C3, OPEN_CHILD, G1, G2, G3, UC1, R2, ...ROWS, A1, B1, D1, E1, F1, G_KIDS[299]]);
  });

  it('an open parent lists every child (upstream)', async () => {
    expect(await sidebar(OPEN_PARENT, X)).toEqual([O1, O2].sort());
  });

  it('the root listing is not grant-filtered', async () => {
    expect(await sidebar(undefined, X)).toEqual([OPEN_PARENT, R, R2].sort());
  });

  it('a space with restriction rows takes the PDP view alone, not the grant filter', async () => {
    hasRestrictions = true;
    expect(await sidebar(R, X)).toEqual([C1, C2, C3, OPEN_CHILD].sort());
  });

  it('a restricted parent lists only children the user may view AND holds a grant on', async () => {
    expect(await sidebar(R, U)).toEqual([C1]);
    expect(await sidebar(R, V)).toEqual([C2]);
  });

  it('PDP view alone is not enough, and a grant alone is not enough', async () => {
    expect(await sidebar(R, X)).toEqual([C3]); // X may view C1, C2 and OPEN_CHILD but holds no grant on them
    pdpView.delete(C1);
    expect(await sidebar(R, U)).toEqual([]); // U holds a grant on C1 but may not view it
  });

  it('a parent whose lineage walk cannot finish takes the same filtered path', async () => {
    expect(await sidebar(UNWALKABLE, U)).toEqual([UC1]);
    expect(await sidebar(UNWALKABLE, X)).toEqual([]);
  });

  it('a listed child keeps its expand arrow only when one of its live children is granted too', async () => {
    const forU = (await listing(R, U)).items as any[];
    expect(forU.map((p) => [p.id, p.hasChildren])).toEqual([[C1, false]]); // G1 is X's only, G2 is trashed
    const forV = (await listing(R, V)).items as any[];
    expect(forV.map((p) => [p.id, p.hasChildren])).toEqual([[C2, true]]);
    expect(await sidebar(C1, U)).toEqual([]); // what the arrow would have opened
  });

  const arrows = async (parent: string | undefined, userId: string) =>
    Object.fromEntries(((await listing(parent, userId)).items as any[]).map((p) => [p.id, p.hasChildren]));

  it('rows a–g, grant path: arrow only over a live same-space child the user may view and is granted', async () => {
    expect(await arrows(R2, W)).toEqual({
      [PA]: true,
      [PB]: false, // c1: viewable, not granted
      [PC]: false, // c2: granted, not viewable
      [PD]: false, // trashed
      [PE]: true,
      [PF]: false, // another space
      [PG]: true,
    });
  });

  it('rows a–g with restriction rows in the space: the PDP view alone decides, as the listing does', async () => {
    hasRestrictions = true;
    expect(await arrows(R2, W)).toEqual({
      [PA]: true,
      [PB]: true, // B1 is viewable: the listing takes no grant filter here
      [PC]: false,
      [PD]: false,
      [PE]: true,
      [PF]: false,
      [PG]: true,
    });
  });

  it('the PDP is asked in rounds of at most 128 children, and a decided parent drops out of later rounds', async () => {
    await listing(R2, W);
    const rounds = pdpCalls.slice(1); // [0] is the listing's own call
    expect(rounds.map((ids) => ids.length)).toEqual([128, 128, 47]); // A1, C2_, E1 and PG's 300 (its last is viewable)
    pdpCalls = [];
    pdpView.add(G_KIDS[0]);
    await listing(R2, W);
    expect(pdpCalls.slice(1)).toHaveLength(1); // every row decided in the first round
  });

  // The equivalence: in every filtered listing, a child's arrow shows exactly when its own listing is non-empty.
  it.each([false, true])('arrow(P) === getSidebarPages(P) is non-empty (restriction rows: %s)', async (rows) => {
    hasRestrictions = rows;
    const filtered = [R, R2, C1, C2, UNWALKABLE, ...ROWS];
    const parents = rows ? [undefined, ...filtered] : filtered; // without rows the root and open parents are unfiltered
    let shown = 0;
    let hidden = 0;
    for (const userId of [U, V, X, W]) {
      for (const parent of parents) {
        for (const item of (await listing(parent, userId)).items as any[]) {
          const opens = (await sidebar(item.id, userId)).length > 0;
          expect([parent, userId, item.id, item.hasChildren]).toEqual([parent, userId, item.id, opens]);
          if (opens) shown++;
          else hidden++;
        }
      }
    }
    expect(shown).toBeGreaterThan(0);
    expect(hidden).toBeGreaterThan(0);
  });
});

describe('getSidebarPages arrow source pin', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'core', 'page', 'services', 'page.service.ts'), 'utf8');

  it("decides expand arrows by each child's own listing filters, never upstream's local-mirror arrow query", () => {
    expect(src).not.toMatch(/getParentIdsWithAccessibleChildren/);
    expect(src.match(/sidebarParentsWithListableChildren\(/g)).toHaveLength(1);
  });
});

describe('getSidebarPages failure modes (query spy)', () => {
  afterEach(() => jest.restoreAllMocks());

  const LISTING: unknown[] = []; // marker: answer with the one child row
  type View = (ids: string[]) => Promise<Array<{ id: string; canEdit: boolean }>>;
  type BuildOpts = { rows?: boolean; view?: View };
  const allViewable: View = async (ids) => ids.map((id) => ({ id, canEdit: true }));
  const build = (respond: (sql: string) => unknown[], hasChildren = false, opts: BuildOpts = {}) => {
    const child = { id: 'c1', position: 'a0', parent_page_id: 'r', has_children: hasChildren };
    const spy = spyKysely((q) => {
      const rows = respond(q.sql);
      return rows === LISTING ? [child] : rows;
    });
    const repo = {
      hasRestrictedPagesInSpace: async () => opts.rows ?? false,
      filterAccessiblePageIdsWithPermissions: opts.view ?? allViewable,
    };
    const svc = new PageService(
      new PageRepo(spy.db, {} as never, {} as never),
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
  const restrictedParent = [{ id: 'r', parent_page_id: null, depth: 0, restricted: true }];

  it('a failed grant read under a restricted parent is a 503, never an empty or partial list', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const run = build((sql) => {
      if (sql.includes('with recursive anc')) return restrictedParent;
      if (sql.includes('from unnest(')) throw new Error('db down');
      return LISTING;
    });
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a failed lineage read on the parent is a 503, never the granted children alone', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const run = build((sql) => {
      if (sql.includes('with recursive anc')) throw new Error('db down');
      if (sql.includes('from unnest(')) return [{ page_id: 'c1', user_id: 'u' }];
      return LISTING;
    });
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a failed read of the listed children’s own children is a 503, never a guessed expand arrow', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const run = build((sql) => {
      if (sql.includes('with recursive anc')) return restrictedParent;
      if (sql.includes('from pages c')) throw new Error('db down');
      if (sql.includes('from unnest(')) return [{ page_id: 'c1', user_id: 'u' }];
      return LISTING;
    }, true);
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableException);
    // with restriction rows in the space: no lineage or grant read, the same 503
    const withRows = build((sql) => (sql.includes('from pages c') ? fail() : LISTING), true, { rows: true });
    await expect(withRows()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  const fail = (): never => {
    throw new Error('db down');
  };
  const grandchild = [{ id: 'g1', parent_page_id: 'c1' }];

  it('a failed grant read on the grandchildren is a 503, never a guessed expand arrow', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let grantReads = 0;
    const run = build((sql) => {
      if (sql.includes('with recursive anc')) return restrictedParent;
      if (sql.includes('from pages c')) return grandchild;
      if (sql.includes('from unnest(')) return ++grantReads > 1 ? fail() : [{ page_id: 'c1', user_id: 'u' }];
      return LISTING;
    }, true);
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(grantReads).toBe(2); // the listing's own grant read, then the arrow's
  });

  it('a PDP view that fails while deciding the arrows is a 503, never a guessed expand arrow', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let viewCalls = 0;
    const view: View = async (ids) => {
      if (++viewCalls > 1) throw new Error('pdp down');
      return ids.map((id) => ({ id, canEdit: true }));
    };
    const respond = (sql: string) => {
      if (sql.includes('with recursive anc')) return restrictedParent;
      if (sql.includes('from pages c')) return grandchild;
      if (sql.includes('from unnest(')) return [{ page_id: 'c1', user_id: 'u' }, { page_id: 'g1', user_id: 'u' }];
      return LISTING;
    };
    for (const rows of [false, true]) {
      viewCalls = 0;
      await expect(build(respond, true, { view, rows })()).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(viewCalls).toBe(2); // the listing's own view, then the arrow's
    }
  });
});
