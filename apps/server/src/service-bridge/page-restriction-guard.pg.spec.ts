import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { PageService } from '../core/page/services/page.service';
import { EventName } from '../common/events/event.contants';
import { CYCLE_LOCK_CLASS, PageCycleGuardInstaller } from './page-cycle-guard.installer';
import { AuthzOutboxInstaller } from './authz-outbox.installer';
import {
  ARCHIVED_SPACE_MOVE,
  PageRestrictionGuardInstaller,
  RESTRICTED_SECTION_ENTRY,
  RESTRICTED_SPACE_MOVE,
  RESTRICTION_STRIP,
} from './page-restriction-guard.installer';
import { toPageGuardConflict } from './page-guard-conflict.interceptor';
import { requirePg, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from './read-model-pg.testkit';

// PageService imports the collab gateway, whose lib0/hocuspocus ESM graph jest cannot load; the paths driven here
// never touch it (the same stub the collab specs use).
jest.mock('../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

/**
 * Real-Postgres proof of the #493/#545 database guards (g0 on `page_access`, g1/g2 on `pages`), driven through the
 * REAL upstream write paths — `PageService.movePageToSpace` / `movePage` and `PageRepo.restorePage` — rather than
 * hand-written UPDATEs, so an upstream change to how those paths write is caught here. It shows each refusal rolls
 * the whole write back (outbox rows included), the legitimate operations still pass, two connections racing a
 * restrict against a move serialize on the per-workspace lock, and the real driver error maps to the 409.
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = requirePg('page restriction guard');

const SCHEMA = 'page_restriction_guard_pg_spec';
const WS = uuid(100);
const S1 = uuid(50);
const S2 = uuid(51);
/** A third space: where a legacy strand (a trashed page left behind by an older move) can sit. */
const S3 = uuid(52);
const USER = uuid(900);
const POS = 'a0';

d('PageRestrictionGuardInstaller on real Postgres, through the real upstream write paths', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  /** A second session for the races: it holds a transaction open while the code under test runs. */
  let side: postgres.Sql;
  let db: Kysely<any>;
  let pageRepo: PageRepo;
  let permRepo: PagePermissionRepo;
  let pages: PageService;
  let installer: PageRestrictionGuardInstaller;
  /** Pages the (stubbed) PEP reports the mover cannot see — upstream orphans those on a move-to-space. */
  const hidden = new Set<string>();
  /** The events the engine emitted (#556: a refused restore emits none). */
  const emitted: string[] = [];
  /** What the move handed the (stubbed) attachment repo and AI queue (#1072: attachments follow the trash too). */
  const attachmentMoves: string[][] = [];
  const aiJobs: { job: string; pageIds?: string[] }[] = [];
  /** What the move handed the (stubbed) watcher service: the ids and the target space. */
  const watcherMoves: { pageIds: string[]; spaceId: string }[] = [];
  /** #1072: runs once inside the access filter — between the move's plan and its locks — to change the tree. */
  let duringPlan: (() => Promise<void>) | null = null;
  /** One trash call's stamp, so pages trashed "together" form one batch (as `PageRepo.removePage` writes them). */
  const STAMP = new Date('2026-03-01T00:00:00.000Z');

  /** `trashed: true` stamps the row now; a Date stamps it with that time (one batch = one stamp). */
  const page = (id: string, parent: string | null, opts: { space?: string; trashed?: boolean | Date } = {}) => pg`
    insert into pages (id, workspace_id, space_id, parent_page_id, position, deleted_at, deleted_by_id)
    values (${id}, ${WS}, ${opts.space ?? S1}, ${parent}, ${POS},
            ${opts.trashed instanceof Date ? opts.trashed : opts.trashed ? new Date() : null}, ${opts.trashed ? USER : null})`;
  const restrict = (id: string) =>
    pg`insert into page_access (page_id, workspace_id, space_id, access_level) values (${id}, ${WS}, ${S1}, 'members')`;
  const row = async (id: string) =>
    (await pg<{ spaceId: string; parentPageId: string | null; deletedAt: Date | null }[]>`
      select space_id as "spaceId", parent_page_id as "parentPageId", deleted_at as "deletedAt" from pages where id = ${id}`)[0];
  const accessRows = async () =>
    (await pg<{ pageId: string; spaceId: string }[]>`
      select page_id as "pageId", space_id as "spaceId" from page_access order by page_id`).map((r) => ({ ...r }));
  const outboxCount = async () => (await pg<{ c: number }[]>`select count(*)::int as c from authz_outbox`)[0].c;
  const fresh = (id: string) => pageRepo.findById(id);
  const moveToSpace = async (id: string, space: string) => pages.movePageToSpace(await fresh(id), space, USER);
  const move = async (id: string, parent: string | null) =>
    pages.movePage({ pageId: id, parentPageId: parent, position: POS } as never, await fresh(id));
  /** The constraint a rejected write raised (the REAL postgres.js error), or 'resolved'. */
  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => 'resolved',
      (e) => (e as { constraint_name?: string }).constraint_name ?? `unexpected: ${(e as Error).message}`,
    );
  /** Resolves once some other session is WAITING on an advisory lock — i.e. is parked on the guard's lock. */
  const waitForLockWaiter = async () => {
    for (let i = 0; i < 100; i++) {
      const [{ c }] = await pg<{ c: number }[]>`
        select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`;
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
    // The Docmost tables these paths (and the outbox capture) touch, with the migrations' RI cascades.
    await pg`create table users (id uuid primary key, email varchar, name varchar, avatar_url varchar, role varchar, deleted_at timestamptz)`;
    await pg`create table groups (id uuid primary key, name varchar)`;
    await pg`create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`
      create table space_members (
        id uuid primary key default gen_random_uuid(), user_id uuid, group_id uuid,
        space_id uuid not null references spaces (id) on delete cascade, role varchar not null, deleted_at timestamptz
      )`;
    await pg`
      create table group_users (
        id uuid primary key default gen_random_uuid(), user_id uuid not null, group_id uuid not null
      )`;
    await pg`
      create table pages (
        id uuid primary key, slug_id varchar, title varchar, icon varchar, cover_photo varchar, position varchar,
        parent_page_id uuid references pages (id) on delete cascade, creator_id uuid, last_updated_by_id uuid,
        space_id uuid not null references spaces (id) on delete cascade, workspace_id uuid not null,
        is_locked boolean not null default false, is_base boolean not null default false, contributor_ids uuid[],
        content jsonb, text_content text, ydoc bytea,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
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
        user_id uuid, group_id uuid, role varchar not null
      )`;
    for (const t of ['shares', 'comments', 'page_verifications', 'notifications', 'page_history']) {
      await pg.unsafe(`create table ${t} (id uuid primary key default gen_random_uuid(), page_id uuid, space_id uuid)`);
    }
    await pg`insert into spaces (id, workspace_id) values (${S1}, ${WS}), (${S2}, ${WS}), (${S3}, ${WS})`;

    await (new AuthzOutboxInstaller(db as never, 'remote') as unknown as { install(): Promise<void> }).install();
    await new PageCycleGuardInstaller(db as never, 'remote').install();
    installer = new PageRestrictionGuardInstaller(db as never, 'remote');
    await installer.install();

    const events = { emit: (name: string) => (emitted.push(name), true) };
    pageRepo = new PageRepo(db as never, {} as never, events as never);
    permRepo = new PagePermissionRepo(db as never, {} as never, {} as never);
    const queue = { add: async () => undefined };
    const aiQueue = { add: async (job: string, data: { pageIds?: string[] }) => void aiJobs.push({ job, pageIds: data?.pageIds }) };
    pages = new PageService(
      pageRepo,
      {
        filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) => {
          if (duringPlan) {
            const hook = duringPlan;
            duringPlan = null;
            await hook();
          }
          return pageIds.filter((id) => !hidden.has(id));
        },
      } as never,
      {
        updateAttachmentsByPageId: async (_set: unknown, ids: string[]) => void attachmentMoves.push([...ids].sort()),
      } as never,
      db as never,
      {} as never,
      queue as never,
      aiQueue as never,
      queue as never,
      events as never,
      {} as never,
      {
        movePageWatchersToSpace: async (pageIds: string[], spaceId: string) =>
          void watcherMoves.push({ pageIds: [...pageIds].sort(), spaceId }),
      } as never,
      {} as never,
    );
  });

  afterEach(async () => {
    hidden.clear();
    emitted.length = 0;
    attachmentMoves.length = 0;
    aiJobs.length = 0;
    watcherMoves.length = 0;
    duringPlan = null;
    for (const t of ['shares', 'comments', 'page_verifications', 'notifications', 'page_history']) {
      await pg.unsafe(`delete from ${t}`);
    }
    await pg`delete from page_access`;
    await pg`delete from pages`;
    await pg`delete from authz_outbox`;
  });

  afterAll(async () => {
    await db?.destroy();
    await side?.end({ timeout: 5 });
    await pg?.end({ timeout: 5 });
  });

  describe('g1: move-to-space (the engine deletes the moved pages’ restrictions and re-roots the page)', () => {
    it('refuses a RESTRICTED page — and the whole write rolls back, outbox rows included', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await restrict(uuid(1));
      const outboxBefore = await outboxCount();
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe(RESTRICTED_SPACE_MOVE);
      expect(await row(uuid(1))).toMatchObject({ spaceId: S1, parentPageId: null });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
      expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S1 }]);
      expect(await outboxCount()).toBe(outboxBefore);
    });

    it('refuses a page under a restricted ancestor (a TRASHED one too — trash does not lift a restriction)', async () => {
      await page(uuid(1), null, { trashed: true });
      await page(uuid(2), uuid(1));
      await restrict(uuid(1));
      expect(await outcome(moveToSpace(uuid(2), S2))).toBe(RESTRICTED_SPACE_MOVE);
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
    });

    it('refuses an unrestricted page whose moved subtree contains a restricted page the mover can see', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2));
      await restrict(uuid(2));
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe(RESTRICTED_SPACE_MOVE);
      for (const id of [uuid(1), uuid(2), uuid(3)]) expect((await row(id)).spaceId).toBe(S1);
      expect(await accessRows()).toEqual([{ pageId: uuid(2), spaceId: S1 }]);
    });

    it('refuses when the page’s lineage cannot be walked (a dangling parent counts as restricted)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await pg`alter table pages drop constraint pages_parent_page_id_fkey`;
      try {
        // Built past the guards, as a pre-guard row would be (g2 refuses entering an unwalkable lineage).
        await pg`alter table pages disable trigger user`;
        await pg`update pages set parent_page_id = ${uuid(999)} where id = ${uuid(1)}`;
        await pg`alter table pages enable trigger user`;
        expect(await outcome(moveToSpace(uuid(2), S2))).toBe(RESTRICTED_SPACE_MOVE);
      } finally {
        await pg`delete from pages`;
        await pg`alter table pages add constraint pages_parent_page_id_fkey foreign key (parent_page_id) references pages (id) on delete cascade`;
      }
    });

    // The move-to-space's descendant UPDATE sets space_id to the target on every moved row — also on a row already
    // IN the target space — and upstream then deletes every moved row's restriction. So g1 must hold on a row whose
    // space_id "does not change". A move carries trashed sub-pages (#1072), so native steps never strand a child
    // in the old space; the state is legacy-only (moves before #1072, or the #527 create race), seeded here.
    it('refuses a restricted descendant ALREADY in the target space (a legacy stranded child), keeping its restriction', async () => {
      await page(uuid(1), null, { space: S2 });
      await page(uuid(2), uuid(1)); // in S1, under a parent in S2: what an older move left behind
      await restrict(uuid(2));

      expect(await outcome(moveToSpace(uuid(1), S1))).toBe(RESTRICTED_SPACE_MOVE);
      expect(await row(uuid(1))).toMatchObject({ spaceId: S2 });
      expect(await accessRows()).toEqual([{ pageId: uuid(2), spaceId: S1 }]);
    });

    it('allows an unrestricted subtree, and one whose hidden restricted child is orphaned in place (it keeps its restriction)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(1));
      await restrict(uuid(3));
      hidden.add(uuid(3));
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      expect(await row(uuid(1))).toMatchObject({ spaceId: S2, parentPageId: null });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S2, parentPageId: uuid(1) });
      expect(await row(uuid(3))).toMatchObject({ spaceId: S1, parentPageId: null });
      expect(await accessRows()).toEqual([{ pageId: uuid(3), spaceId: S1 }]);
    });
  });

  describe('#1072: a move-to-space carries the trashed sub-pages (upstream 60047d64d), through the same access filter', () => {
    const tables = ['shares', 'comments', 'page_verifications', 'notifications', 'page_history'] as const;
    const sideRowSpaces = async (pageId: string) =>
      Object.fromEntries(
        await Promise.all(
          tables.map(async (t) => [t, (await pg.unsafe(`select space_id from ${t} where page_id = $1`, [pageId]))[0]?.space_id]),
        ),
      );
    const moveError = (p: Promise<unknown>) => p.then(() => null, (e) => e as Error);

    it('a trashed child and grandchild move WITH their parent, keeping parent and trash stamp; a later restore lands them under it', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      await page(uuid(4), uuid(3), { trashed: STAMP });
      await page(uuid(5), uuid(1), { trashed: STAMP }); // directly under the moved root
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      expect(await row(uuid(1))).toMatchObject({ spaceId: S2, parentPageId: null, deletedAt: null });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S2, parentPageId: uuid(1), deletedAt: null });
      expect(await row(uuid(3))).toMatchObject({ spaceId: S2, parentPageId: uuid(2), deletedAt: STAMP });
      expect(await row(uuid(4))).toMatchObject({ spaceId: S2, parentPageId: uuid(3), deletedAt: STAMP });
      expect(await row(uuid(5))).toMatchObject({ spaceId: S2, parentPageId: uuid(1), deletedAt: STAMP });

      // The restore keeps the parent (same space, live): the page comes back where it was, in the new space.
      await pageRepo.restorePage(uuid(3), WS);
      expect(await row(uuid(3))).toMatchObject({ spaceId: S2, parentPageId: uuid(2), deletedAt: null });
      expect(await row(uuid(4))).toMatchObject({ spaceId: S2, parentPageId: uuid(3), deletedAt: null });
    });

    it('history, comments, shares, verifications, notifications and attachments follow; the AI job and childPageIds stay live-only', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      for (const t of tables) {
        for (const id of [uuid(2), uuid(3)]) await pg.unsafe(`insert into ${t} (page_id, space_id) values ($1, $2)`, [id, S1]);
      }
      const { childPageIds } = await moveToSpace(uuid(1), S2);
      expect(childPageIds).toEqual([uuid(2)]);
      for (const id of [uuid(2), uuid(3)]) {
        expect(await sideRowSpaces(id)).toEqual(Object.fromEntries(tables.map((t) => [t, S2])));
      }
      expect(attachmentMoves).toEqual([[uuid(1), uuid(2), uuid(3)]]);
      // The watchers follow every carried page, live and trashed, into the target space.
      expect(watcherMoves).toEqual([{ pageIds: [uuid(1), uuid(2), uuid(3)], spaceId: S2 }]);
      expect(aiJobs).toEqual([{ job: expect.any(String), pageIds: [uuid(1), uuid(2)] }]);
    });

    it('a TRASHED root is 404 “Page to move not found” — never moved alone without its trash; nothing changes', async () => {
      await page(uuid(1), null, { trashed: STAMP });
      await page(uuid(2), uuid(1), { trashed: STAMP });
      const outboxBefore = await outboxCount();
      const err = await moveError(moveToSpace(uuid(1), S2));
      expect(err).toBeInstanceOf(NotFoundException);
      expect(err!.message).toBe('Page to move not found');
      expect(await row(uuid(1))).toMatchObject({ spaceId: S1, deletedAt: STAMP });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
      expect(await outboxCount()).toBe(outboxBefore);
    });

    it('a root the mover cannot see is 404 too (nothing moved, nothing orphaned)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      hidden.add(uuid(1));
      expect(await moveError(moveToSpace(uuid(1), S2))).toBeInstanceOf(NotFoundException);
      expect(await row(uuid(1))).toMatchObject({ spaceId: S1, parentPageId: null });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
    });

    it('a VISIBLE restricted trashed sub-page refuses the WHOLE move (g1); every row and restriction unchanged', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      await restrict(uuid(3));
      const outboxBefore = await outboxCount();
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe(RESTRICTED_SPACE_MOVE);
      for (const id of [uuid(1), uuid(2), uuid(3)]) expect((await row(id)).spaceId).toBe(S1);
      expect(await row(uuid(3))).toMatchObject({ parentPageId: uuid(2), deletedAt: STAMP });
      expect(await accessRows()).toEqual([{ pageId: uuid(3), spaceId: S1 }]);
      expect(await outboxCount()).toBe(outboxBefore);
    });

    it('a HIDDEN restricted trashed sub-page is orphaned as a trash root in the source space, still restricted, its subtree with it', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      await page(uuid(4), uuid(3), { trashed: STAMP });
      await restrict(uuid(3));
      hidden.add(uuid(3)).add(uuid(4));
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      expect(await row(uuid(2))).toMatchObject({ spaceId: S2, parentPageId: uuid(1) });
      expect(await row(uuid(3))).toMatchObject({ spaceId: S1, parentPageId: null, deletedAt: STAMP });
      expect(await row(uuid(4))).toMatchObject({ spaceId: S1, parentPageId: uuid(3), deletedAt: STAMP });
      expect(await accessRows()).toEqual([{ pageId: uuid(3), spaceId: S1 }]);
    });

    it('a hidden page INSIDE a restricted section is never orphaned out of it (only the section top is)', async () => {
      // 1 → 2 (live, hidden, restricted) → 3 (trashed, hidden, no restriction of its own); and 1 → 5 (trashed, hidden,
      // restricted) → 6 (trashed, hidden). The pages under a hidden page are not the move's to re-parent.
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      await page(uuid(5), uuid(1), { trashed: STAMP });
      await page(uuid(6), uuid(5), { trashed: STAMP });
      await restrict(uuid(2));
      await restrict(uuid(5));
      for (const id of [uuid(2), uuid(3), uuid(5), uuid(6)]) hidden.add(id);
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      expect(await row(uuid(1))).toMatchObject({ spaceId: S2 });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: null });
      expect(await row(uuid(3))).toMatchObject({ spaceId: S1, parentPageId: uuid(2), deletedAt: STAMP });
      expect(await row(uuid(5))).toMatchObject({ spaceId: S1, parentPageId: null, deletedAt: STAMP });
      expect(await row(uuid(6))).toMatchObject({ spaceId: S1, parentPageId: uuid(5), deletedAt: STAMP });
      expect(await accessRows()).toEqual([
        { pageId: uuid(2), spaceId: S1 },
        { pageId: uuid(5), spaceId: S1 },
      ]);
    });

    it('a legacy strand in a THIRD space is not pulled along (the trash walk stays in the source space)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1), { space: S3, trashed: STAMP }); // left in S3 by an older move of 1
      await page(uuid(3), uuid(2), { space: S3, trashed: STAMP });
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      expect(await row(uuid(1))).toMatchObject({ spaceId: S2 });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S3, parentPageId: uuid(1), deletedAt: STAMP });
      expect(await row(uuid(3))).toMatchObject({ spaceId: S3, parentPageId: uuid(2), deletedAt: STAMP });
    });

    it.each([
      ['a planned sub-page is trashed', () => pg`update pages set deleted_at = now(), deleted_by_id = ${USER} where id = ${uuid(2)}`],
      ['a trashed sub-page appears', () => page(uuid(4), uuid(3), { trashed: STAMP })],
      ['a planned trashed sub-page is restored', () => pg`update pages set deleted_at = null, deleted_by_id = null where id = ${uuid(3)}`],
      ['a planned sub-page is re-parented', () => pg`update pages set parent_page_id = ${uuid(1)} where id = ${uuid(3)}`],
    ])('the tree changes between the plan and the locks (%s) → 409, NOTHING written', async (_name, change) => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      const snapshot = async () =>
        JSON.stringify(await pg`select id, space_id, parent_page_id, deleted_at from pages order by id`);
      // The tree as the concurrent change left it (committed before the move's transaction): the move adds nothing.
      let before = '';
      let outboxBefore = 0;
      duringPlan = async () => {
        await change();
        before = await snapshot();
        outboxBefore = await outboxCount();
      };
      const err = await moveError(moveToSpace(uuid(1), S2));
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({ code: 'move_subtree_changed' });
      expect(before).not.toBe('');
      expect(await snapshot()).toBe(before);
      expect(await outboxCount()).toBe(outboxBefore);
      expect(aiJobs).toEqual([]);
      // A retry plans again and moves whatever the tree now is.
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      expect((await row(uuid(1))).spaceId).toBe(S2);
    });

    it('a trash of a planned page that holds its lock makes the move WAIT, then the re-walk sees it → 409', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      const x = await side.reserve();
      let moving!: Promise<Error | null>;
      let sawWaiter = false;
      try {
        await x`begin`;
        await x`update pages set deleted_at = now(), deleted_by_id = ${USER} where id = ${uuid(2)}`;
        moving = moveError(moveToSpace(uuid(1), S2));
        for (let i = 0; i < 150 && !sawWaiter; i++) {
          const [{ c }] = await pg<{ c: number }[]>`select count(*)::int as c from pg_locks where not granted`;
          if (c > 0) sawWaiter = true;
          else await new Promise((r) => setTimeout(r, 20));
        }
        await x`commit`;
      } finally {
        x.release();
      }
      // The move really parked on the held row lock (a pass that never waited would prove nothing).
      expect(sawWaiter).toBe(true);
      expect(await moving).toBeInstanceOf(ConflictException);
      expect(await row(uuid(1))).toMatchObject({ spaceId: S1 });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, deletedAt: expect.any(Date) });
    });
  });

  // wiki-v2 #1083: a move-to-space re-parents the pages the mover cannot see (the orphan pass, a parent-only write that
  // g2 judges) and moves the rest (space writes that g1 judges). The orphan pass runs after EVERY space write, so a
  // refused move answers g1's code — never g2's "restrict the page itself first", which points at a page the mover
  // cannot see. One exception, at the depth bound: a moved page exactly LIFECYCLE_MAX_DEPTH below the re-rooted root
  // leaves the orphan's g2 walk one step short, so g2 still answers (refused either way). Allowed moves end the same
  // in either order (the equivalence cases below).
  describe('#1083: g1 decides a move-to-space before the orphan pass, so one move has one refusal code', () => {
    /** Every row (incl. position and trash stamp), every restriction, and the outbox: a refusal changes none of it. */
    const snapshot = async () =>
      JSON.stringify({
        pages: await pg`select id, space_id, parent_page_id, position, deleted_at, deleted_by_id from pages order by id`,
        access: await accessRows(),
        outbox: await outboxCount(),
      });
    const refusedWithNothingChanged = async () => {
      const before = await snapshot();
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe(RESTRICTED_SPACE_MOVE);
      expect(await snapshot()).toBe(before);
    };
    /** The live roots left in the source space, in the order the tree shows them. */
    const liveSourceRoots = async () =>
      (
        await pg<{ id: string; position: string }[]>`
          select id, position from pages where space_id = ${S1} and parent_page_id is null and deleted_at is null
          order by position collate "C", id`
      ).map((r) => ({ ...r }));

    it('a RESTRICTED root with a HIDDEN unrestricted TRASHED child (the content smoke’s 10e shape) → g1, nothing changes', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1), { trashed: STAMP });
      await restrict(uuid(1));
      hidden.add(uuid(2));
      await refusedWithNothingChanged();
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1), deletedAt: STAMP });
      expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S1 }]);
    });

    it('a RESTRICTED root with a HIDDEN unrestricted LIVE child → g1, nothing changes', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await restrict(uuid(1));
      hidden.add(uuid(2));
      await refusedWithNothingChanged();
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1), deletedAt: null });
    });

    it('a VISIBLE restricted sub-page whose HIDDEN unrestricted trashed child would be orphaned → g1 (the orphan pass follows the CHILDREN’s space write too)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      await restrict(uuid(2));
      hidden.add(uuid(3));
      await refusedWithNothingChanged();
      expect(await row(uuid(3))).toMatchObject({ spaceId: S1, parentPageId: uuid(2), deletedAt: STAMP });
      expect(await accessRows()).toEqual([{ pageId: uuid(2), spaceId: S1 }]);
    });

    // Equivalence (order-independent by design): #1083 leaves an allowed move with an orphan unchanged; it ends in
    // the state below.
    const seedOrphanTree = async () => {
      // 1 → 2 (live, HIDDEN, unrestricted) → 3 (trashed); 1 → 4 (live, visible). 3 is pruned with its parent.
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2), { trashed: STAMP });
      await page(uuid(4), uuid(1));
      hidden.add(uuid(2));
    };
    const expectOrphanEndState = async () => {
      expect(await row(uuid(1))).toMatchObject({ spaceId: S2, parentPageId: null, deletedAt: null });
      expect(await row(uuid(4))).toMatchObject({ spaceId: S2, parentPageId: uuid(1), deletedAt: null });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: null, deletedAt: null });
      expect(await row(uuid(3))).toMatchObject({ spaceId: S1, parentPageId: uuid(2), deletedAt: STAMP });
      const [{ position }] = await pg<{ position: string | null }[]>`select position from pages where id = ${uuid(2)}`;
      expect(position).toEqual(expect.any(String));
      expect(await accessRows()).toEqual([]);
    };

    it('equivalence: an unrestricted root with a hidden unrestricted child (and a trashed grandchild) → resolved; the child is a source root, its subtree and trash stamp kept', async () => {
      await seedOrphanTree();
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
      await expectOrphanEndState();
    });

    it('equivalence, through a CALLER transaction (the conditional-op path): same end state; the orphan sorts after every remaining live source root', async () => {
      await seedOrphanTree();
      // Other live roots in the source space, one sorting after the moved root (COLLATE "C": 'Z' < 'a').
      await page(uuid(5), null);
      await page(uuid(6), null);
      await pg`update pages set position = 'Zz' where id = ${uuid(5)}`;
      await pg`update pages set position = 'a5' where id = ${uuid(6)}`;
      const root = await fresh(uuid(1));
      expect(
        await outcome(db.transaction().execute((trx) => pages.movePageToSpace(root, S2, USER, trx as never))),
      ).toBe('resolved');
      await expectOrphanEndState();
      const roots = await liveSourceRoots();
      expect(roots.map((r) => r.id).sort()).toEqual([uuid(2), uuid(5), uuid(6)].sort());
      expect(roots[roots.length - 1].id).toBe(uuid(2));
    });
  });

  describe('g1 (#589): no page leaves an ARCHIVED space (an archived space is frozen against irreversible removal)', () => {
    const archive = (space: string) => pg`update spaces set deleted_at = now() where id = ${space}`;
    afterEach(async () => {
      await pg`update spaces set deleted_at = null`;
    });

    it('refuses the native move-to-space of a page out of an archived space — the whole write rolls back', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await archive(S1);
      const outboxBefore = await outboxCount();
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe(ARCHIVED_SPACE_MOVE);
      expect(await row(uuid(1))).toMatchObject({ spaceId: S1, parentPageId: null });
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
      expect(await outboxCount()).toBe(outboxBefore);
    });

    it('refuses the move when the mover cannot see a child (the orphan pass follows the space writes): the archived-space code, nothing changes', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1)); // hidden, live
      await page(uuid(3), uuid(1), { trashed: STAMP }); // hidden, trashed
      await page(uuid(4), uuid(1)); // visible
      hidden.add(uuid(2)).add(uuid(3));
      await archive(S1);
      const before = JSON.stringify(await pg`select id, space_id, parent_page_id, position, deleted_at from pages order by id`);
      const outboxBefore = await outboxCount();
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe(ARCHIVED_SPACE_MOVE);
      expect(JSON.stringify(await pg`select id, space_id, parent_page_id, position, deleted_at from pages order by id`)).toBe(before);
      expect(await outboxCount()).toBe(outboxBefore);
    });

    it('refuses a raw space_id change too (every write path, not just the engine’s)', async () => {
      await page(uuid(1), null);
      await archive(S1);
      expect(await outcome(pg`update pages set space_id = ${S2} where id = ${uuid(1)}`)).toBe(ARCHIVED_SPACE_MOVE);
    });

    it('allows a move WITHIN the archived space, a space_id write that does not change it, and a move INTO one', async () => {
      await page(uuid(1), null);
      await page(uuid(2), null);
      await page(uuid(3), null, { space: S2 });
      await archive(S1);
      expect(await outcome(move(uuid(2), uuid(1)))).toBe('resolved');
      expect(await outcome(pg`update pages set space_id = ${S1} where id = ${uuid(1)}`)).toBe('resolved');
      expect(await outcome(moveToSpace(uuid(3), S1))).toBe('resolved');
      expect(await row(uuid(3))).toMatchObject({ spaceId: S1 });
    });

    it('control: the same move out of a LIVE space is allowed', async () => {
      await page(uuid(1), null);
      expect(await outcome(moveToSpace(uuid(1), S2))).toBe('resolved');
    });

    it('the real driver error maps to a 409 with a fixed body (no ids)', async () => {
      await page(uuid(1), null);
      await archive(S1);
      const err = await moveToSpace(uuid(1), S2).then(() => null, (e) => e);
      const mapped = toPageGuardConflict(err);
      expect(mapped).toBeInstanceOf(ConflictException);
      expect(mapped!.getResponse()).toEqual({ message: expect.any(String), code: ARCHIVED_SPACE_MOVE });
      expect(JSON.stringify(mapped!.getResponse())).not.toContain(uuid(1));
    });
  });

  describe('g2: a parent change may not take an unrestricted page out of, or into, a restricted section', () => {
    it('refuses moving it to the root or under an unrestricted page', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), null);
      await restrict(uuid(1));
      expect(await outcome(move(uuid(2), null))).toBe(RESTRICTION_STRIP);
      expect(await outcome(move(uuid(2), uuid(3)))).toBe(RESTRICTION_STRIP);
      expect((await row(uuid(2))).parentPageId).toBe(uuid(1));
    });

    it('#625: refuses an unrestricted page INTO a section (from the root, from another section, deeper in one), and nothing moves', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), null);
      await page(uuid(4), uuid(3));
      await page(uuid(5), null);
      await page(uuid(7), uuid(1));
      await restrict(uuid(1));
      await restrict(uuid(3));
      const outboxBefore = await outboxCount();
      expect(await outcome(move(uuid(5), uuid(1)))).toBe(RESTRICTED_SECTION_ENTRY); // unrestricted → into a section
      expect(await outcome(move(uuid(5), uuid(4)))).toBe(RESTRICTED_SECTION_ENTRY); // → under an unrestricted page inside one
      expect(await outcome(move(uuid(2), uuid(4)))).toBe(RESTRICTED_SECTION_ENTRY); // one section → another (strip passes first)
      expect(await outcome(move(uuid(2), uuid(7)))).toBe(RESTRICTED_SECTION_ENTRY); // within its own section
      expect(await row(uuid(5))).toMatchObject({ parentPageId: null });
      expect(await row(uuid(2))).toMatchObject({ parentPageId: uuid(1) });
      expect(await outboxCount()).toBe(outboxBefore);
    });

    it('allows a page restricted itself anywhere (into a section, between sections, out to the root), and an open move outside sections', async () => {
      await page(uuid(1), null);
      await page(uuid(3), null);
      await page(uuid(4), uuid(3));
      await page(uuid(5), null);
      await page(uuid(6), uuid(1));
      await page(uuid(8), null);
      await restrict(uuid(1));
      await restrict(uuid(3));
      await restrict(uuid(6));
      expect(await outcome(move(uuid(6), uuid(4)))).toBe('resolved'); // own restriction: section → another
      expect(await outcome(move(uuid(6), null))).toBe('resolved'); // carries its own restriction
      expect(await outcome(move(uuid(6), uuid(1)))).toBe('resolved'); // back into a section
      expect(await outcome(move(uuid(5), uuid(8)))).toBe('resolved'); // control: no section anywhere
      expect(await outcome(move(uuid(5), null))).toBe('resolved');
    });

    it('an unfinished walk counts as restricted BEFORE the move and as unrestricted AFTER it', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2));
      await page(uuid(4), uuid(2));
      await page(uuid(8), null);
      await restrict(uuid(4));
      await restrict(uuid(8));
      // A legacy cycle 1 ↔ 2, built past the guards as a pre-guard row would be.
      await pg`alter table pages disable trigger user`;
      await pg`update pages set parent_page_id = ${uuid(2)} where id = ${uuid(1)}`;
      await pg`alter table pages enable trigger user`;
      expect(await outcome(move(uuid(3), null))).toBe(RESTRICTION_STRIP); // out of the cycle: before = restricted
      // #625: not out of the section (strip passes), but into another without its own restriction: entry.
      expect(await outcome(move(uuid(3), uuid(8)))).toBe(RESTRICTED_SECTION_ENTRY);
      expect(await outcome(move(uuid(4), null))).toBe('resolved'); // restricted itself
    });

    it('an unfinished walk AFTER the move counts as unrestricted: a page cannot be moved from under a restriction into a legacy cycle', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2));
      await page(uuid(4), null);
      await page(uuid(5), uuid(4));
      await restrict(uuid(4));
      // 5 sits under the restricted 4. 1 ↔ 2 is a legacy cycle (no root, no restriction), built past the guards.
      await pg`alter table pages disable trigger user`;
      await pg`update pages set parent_page_id = ${uuid(2)} where id = ${uuid(1)}`;
      await pg`alter table pages enable trigger user`;
      expect(await outcome(move(uuid(5), uuid(1)))).toBe(RESTRICTION_STRIP); // after = unfinished and no restriction
      expect((await row(uuid(5))).parentPageId).toBe(uuid(4));
      expect(await outcome(move(uuid(5), uuid(3)))).toBe(RESTRICTION_STRIP); // the same, one step deeper in the cycle
      expect(await outcome(move(uuid(5), null))).toBe(RESTRICTION_STRIP); // control: out to the root
    });

    it('#625: an unfinished walk AFTER the move, for an OPEN page, counts as restricted: entry (fails closed)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), uuid(2));
      await page(uuid(5), null);
      await pg`alter table pages disable trigger user`;
      await pg`update pages set parent_page_id = ${uuid(2)} where id = ${uuid(1)}`; // 1 ↔ 2: no root, no restriction
      await pg`alter table pages enable trigger user`;
      expect(await outcome(move(uuid(5), uuid(3)))).toBe(RESTRICTED_SECTION_ENTRY);
      expect((await row(uuid(5))).parentPageId).toBeNull();
    });

    it('a restore that would detach an unrestricted page from its trashed RESTRICTED parent is refused, and NOTHING changes (#556)', async () => {
      await page(uuid(1), null, { trashed: true });
      await page(uuid(2), uuid(1), { trashed: true });
      await page(uuid(3), uuid(2), { trashed: true });
      await restrict(uuid(1));
      const outboxBefore = await outboxCount();
      expect(await outcome(pageRepo.restorePage(uuid(2), WS))).toBe(RESTRICTION_STRIP);
      // Seam #172 (#556): the un-trash and the detach are one transaction, so the refused detach rolls the un-trash
      // back too — the page and its sub-page stay in the trash under their restricted parent (never half-restored).
      expect(await row(uuid(2))).toMatchObject({ parentPageId: uuid(1), deletedAt: expect.any(Date) });
      expect(await row(uuid(3))).toMatchObject({ parentPageId: uuid(2), deletedAt: expect.any(Date) });
      expect(await outboxCount()).toBe(outboxBefore);
      expect(emitted).not.toContain(EventName.PAGE_RESTORED);
    });

    it('a restore detaching from an UNRESTRICTED trashed parent still works', async () => {
      await page(uuid(1), null, { trashed: true });
      await page(uuid(2), uuid(1), { trashed: true });
      expect(await outcome(pageRepo.restorePage(uuid(2), WS))).toBe('resolved');
      expect(await row(uuid(2))).toMatchObject({ parentPageId: null, deletedAt: null });
      expect(emitted).toContain(EventName.PAGE_RESTORED);
    });

    // With the per-workspace lock held elsewhere, a write that takes it would wait; `lock_timeout` turns that wait
    // into a failure (55P03) instead of a hung suite.
    // `unsafe` (bound params): postgres.js's TransactionSql type loses the tagged-template call signature.
    const underHeldLock = async (statement: string, params: string[]): Promise<string> => {
      const holder = await side.reserve();
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(${WS}::text))`;
        return await pg
          .begin(async (tx) => {
            await tx.unsafe(`set local lock_timeout = '500ms'`);
            await tx.unsafe(statement, params);
          })
          .then(
            () => 'no wait',
            (e) => ((e as { code?: string }).code === '55P03' ? 'waited on the lock' : `unexpected: ${(e as Error).message}`),
          );
      } finally {
        await holder`rollback`;
        holder.release();
      }
    };

    it('a write that sets neither space nor a new parent never takes the lock or walks (a reorder, a rename)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await restrict(uuid(1));
      expect(await underHeldLock(`update pages set position = 'b0', title = 'x' where id = $1`, [uuid(2)])).toBe('no wait');
      expect(await underHeldLock('update pages set parent_page_id = $1 where id = $2', [uuid(1), uuid(2)])).toBe('no wait');
      await pg`update pages set title = 'y' where id = ${uuid(2)}`;
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
    });

    it('a write that SETS space_id takes the lock even when the value is unchanged (g1 guards every moved row)', async () => {
      await page(uuid(1), null);
      expect(await underHeldLock('update pages set space_id = $1 where id = $2', [S1, uuid(1)])).toBe('waited on the lock');
    });
  });

  // g1 fires on every UPDATE that SETS space_id, so a title edit in a restricted section stays lock-free only while the
  // real write payloads leave space_id out. These drive the real `PageService.update` and the collab store's
  // `PageRepo.updatePage` payload against a page under a restricted ancestor, with the workspace lock held elsewhere.
  describe('the ordinary write paths never take the guards’ lock (no spaceId in their payloads)', () => {
    /** 'done' when `write` finishes while another session holds the per-workspace lock; 'blocked' when it parks on it. */
    const underHeldWorkspaceLock = async (write: () => Promise<unknown>): Promise<'done' | 'blocked'> => {
      const holder = await side.reserve();
      let writing: Promise<unknown> | undefined;
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(${WS}::text))`;
        writing = write();
        const raced = await Promise.race([
          writing.then(() => 'done' as const),
          new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 1500)),
        ]);
        return raced;
      } finally {
        await holder`rollback`;
        holder.release();
        await writing?.catch(() => undefined);
      }
    };
    const seedRestrictedSection = async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await restrict(uuid(1));
    };

    it('PageService.update (title, icon) on a page under a restricted ancestor', async () => {
      await seedRestrictedSection();
      const target = await fresh(uuid(2));
      expect(await underHeldWorkspaceLock(() => pages.update(target, { pageId: uuid(2), title: 't', icon: 'i' } as never, { id: USER } as never))).toBe('done');
      expect(await row(uuid(2))).toMatchObject({ spaceId: S1, parentPageId: uuid(1) });
      expect((await pg`select title, icon from pages where id = ${uuid(2)}`)[0]).toMatchObject({ title: 't', icon: 'i' });
    });

    it('the collab store’s PageRepo.updatePage payload (content, text, ydoc, contributors)', async () => {
      await seedRestrictedSection();
      expect(
        await underHeldWorkspaceLock(() =>
          pageRepo.updatePage(
            {
              content: { type: 'doc', content: [] },
              textContent: 'x',
              ydoc: Buffer.from([1, 2, 3]),
              lastUpdatedById: USER,
              contributorIds: [USER],
            } as never,
            uuid(2),
          ),
        ),
      ).toBe('done');
      expect((await pg`select text_content from pages where id = ${uuid(2)}`)[0]).toMatchObject({ text_content: 'x' });
    });

    it('control: a write that sets spaceId parks on the same lock (the harness can see a block)', async () => {
      await seedRestrictedSection();
      expect(await underHeldWorkspaceLock(() => pageRepo.updatePage({ spaceId: S1, title: 't' } as never, uuid(2)))).toBe('blocked');
    });
  });

  describe('g0 + the per-workspace lock: a restrict and a move serialize', () => {
    it('g0 takes page_access.space_id from the page, never from a stale caller read', async () => {
      await page(uuid(1), null, { space: S2 });
      await permRepo.insertPageAccess({ pageId: uuid(1), workspaceId: WS, spaceId: S1, accessLevel: 'members' } as never);
      expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S2 }]);
    });

    it('an UPDATE of a restriction row takes space_id from the page too, never from the written value', async () => {
      await page(uuid(1), null);
      await restrict(uuid(1));
      await pg`update page_access set space_id = ${S2}, access_level = 'members' where page_id = ${uuid(1)}`;
      expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S1 }]);
    });

    it('an UPDATE of a restriction row takes the per-workspace lock (the guard fires on update, not only on insert)', async () => {
      await page(uuid(1), null);
      await restrict(uuid(1));
      const holder = await side.reserve();
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(${WS}::text))`;
        const outcomeUnderLock = await pg
          .begin(async (tx) => {
            await tx.unsafe(`set local lock_timeout = '500ms'`);
            await tx.unsafe(`update page_access set access_level = 'members' where page_id = $1`, [uuid(1)]);
          })
          .then(
            () => 'no wait',
            (e) => ((e as { code?: string }).code === '55P03' ? 'waited on the lock' : `unexpected: ${(e as Error).message}`),
          );
        expect(outcomeUnderLock).toBe('waited on the lock');
      } finally {
        await holder`rollback`;
        holder.release();
      }
    });

    it('restrict committed first ⇒ a racing move-to-space (real upstream path) waits, then is refused', async () => {
      await page(uuid(1), null);
      const x = await side.reserve();
      let moving: Promise<string>;
      try {
        await x`begin`;
        await x`insert into page_access (page_id, workspace_id, space_id, access_level) values (${uuid(1)}, ${WS}, ${S1}, 'members')`;
        moving = outcome(moveToSpace(uuid(1), S2));
        await waitForLockWaiter();
        await x`commit`;
      } finally {
        x.release();
      }
      expect(await moving!).toBe(RESTRICTED_SPACE_MOVE);
      expect(await row(uuid(1))).toMatchObject({ spaceId: S1 });
      expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S1 }]);
    });

    it('move committed first ⇒ a racing restrict (real repo, stale space) waits, then lands in the NEW space', async () => {
      await page(uuid(1), null);
      const x = await side.reserve();
      let restricting: Promise<unknown>;
      try {
        await x`begin`;
        await x`update pages set space_id = ${S2} where id = ${uuid(1)}`;
        restricting = permRepo.insertPageAccess({ pageId: uuid(1), workspaceId: WS, spaceId: S1, accessLevel: 'members' } as never);
        await waitForLockWaiter();
        await x`commit`;
      } finally {
        x.release();
      }
      await restricting!;
      expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S2 }]);
      // …so deleting the OLD space no longer cascades the restriction away (the page lives in S2).
      await pg`delete from spaces where id = ${S1}`;
      try {
        expect(await accessRows()).toEqual([{ pageId: uuid(1), spaceId: S2 }]);
      } finally {
        await pg`insert into spaces (id, workspace_id) values (${S1}, ${WS})`;
      }
    });

    it('#625: restrict committed first ⇒ a racing move of an open page INTO it waits, then is refused (entry)', async () => {
      await page(uuid(1), null);
      await page(uuid(2), null);
      const x = await side.reserve();
      let moving: Promise<string>;
      try {
        await x`begin`;
        await x`insert into page_access (page_id, workspace_id, space_id, access_level) values (${uuid(1)}, ${WS}, ${S1}, 'members')`;
        moving = outcome(move(uuid(2), uuid(1))); // an open target at read time
        await waitForLockWaiter();
        await x`commit`;
      } finally {
        x.release();
      }
      expect(await moving!).toBe(RESTRICTED_SECTION_ENTRY);
      expect((await row(uuid(2))).parentPageId).toBeNull();
    });

    it('the lock is taken even when the page looks unrestricted: an ancestor restricted concurrently is seen', async () => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      const x = await side.reserve();
      let moving: Promise<string>;
      try {
        await x`begin`;
        await x`insert into page_access (page_id, workspace_id, space_id, access_level) values (${uuid(1)}, ${WS}, ${S1}, 'members')`;
        moving = outcome(move(uuid(2), null)); // unrestricted lineage at read time
        await waitForLockWaiter();
        await x`commit`;
      } finally {
        x.release();
      }
      expect(await moving!).toBe(RESTRICTION_STRIP);
      expect((await row(uuid(2))).parentPageId).toBe(uuid(1));
    });
  });

  describe('installer', () => {
    it.each(['ccc_page_restriction_guard', 'ccc_page_space_guard'])('is idempotent and runs no DDL when current; a disabled %s is re-established', async (trigger) => {
      expect(await installer.isCurrent()).toBe(true);
      expect(await installer.install()).toBe(false);
      await pg.unsafe(`alter table pages disable trigger ${trigger}`);
      expect(await installer.isCurrent()).toBe(false);
      expect(await installer.install()).toBe(true);
      expect(await installer.isCurrent()).toBe(true);
    });

    it('does nothing outside remote mode', async () => {
      const spy = jest.spyOn(PageRestrictionGuardInstaller.prototype, 'install');
      await new PageRestrictionGuardInstaller(db as never, 'native' as never).onApplicationBootstrap();
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe('the REAL driver error maps to a 409 with a fixed body (no ids)', () => {
    it.each([
      ['restricted space move', RESTRICTED_SPACE_MOVE],
      ['restriction strip', RESTRICTION_STRIP],
      ['restricted section entry (#625)', RESTRICTED_SECTION_ENTRY],
      ['cycle', 'ccc_page_no_cycle'],
    ])('%s', async (_name, constraint) => {
      await page(uuid(1), null);
      await page(uuid(2), uuid(1));
      await page(uuid(3), null);
      await restrict(uuid(1));
      const write =
        constraint === RESTRICTED_SPACE_MOVE
          ? moveToSpace(uuid(1), S2)
          : constraint === RESTRICTION_STRIP
            ? move(uuid(2), null)
            : constraint === RESTRICTED_SECTION_ENTRY
              ? move(uuid(3), uuid(1))
              : move(uuid(1), uuid(2));
      const err = await write.then(() => null, (e) => e);
      const mapped = toPageGuardConflict(err);
      expect(mapped).toBeInstanceOf(ConflictException);
      expect(mapped!.getResponse()).toEqual({ message: expect.any(String), code: constraint });
      expect(JSON.stringify(mapped!.getResponse())).not.toContain(uuid(1));
    });
  });
});
