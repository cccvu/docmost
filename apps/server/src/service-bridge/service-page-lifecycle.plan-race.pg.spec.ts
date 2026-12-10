import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { ServicePageLifecycleService } from './service-page-lifecycle.service';
import { PageCycleGuardInstaller } from './page-cycle-guard.installer';
import {
  PageRestrictionGuardInstaller,
  RESTRICTED_SPACE_MOVE,
  RESTRICTION_STRIP,
} from './page-restriction-guard.installer';
import { PG_URL, uuid, fakeWorkspaceResolver, mkReadModelPg, bootstrapSchema, mkReadModelDb } from './read-model-pg.testkit';

/**
 * The plan-then-write race of the lifecycle facts (wiki-v2 #521): an integrator reads these FACTS, decides, and only
 * then relays the engine's own write in a separate transaction, so a write landing in between can make the facts
 * stale. These cases replay each interleaving on a real Postgres — the facts read first, the interleaved write
 * committed (or racing on the per-workspace lock), then the engine's write — and show the database guards refuse
 * the write the stale facts would have let through, with nothing changed:
 *  - move-to-space ∥ restrict: the facts saw no restricted sub-page; a sub-page is restricted before the move lands;
 *  - restore ∥ trash-parent: the facts saw a live restricted parent; it is trashed before the restore detaches.
 * The engine writes are the single statements the engine issues for those operations; the real upstream write paths
 * against the same guards are covered in `page-restriction-guard.pg.spec.ts`. Self-skips without
 * AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = PG_URL ? describe : describe.skip;

describe('real-PG lifecycle plan-race gate', () => {
  it('is not vacuous: runs against a real Postgres when the CI lane requires it', () => {
    if (process.env.AUTHZ_REQUIRE_PG === '1') expect(PG_URL).toBeTruthy();
  });
});

const SCHEMA = 'page_lifecycle_plan_race_pg_spec';
const WS = uuid(100);
const S1 = uuid(50);
const S2 = uuid(51);
const USER = uuid(900);

d('lifecycle facts, then an interleaved write, then the engine write: the guards refuse it', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  /** A second session: it holds the interleaved write's transaction open while the engine write runs. */
  let side: postgres.Sql;
  let db: Kysely<any>;
  let facts: ServicePageLifecycleService;

  const page = (id: string, parent: string | null, opts: { deleted?: boolean } = {}) => pg`
    insert into pages (id, workspace_id, space_id, parent_page_id, deleted_at, deleted_by_id)
    values (${id}, ${WS}, ${S1}, ${parent}, ${opts.deleted ? new Date() : null}, ${opts.deleted ? USER : null})`;
  const restrictSql = (id: string) =>
    `insert into page_access (page_id, workspace_id, space_id, access_level) values ('${id}', '${WS}', '${S1}', 'members')`;
  const rows = async () =>
    (
      await pg<{ id: string; spaceId: string; parentPageId: string | null; trashed: boolean }[]>`
        select id, space_id as "spaceId", parent_page_id as "parentPageId", deleted_at is not null as trashed
        from pages order by id`
    ).map((r) => ({ ...r }));
  const restricted = async () => (await pg<{ pageId: string }[]>`select page_id as "pageId" from page_access order by page_id`).map((r) => r.pageId);
  /** The constraint a rejected write raised, or 'applied'. */
  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => 'applied',
      (e) => (e as { constraint_name?: string }).constraint_name ?? `unexpected: ${(e as Error).message}`,
    );
  // The engine writes run on the app pool, so `pg` stays free to watch the lock queue while one waits.
  /** The engine's move-to-space of a subtree: every row gets the new space, the root loses its parent. */
  const engineMoveToSpace = (root: string, subtree: string[], space: string) => appPg`
    update pages set space_id = ${space}, parent_page_id = case when id = ${root} then null else parent_page_id end
    where id = any(${subtree}::uuid[])`;
  /** The engine's restore of a page whose parent is trashed: un-trash and detach to the space root, one statement. */
  const engineRestoreDetached = (id: string) => appPg`
    update pages set deleted_at = null, deleted_by_id = null, parent_page_id = null where id = ${id}`;
  const waitForLockWaiter = async () => {
    for (let i = 0; i < 100; i++) {
      const [{ c }] = await pg<{ c: number }[]>`select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`;
      if (c > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no session ever waited on the guard lock');
  };

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 4);
    side = mkReadModelPg(SCHEMA, 1);
    db = mkReadModelDb(appPg);
    await pg`create table spaces (id uuid primary key, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`
      create table pages (
        id uuid primary key, workspace_id uuid not null, space_id uuid not null references spaces (id),
        parent_page_id uuid references pages (id), title varchar, icon varchar, position varchar,
        deleted_at timestamptz, deleted_by_id uuid
      )`;
    await pg`
      create table page_access (
        id uuid primary key default gen_random_uuid(), page_id uuid not null unique references pages (id),
        workspace_id uuid not null, space_id uuid not null references spaces (id), access_level varchar not null
      )`;
    await pg`insert into spaces (id, workspace_id) values (${S1}, ${WS}), (${S2}, ${WS})`;
    await new PageCycleGuardInstaller(db as never, 'remote').install();
    await new PageRestrictionGuardInstaller(db as never, 'remote').install();
    facts = new ServicePageLifecycleService(db as never, fakeWorkspaceResolver(WS));
  });

  afterEach(async () => {
    await pg`delete from page_access`;
    await pg`update pages set parent_page_id = null`;
    await pg`delete from pages`;
  });

  afterAll(async () => {
    await db?.destroy();
    await side?.end({ timeout: 5 });
    await pg?.end({ timeout: 5 });
  });

  describe('move-to-space ∥ restrict a sub-page', () => {
    const tree = async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      const plan = await facts.lifecycleState({ pageId: uuid(1) });
      expect(plan.descendants).toMatchObject({ restricted: false, complete: true }); // the facts allow the move
      return await rows();
    };

    it('control: with nothing in between, the planned move applies', async () => {
      await tree();
      expect(await outcome(engineMoveToSpace(uuid(1), [uuid(1), uuid(2)], S2))).toBe('applied');
    });

    it('the restrict commits before the move: the move is refused and nothing changes', async () => {
      const before = await tree();
      await pg.unsafe(restrictSql(uuid(2)));
      expect(await outcome(engineMoveToSpace(uuid(1), [uuid(1), uuid(2)], S2))).toBe(RESTRICTED_SPACE_MOVE);
      expect(await rows()).toEqual(before);
      expect(await restricted()).toEqual([uuid(2)]);
      expect((await facts.lifecycleState({ pageId: uuid(1) })).descendants?.restricted).toBe(true); // a re-plan sees it
    });

    it('the restrict is in flight when the move runs: the move waits on its lock, then is refused', async () => {
      const before = await tree();
      const x = await side.reserve();
      let moving: Promise<string>;
      try {
        await x`begin`;
        await x.unsafe(restrictSql(uuid(2)));
        moving = outcome(engineMoveToSpace(uuid(1), [uuid(1), uuid(2)], S2));
        await waitForLockWaiter();
        await x`commit`;
      } finally {
        x.release();
      }
      expect(await moving!).toBe(RESTRICTED_SPACE_MOVE);
      expect(await rows()).toEqual(before);
      expect(await restricted()).toEqual([uuid(2)]);
    });
  });

  describe('restore ∥ trash the restricted parent', () => {
    const tree = async () => {
      await page(uuid(1), null);
      await pg.unsafe(restrictSql(uuid(1)));
      await page(uuid(2), uuid(1), { deleted: true });
      const plan = await facts.lifecycleState({ pageId: uuid(2) });
      // The facts: the parent is live, so a restore keeps the page under it, inside its restricted section.
      expect(plan.parent).toMatchObject({ deletedAt: null });
      expect(plan.restrictedAncestorIds).toEqual([uuid(1)]);
    };

    it('control: with the parent still live, the engine restores the page in place, under it', async () => {
      await tree();
      expect(await outcome(appPg`update pages set deleted_at = null, deleted_by_id = null where id = ${uuid(2)}`)).toBe('applied');
      expect((await rows())[1]).toEqual({ id: uuid(2), spaceId: S1, parentPageId: uuid(1), trashed: false });
    });

    it('the parent is trashed before the restore: the detaching restore is refused and the page stays trashed under it', async () => {
      await tree();
      await pg`update pages set deleted_at = now(), deleted_by_id = ${USER} where id = ${uuid(1)}`;
      expect(await outcome(engineRestoreDetached(uuid(2)))).toBe(RESTRICTION_STRIP);
      expect(await rows()).toEqual([
        { id: uuid(1), spaceId: S1, parentPageId: null, trashed: true },
        { id: uuid(2), spaceId: S1, parentPageId: uuid(1), trashed: true },
      ]);
      expect(await restricted()).toEqual([uuid(1)]);
    });
  });
});
