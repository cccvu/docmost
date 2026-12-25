import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { HttpException } from '@nestjs/common';
import { ClsServiceManager } from 'nestjs-cls';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { PageService } from '../../core/page/services/page.service';
import { PageRestrictionService } from '../page-restriction/page-restriction.service';
import { PAGE_ACL_LOCK_CLASS } from '../page-restriction/acl-lock';
import { CYCLE_LOCK_CLASS, PageCycleGuardInstaller } from '../../service-bridge/page-cycle-guard.installer';
import {
  PageRestrictionGuardInstaller,
  RESTRICTED_SECTION_ENTRY,
} from '../../service-bridge/page-restriction-guard.installer';
import { requirePg, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';
import {
  bindCreateEffectsPort,
  Propagation,
  RESTRICTED_CREATE_CLS_KEY,
  RESTRICTED_SECTION_NEEDS_GRANT_MESSAGES,
  RestrictedCreate,
} from './create-under-parent';

// PageService imports the collab gateway, whose lib0/hocuspocus ESM graph jest cannot load; these paths never touch it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

/**
 * #625/#1172 on real Postgres: a create under a restricted section (`insertUnderLockedParent`, remote mode) restricts
 * the new page and grants its creator writer in the create's own transaction, only for a creator with a writer grant of
 * their own on the parent; it settles and audits after the commit. And g2 refuses moving an unrestricted page into a
 * section. Driven through the REAL `PageService.create` / `movePage` and the REAL `PageRestrictionService.restrict`
 * (PDP and the after-commit port stubbed), so the races are the real lock orders:
 *   - restrict-of-parent first ⇒ a racing create waits on the parent's ACL lock, then restricts its page;
 *   - create first ⇒ a racing restrict-of-parent waits, then sees the open child (409 `hides_subpages`);
 *   - restrict-of-parent first ⇒ a racing move into it waits on the per-workspace lock, then is refused (entry);
 *   - move first ⇒ a racing restrict-of-parent waits, then sees the moved child (409 `hides_subpages`).
 * And sibling creates take the parent's ACL lock shared: they run side by side (restricted ones meet only at the
 * workspace lock), while a create behind a waiting restrict-of-parent queues behind it.
 * Every race ends with no page visible to nobody (each page under a restricted lineage has its own `page_access`).
 * Deterministic: promise handoffs and a bounded `pg_locks` poll, never a fixed sleep. Self-skips without
 * AUTHZ_TEST_PG_URL.
 */
const d = requirePg('create-under-parent restricted');

const SCHEMA = 'create_under_parent_restricted_pg_spec';
const WS = uuid(100);
const S1 = uuid(50);
const ROOT = uuid(700);
const PARENT = uuid(701);
const OPEN = uuid(702);
const ALICE = uuid(900);
const ADMIN = uuid(901);
const GROUP = uuid(60);
const POS = 'a0';

const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
};

d('a create under a restricted section, and a move into one (#625)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  /** A second session for the races: it holds a transaction open while the code under test runs. */
  let side: postgres.Sql;
  let db: Kysely<any>;
  let pageRepo: PageRepo;
  let pages: PageService;
  let restriction: PageRestrictionService;
  let afterInsert: (() => Promise<void>) | null = null;
  let verdict: Propagation = 'confirmed';
  const settles: Array<{ visibleElsewhere: boolean }> = [];
  const audits: RestrictedCreate[] = [];

  const page = (id: string, parent: string | null) =>
    pg`insert into pages (id, title, workspace_id, space_id, parent_page_id, position)
       values (${id}, 'P', ${WS}, ${S1}, ${parent}, ${POS})`;
  const restrictRow = async (id: string, grants: Array<{ user?: string; group?: string; role: string }> = []) => {
    const [{ id: accessId }] = await pg<{ id: string }[]>`
      insert into page_access (page_id, workspace_id, space_id, access_level) values (${id}, ${WS}, ${S1}, 'members')
      returning id`;
    for (const g of grants) {
      await pg`insert into page_permissions (page_access_id, user_id, group_id, role)
               values (${accessId}, ${g.user ?? null}, ${g.group ?? null}, ${g.role})`;
    }
  };
  const childrenOf = (id: string) =>
    pg<{ id: string }[]>`select id from pages where parent_page_id = ${id} and title = 'Child' order by created_at`;
  const grantsOn = (id: string) =>
    pg<{ userId: string | null; groupId: string | null; role: string; addedById: string | null }[]>`
      select pp.user_id as "userId", pp.group_id as "groupId", pp.role, pp.added_by_id as "addedById"
        from page_permissions pp join page_access pa on pa.id = pp.page_access_id where pa.page_id = ${id}`;
  const isRestricted = async (id: string) => (await pg`select 1 from page_access where page_id = ${id}`).length === 1;
  /** Every page with no restriction of its own under a restricted (or unwalkable) lineage: visible to nobody. */
  const darkPages = async () =>
    (
      await pg<{ id: string }[]>`
        select p.id from pages p
         where p.parent_page_id is not null
           and not exists (select 1 from page_access pa where pa.page_id = p.id)
           and exists (select 1 from ccc_page_lineage_facts(p.parent_page_id, p.workspace_id) f
                        where f.found_restricted or not f.complete)`
    ).map((r) => r.id);
  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      (r) => `ok:${(r as { id?: string } | undefined)?.id ?? ''}`,
      (e) =>
        e instanceof HttpException
          ? `${e.getStatus()}:${(e.getResponse() as { code?: string }).code ?? ''}`
          : `error:${(e as { constraint_name?: string }).constraint_name ?? (e as { code?: string }).code ?? (e as Error).message}`,
    );
  const messageOf = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => 'ok',
      (e) => (e instanceof HttpException ? (e.getResponse() as { message?: unknown }).message : e),
    );
  /** Resolves once `n` sessions are waiting on an advisory lock (bounded: never hangs the suite). */
  const advisoryWaiters = async (n: number): Promise<void> => {
    for (let i = 0; i < 250; i++) {
      const [{ c }] = await pg<{ c: number }[]>`
        select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`;
      if (c >= n) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`fewer than ${n} sessions ever waited on an advisory lock`);
  };
  type Waiter = { pid: number; lockClass: number; mode: string };
  /**
   * The sessions waiting on an advisory lock in this database, polled until `done` holds. Bounded below the test
   * timeout, and above the 2 s `lock_timeout` a waiter gives up at.
   */
  const advisoryWaitersUntil = async (what: string, done: (w: Waiter[]) => boolean): Promise<Waiter[]> => {
    let seen: Waiter[] = [];
    const deadline = performance.now() + 3_000;
    while (performance.now() < deadline) {
      seen = await pg<Waiter[]>`
        select pid, classid::int as "lockClass", mode from pg_locks
         where locktype = 'advisory' and not granted
           and database = (select oid from pg_database where datname = current_database())`;
      if (done(seen)) return seen;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`never observed ${what}; last waiters: ${JSON.stringify(seen)}`);
  };
  const aclModes = (w: Waiter[]) =>
    w
      .filter((x) => x.lockClass === PAGE_ACL_LOCK_CLASS)
      .map((x) => x.mode)
      .sort();
  /** How many sessions hold an ACL-class advisory lock right now. */
  const aclHolders = async () =>
    (
      await pg<{ c: number }[]>`
        select count(*)::int as c from pg_locks
         where locktype = 'advisory' and granted and classid::int = ${PAGE_ACL_LOCK_CLASS}
           and database = (select oid from pg_database where datname = current_database())`
    )[0].c;
  const create = (creator: string, parent = PARENT, trx?: never) =>
    pages.create(creator, WS, { spaceId: S1, parentPageId: parent, title: 'Child' } as never, trx);
  /** Runs `fn` in a request scope and returns its outcome plus the restricted-create record it left. */
  const inRequest = async (fn: () => Promise<unknown>) =>
    ClsServiceManager.getClsService().run(async () => {
      const out = await outcome(fn());
      return { out, record: ClsServiceManager.getClsService().get<RestrictedCreate | undefined>(RESTRICTED_CREATE_CLS_KEY) };
    });
  const move = async (id: string, parent: string | null) =>
    pages.movePage({ pageId: id, parentPageId: parent, position: POS } as never, await pageRepo.findById(id));
  const restrict = (id: string, actor = ADMIN) => restriction.restrict(id, { id: actor, workspaceId: WS } as never);

  const bindRemote = () =>
    bindCreateEffectsPort({
      mode: 'remote',
      settleRestricted: async () => {
        // After the commit: another connection already sees every page created.
        const [{ c }] = await pg<{ c: number }[]>`select count(*)::int as c from pages where parent_page_id is not null
                                                  and title = 'Child'`;
        settles.push({ visibleElsewhere: c > 0 });
        return verdict;
      },
      audit: (c) => void audits.push(c),
      settleOpen: async () => undefined,
    });

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 2);
    appPg = mkReadModelPg(SCHEMA, 8);
    side = mkReadModelPg(SCHEMA, 2);
    db = mkReadModelDb(appPg);
    await pg`create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`
      create table pages (
        id uuid primary key default gen_random_uuid(), slug_id varchar, title varchar, icon varchar, cover_photo varchar,
        position varchar, parent_page_id uuid references pages (id) on delete cascade, creator_id uuid,
        last_updated_by_id uuid, space_id uuid not null references spaces (id) on delete cascade,
        workspace_id uuid not null, is_locked boolean not null default false, is_base boolean not null default false,
        contributor_ids uuid[], content jsonb, text_content text, ydoc bytea,
        created_at timestamptz not null default clock_timestamp(), updated_at timestamptz not null default now(),
        deleted_at timestamptz, deleted_by_id uuid
      )`;
    await pg`
      create table page_access (
        id uuid primary key default gen_random_uuid(),
        page_id uuid not null unique references pages (id) on delete cascade, workspace_id uuid not null,
        space_id uuid not null references spaces (id) on delete cascade, access_level varchar not null,
        creator_id uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
      )`;
    await pg`
      create table page_permissions (
        id uuid primary key default gen_random_uuid(),
        page_access_id uuid not null references page_access (id) on delete cascade,
        user_id uuid, group_id uuid, role varchar not null, added_by_id uuid,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now()
      )`;
    await pg`create table group_users (user_id uuid not null, group_id uuid not null, primary key (user_id, group_id))`;
    await pg`insert into group_users (user_id, group_id) values (${ALICE}, ${GROUP})`;
    await pg`insert into spaces (id, workspace_id) values (${S1}, ${WS})`;
    await new PageCycleGuardInstaller(db as never, 'remote').install();
    await new PageRestrictionGuardInstaller(db as never, 'remote').install();

    const events = { emit: () => true };
    pageRepo = new PageRepo(db as never, {} as never, events as never);
    const insertPage = pageRepo.insertPage.bind(pageRepo);
    pageRepo.insertPage = async (...args: Parameters<PageRepo['insertPage']>) => {
      const row = await insertPage(...args);
      if (afterInsert) {
        const hook = afterInsert;
        afterInsert = null;
        await hook();
      }
      return row;
    };
    const queue = { add: async () => undefined };
    pages = new PageService(
      pageRepo,
      { filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) => pageIds } as never,
      { updateAttachmentsByPageId: async () => undefined } as never,
      db as never,
      {} as never,
      queue as never,
      queue as never,
      queue as never,
      events as never,
      {} as never,
      { addPageWatchers: async () => undefined, movePageWatchersToSpace: async () => undefined } as never,
      { insertTransclusionsForPages: async () => undefined, insertReferencesForPages: async () => undefined } as never,
    );
    // The PDP stub: the restricting admin is a space admin with view + edit (so restrict retains writer, A2).
    const authz = {
      tryCheckBulk: async (_s: unknown, checks: unknown[]) => checks.map(() => true),
      settleProjection: async () => ({ status: 'confirmed' as const }),
    };
    restriction = new PageRestrictionService(
      db as never,
      pageRepo,
      new PagePermissionRepo(db as never, {} as never, {} as never),
      { createForUser: async () => ({ cannot: () => false }) } as never,
      'remote',
      authz as never,
    );
  });

  beforeEach(async () => {
    bindRemote();
    verdict = 'confirmed';
    settles.length = 0;
    audits.length = 0;
    afterInsert = null;
    await pg`delete from pages`;
    await page(ROOT, null);
    await page(PARENT, ROOT);
    await page(OPEN, null);
  });

  afterAll(async () => {
    bindCreateEffectsPort(undefined);
    await db?.destroy();
    await side?.end({ timeout: 5 });
    await pg?.end({ timeout: 5 });
  });

  describe('the create', () => {
    it.each(['confirmed', 'pending'] as const)(
      'under a restricted parent, by a writer grantee: the child is restricted, its creator writer; settle (%s) and ONE audit after the commit',
      async (v) => {
        verdict = v;
        await restrictRow(PARENT, [{ user: ALICE, role: 'writer' }, { user: ADMIN, role: 'writer' }]);
        const { out, record } = await inRequest(() => create(ALICE));
        const [child] = await childrenOf(PARENT);
        expect(out).toBe(`ok:${child.id}`);
        expect(await isRestricted(child.id)).toBe(true);
        // Only the creator: the parent's other grantees are not copied.
        expect(await grantsOn(child.id)).toEqual([{ userId: ALICE, groupId: null, role: 'writer', addedById: ALICE }]);
        expect(settles).toEqual([{ visibleElsewhere: true }]);
        expect(audits).toEqual([expect.objectContaining({ pageId: child.id, creatorId: ALICE, spaceId: S1, workspaceId: WS })]);
        expect(record).toMatchObject({ pageId: child.id, propagation: v, row: expect.objectContaining({ id: child.id }) });
        expect(await darkPages()).toEqual([]);
      },
    );

    it('under an ancestor-restricted lineage via the parent’s own restriction deeper down: still restricted', async () => {
      await restrictRow(ROOT, [{ user: ADMIN, role: 'writer' }]);
      await restrictRow(PARENT, [{ user: ALICE, role: 'writer' }]);
      const { out } = await inRequest(() => create(ALICE));
      const [child] = await childrenOf(PARENT);
      expect(out).toBe(`ok:${child.id}`);
      expect(await isRestricted(child.id)).toBe(true);
    });

    it('under an INCOMPLETE lineage (a legacy cycle above a restricted parent): restricted, creator writer', async () => {
      const A = uuid(710);
      const B = uuid(711);
      await page(A, null);
      await page(B, A);
      await pg`alter table pages disable trigger user`;
      await pg`update pages set parent_page_id = ${B} where id = ${A}`; // A ↔ B: no root
      await pg`update pages set parent_page_id = ${B} where id = ${PARENT}`;
      await pg`alter table pages enable trigger user`;
      await restrictRow(PARENT, [{ user: ALICE, role: 'writer' }]);
      const { out } = await inRequest(() => create(ALICE));
      const [child] = await childrenOf(PARENT);
      expect(out).toBe(`ok:${child.id}`);
      expect(await grantsOn(child.id)).toEqual([{ userId: ALICE, groupId: null, role: 'writer', addedById: ALICE }]);
      expect(audits).toHaveLength(1);
    });

    it('under an INCOMPLETE lineage with an unrestricted parent: 409 (fails closed), nothing created', async () => {
      await pg`alter table pages disable trigger user`;
      await pg`update pages set parent_page_id = ${PARENT} where id = ${ROOT}`; // ROOT ↔ PARENT
      await pg`alter table pages enable trigger user`;
      const { out, record } = await inRequest(() => create(ALICE));
      expect(out).toBe('409:restricted_section_needs_grant');
      expect(await childrenOf(PARENT)).toEqual([]);
      expect(record).toBeUndefined();
    });

    it.each([
      ['edit through a GROUP grant only', [{ group: GROUP, role: 'writer' }]],
      ['a READER grant of their own', [{ user: ALICE, role: 'reader' }]],
      ['no local grant at all (edit through a role binding the PDP holds)', [{ user: ADMIN, role: 'writer' }]],
    ])('%s: 409 restricted_section_needs_grant, nothing inserted, no settle, no audit', async (_name, grants) => {
      await restrictRow(PARENT, grants as never);
      const before = await pg`select count(*)::int as c from page_access`;
      const { out, record } = await inRequest(() => create(ALICE));
      expect(out).toBe('409:restricted_section_needs_grant');
      expect(await childrenOf(PARENT)).toEqual([]);
      expect(await pg`select count(*)::int as c from page_access`).toEqual(before);
      expect(settles).toEqual([]);
      expect(audits).toEqual([]);
      expect(record).toBeUndefined();
      expect(await messageOf(create(ALICE))).toBe(RESTRICTED_SECTION_NEEDS_GRANT_MESSAGES.notOnList);
    });

    it('a grant on an ANCESTOR only (the parent has no restriction of its own): 409, told the parent has no list', async () => {
      await restrictRow(ROOT, [{ user: ALICE, role: 'writer' }]);
      expect((await inRequest(() => create(ALICE))).out).toBe('409:restricted_section_needs_grant');
      expect(await childrenOf(PARENT)).toEqual([]);
      expect(await messageOf(create(ALICE))).toBe(RESTRICTED_SECTION_NEEDS_GRANT_MESSAGES.noList);
    });

    it('under an OPEN parent: unchanged — no restriction, no settle, no audit, no record', async () => {
      const { out, record } = await inRequest(() => create(ALICE));
      const [child] = await childrenOf(PARENT);
      expect(out).toBe(`ok:${child.id}`);
      expect(await isRestricted(child.id)).toBe(false);
      expect(settles).toEqual([]);
      expect(audits).toEqual([]);
      expect(record).toBeUndefined();
    });

    it('with a caller transaction (the keyed create): written inside it, recorded unsettled, nothing after a rollback', async () => {
      await restrictRow(PARENT, [{ user: ALICE, role: 'writer' }]);
      const rolledBack = await inRequest(() =>
        db.transaction().execute(async (trx) => {
          const p = await create(ALICE, PARENT, trx as never);
          const [{ c }] = await pg<{ c: number }[]>`select count(*)::int as c from pages where id = ${p.id}`;
          expect(c).toBe(0); // not committed yet
          throw new Error('caller rolls back');
        }),
      );
      expect(rolledBack.out).toBe('error:caller rolls back');
      expect(await childrenOf(PARENT)).toEqual([]);
      expect(await pg`select 1 from page_access where page_id <> ${PARENT}`).toHaveLength(0);
      expect(settles).toEqual([]); // the caller settles, after its own commit

      const committed = await inRequest(() => db.transaction().execute((trx) => create(ALICE, PARENT, trx as never)));
      const [child] = await childrenOf(PARENT);
      expect(committed.out).toBe(`ok:${child.id}`);
      expect(await isRestricted(child.id)).toBe(true);
      expect(committed.record).toMatchObject({ pageId: child.id, creatorId: ALICE });
      expect(committed.record?.propagation).toBeUndefined();
      expect(settles).toEqual([]);
      expect(audits).toEqual([]);
    });

    it('native mode: upstream behaviour — no restriction written and no ACL lock taken', async () => {
      bindCreateEffectsPort({
        mode: 'native',
        settleRestricted: async () => 'confirmed',
        audit: () => undefined,
        settleOpen: async () => undefined,
      });
      await restrictRow(PARENT, [{ user: ADMIN, role: 'writer' }]);
      const holder = await side.reserve();
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${PAGE_ACL_LOCK_CLASS}, hashtext(${PARENT}::text))`;
        const { out } = await inRequest(() => create(ALICE)); // would wait on the held lock if it took it
        const [child] = await childrenOf(PARENT);
        expect(out).toBe(`ok:${child.id}`);
        expect(await isRestricted(child.id)).toBe(false);
      } finally {
        await holder`rollback`;
        holder.release();
      }
      expect(settles).toEqual([]);
    });
  });

  describe('the races (real lock orders; no page is ever left visible to nobody)', () => {
    it('restrict-of-parent first ⇒ the create waits on the parent’s ACL lock, then restricts its page', async () => {
      // Pause the restrict INSIDE its transaction: it holds the parent's ACL lock and waits in g0 for the workspace lock.
      const holder = await side.reserve();
      let restricting!: Promise<string>;
      let creating!: Promise<{ out: string }>;
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(${WS}::text))`;
        restricting = outcome(restrict(PARENT, ALICE)); // ALICE restricts: A2 retains her writer
        await advisoryWaiters(1);
        creating = inRequest(() => create(ALICE));
        await advisoryWaiters(2); // the create waits on the parent's ACL lock, behind the restrict
      } finally {
        await holder`rollback`;
        holder.release();
      }
      expect(await restricting).toMatch(/^ok:/);
      const { out } = await creating;
      const [child] = await childrenOf(PARENT);
      expect(out).toBe(`ok:${child.id}`);
      expect(await isRestricted(child.id)).toBe(true);
      expect(await grantsOn(child.id)).toEqual([{ userId: ALICE, groupId: null, role: 'writer', addedById: ALICE }]);
      expect(await darkPages()).toEqual([]);
    });

    it('create first ⇒ the restrict-of-parent waits, then sees the open child and is refused (hides_subpages)', async () => {
      const inserted = gate();
      const release = gate();
      afterInsert = async () => {
        inserted.open();
        await release.wait;
      };
      const creating = inRequest(() => create(ALICE));
      await inserted.wait;
      const restricting = outcome(restrict(PARENT));
      try {
        await advisoryWaiters(1); // the restrict waits on the parent's ACL lock the create holds
      } finally {
        release.open();
      }
      const { out } = await creating;
      const [child] = await childrenOf(PARENT);
      expect(out).toBe(`ok:${child.id}`);
      expect(await restricting).toBe('409:hides_subpages');
      expect(await isRestricted(PARENT)).toBe(false);
      expect(await isRestricted(child.id)).toBe(false);
      expect(await darkPages()).toEqual([]);
    });

    it('restrict-of-parent first ⇒ a racing move of an open page into it waits, then is refused (entry)', async () => {
      const holder = await side.reserve();
      let restricting!: Promise<string>;
      let moving!: Promise<string>;
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(${WS}::text))`;
        restricting = outcome(restrict(PARENT));
        await advisoryWaiters(1);
        moving = outcome(move(OPEN, PARENT));
        await advisoryWaiters(2); // g2 waits on the workspace lock, queued behind the restrict
      } finally {
        await holder`rollback`;
        holder.release();
      }
      expect(await restricting).toMatch(/^ok:/);
      expect(await moving).toBe(`error:${RESTRICTED_SECTION_ENTRY}`);
      expect((await pageRepo.findById(OPEN))!.parentPageId).toBeNull();
      expect(await darkPages()).toEqual([]);
    });

    it('move first ⇒ the restrict-of-parent waits in g0, then sees the moved child and is refused (hides_subpages)', async () => {
      const mover = await side.reserve();
      let restricting!: Promise<string>;
      try {
        await mover`begin`;
        await mover`update pages set parent_page_id = ${PARENT} where id = ${OPEN}`; // g2 holds the workspace lock
        restricting = outcome(restrict(PARENT));
        await advisoryWaiters(1);
        await mover`commit`;
      } finally {
        mover.release();
      }
      expect(await restricting).toBe('409:hides_subpages');
      expect(await isRestricted(PARENT)).toBe(false);
      expect(await darkPages()).toEqual([]);
    });
  });

  describe('sibling creates share the parent’s ACL lock (an ACL write still excludes them)', () => {
    it('a second create under the same parent commits while the first still holds the lock after its insert', async () => {
      const inserted = gate();
      const release = gate();
      afterInsert = async () => {
        inserted.open();
        await release.wait;
      };
      const first = inRequest(() => create(ALICE));
      await inserted.wait;
      let second!: { out: string };
      let heldMeanwhile!: number;
      try {
        second = await inRequest(() => create(ALICE));
        heldMeanwhile = await aclHolders(); // the first is still paused inside its transaction
      } finally {
        release.open();
      }
      expect(second.out).toMatch(/^ok:/);
      expect(heldMeanwhile).toBe(1);
      const { out } = await first;
      const children = await childrenOf(PARENT);
      expect(children).toHaveLength(2);
      expect(out).toBe(`ok:${children[0].id}`);
      expect(second.out).toBe(`ok:${children[1].id}`);
      // Both read the same last sibling; the jittered keys still keep them apart.
      const positions = await pg<{ position: string }[]>`select position from pages where parent_page_id = ${PARENT}`;
      expect(new Set(positions.map((p) => p.position)).size).toBe(2);
      expect(await isRestricted(children[0].id)).toBe(false);
      expect(await isRestricted(children[1].id)).toBe(false);
      expect(await darkPages()).toEqual([]);
    });

    it('a create that arrives behind a WAITING restrict-of-parent queues behind it, then both finish correctly', async () => {
      const inserted = gate();
      const release = gate();
      afterInsert = async () => {
        inserted.open();
        await release.wait;
      };
      const first = inRequest(() => create(ALICE));
      await inserted.wait;
      let restricting!: Promise<string>;
      let second!: Promise<{ out: string }>;
      let waiters!: Waiter[];
      try {
        restricting = outcome(restrict(PARENT));
        await advisoryWaitersUntil('the restrict waiting', (w) => aclModes(w).length === 1);
        second = inRequest(() => create(ALICE));
        waiters = await advisoryWaitersUntil('an exclusive and a shared waiter', (w) => aclModes(w).length === 2);
      } finally {
        release.open();
      }
      // The shared request is compatible with the held shared lock, yet waits: queued behind the exclusive one.
      expect(aclModes(waiters)).toEqual(['ExclusiveLock', 'ShareLock']);
      const exclusive = waiters.find((w) => w.mode === 'ExclusiveLock')!;
      const shared = waiters.find((w) => w.mode === 'ShareLock')!;
      const [{ blockers }] = await pg<{ blockers: number[] }[]>`select pg_blocking_pids(${shared.pid}) as blockers`;
      expect(blockers).toContain(exclusive.pid);

      expect((await first).out).toMatch(/^ok:/);
      expect(await restricting).toBe('409:hides_subpages'); // it saw the first child, committed before it ran
      expect((await second).out).toMatch(/^ok:/);
      const children = await childrenOf(PARENT);
      expect(children).toHaveLength(2);
      expect(await isRestricted(PARENT)).toBe(false);
      expect(await darkPages()).toEqual([]);
    });

    it('two creates into a restricted section pass the parent’s lock together, meet at the workspace lock, and both commit restricted', async () => {
      await restrictRow(PARENT, [{ user: ALICE, role: 'writer' }]);
      const holder = await side.reserve();
      let a!: Promise<{ out: string }>;
      let b!: Promise<{ out: string }>;
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(${WS}::text))`;
        a = inRequest(() => create(ALICE));
        b = inRequest(() => create(ALICE));
        // Both inserted under the shared ACL lock; each now waits in g0 for the workspace lock.
        await advisoryWaitersUntil(
          'both creates waiting on the workspace lock',
          (w) => w.filter((x) => x.lockClass === CYCLE_LOCK_CLASS).length === 2,
        );
      } finally {
        await holder`rollback`;
        holder.release();
      }
      const outs = [(await a).out, (await b).out];
      const children = await childrenOf(PARENT);
      expect(children).toHaveLength(2);
      expect(outs.sort()).toEqual(children.map((c) => `ok:${c.id}`).sort());
      for (const child of children) {
        expect(await isRestricted(child.id)).toBe(true);
        expect(await grantsOn(child.id)).toEqual([{ userId: ALICE, groupId: null, role: 'writer', addedById: ALICE }]);
      }
      expect(audits).toHaveLength(2);
      expect(await darkPages()).toEqual([]);
    });
  });
});
