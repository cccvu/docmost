import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { HttpException, Logger } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import { requirePg, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';
import { ClsServiceManager } from 'nestjs-cls';
import { bindCreateEffectsPort, takeCommittedCreate } from './create-under-parent';

// PageService imports the collab gateway, whose lib0/hocuspocus ESM graph jest cannot load; create never touches it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

/**
 * `PageService.create` under a parent, on real Postgres, against a concurrent writer on a second connection that holds
 * the parent row the way a move to another space (or a trash) does: `FOR NO KEY UPDATE`, then a write.
 *
 *   - the writer first: the create WAITS on the parent row, and once the writer commits it sees the parent's new space
 *     (or its trash stamp) and answers 404 with nothing inserted — never a live child left in the old space;
 *   - the create first: the writer's row lock WAITS until the create commits, so a re-walk under its lock sees the
 *     child;
 *   - a caller transaction (the keyed create) takes the same lock inside that transaction;
 *   - a parent held past the create's own lock bound → 503 `engine_busy`, nothing inserted, one `PAGE_CREATE_BUSY` line;
 *   - the creator-watcher job is queued only after the page is committed (visible from another connection);
 *   - remote mode: a create in its own transaction records the committed row for its route (seam #121,
 *     `noteCommittedCreate`); one in a caller's transaction, or in native mode, records nothing;
 *   - the same rule for `PageService.duplicatePage` in the same space: the copy goes under the original's parent, so
 *     that parent is read `FOR SHARE` in the copy's transaction too (writer first → wait, then 404, nothing copied;
 *     held past the bound → 503 `engine_busy`, one `PAGE_COPY_BUSY` line).
 *
 * Deterministic: every ordering is a promise handoff, and a wait is observed through a bounded `pg_locks` poll; the
 * pass path never sleeps for a fixed time. Self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('create-under-parent');

const SCHEMA = 'create_under_parent_pg_spec';
const WS = uuid(100);
const S1 = uuid(50);
const S2 = uuid(51);
const PARENT = uuid(700);
const ALICE = uuid(900);

/** The busy lines a warn spy saw (any `*_BUSY` token): each busy answer must log exactly one counted token. */
const busyLines = (warn: jest.SpyInstance) =>
  warn.mock.calls.map((c) => String(c[0])).filter((m) => /^[A-Z_]+_BUSY /.test(m));

/** A handoff: `wait` resolves once `open()` is called. */
const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
};

d('PageService.create under a parent that another transaction holds', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let pageService: PageService;
  let pageRepo: PageRepo;
  /** Runs inside the create's transaction right after the page row is inserted (when set). */
  let afterInsert: (() => Promise<void>) | null = null;
  const queued: Array<{ job: string; visible: boolean }> = [];
  /** The service queues without awaiting and the fake `add` reads before it records: settle before reading `queued`. */
  const adds: Promise<void>[] = [];
  const settleQueue = async () => {
    await Promise.all(adds.splice(0));
  };

  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      (r) => `created:${(r as { id: string }).id}`,
      (e) =>
        e instanceof HttpException
          ? `${e.getStatus()}:${(e.getResponse() as { code?: string }).code ?? ''}`
          : `error:${(e as { code?: string }).code ?? (e as Error).message}`,
    );
  const lockWaiters = async () =>
    (await pg<{ c: number }[]>`select count(*)::int as c from pg_locks where not granted`)[0].c;
  /** Resolves 'waiting' once some session waits on a lock; bounded, so a create that never waits cannot hang it. */
  const waitForLockWaiter = async (): Promise<'waiting'> => {
    for (let i = 0; i < 250; i++) {
      if ((await lockWaiters()) > 0) return 'waiting';
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no session ever waited on a lock');
  };
  const children = () =>
    pg<{ id: string; spaceId: string }[]>`
      select id, space_id as "spaceId" from pages where parent_page_id = ${PARENT} order by created_at`;
  const createChild = (trx?: never) =>
    pageService.create(ALICE, WS, { spaceId: S1, parentPageId: PARENT, title: 'Child' } as never, trx);

  beforeAll(async () => {
    // The parent-row lock in either mode; the restricted-section half (remote) is create-under-parent.restricted.pg.spec.
    bindCreateEffectsPort({
      mode: 'native',
      settleRestricted: async () => 'pending',
      audit: () => undefined,
      settleOpen: async () => undefined,
    });
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 4);
    appPg = mkReadModelPg(SCHEMA, 8);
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
    await pg`insert into spaces (id, workspace_id) values (${S1}, ${WS}), (${S2}, ${WS})`;

    const emitter = { emit: () => true };
    pageRepo = new PageRepo(db as never, {} as never, emitter as never);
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
    const noQueue = { add: async () => undefined };
    pageService = new PageService(
      pageRepo,
      // Native mode (no copy guard): every page is visible, so the duplicate copies the whole subtree.
      { filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) => pageIds } as never,
      {} as never,
      db as never,
      {} as never,
      noQueue as never,
      noQueue as never,
      {
        add: (job: string, data: { pageId: string }) => {
          const added = (async () => {
            const seen = await pg`select 1 from pages where id = ${data.pageId}`;
            queued.push({ job, visible: seen.length === 1 });
          })();
          adds.push(added);
          return added;
        },
      } as never,
      emitter as never,
      {} as never,
      { addPageWatchers: async () => undefined } as never,
      { insertTransclusionsForPages: async () => undefined, insertReferencesForPages: async () => undefined } as never,
    );
  });

  beforeEach(async () => {
    await settleQueue(); // a late add from the previous test must not record into this one
    await pg`delete from pages`;
    await pg`insert into pages (id, title, position, space_id, workspace_id) values (${PARENT}, 'Parent', 'a0', ${S1}, ${WS})`;
    queued.length = 0;
    afterInsert = null;
  });

  afterAll(async () => {
    bindCreateEffectsPort(undefined);
    await settleQueue();
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  it.each([
    ['moved to another space', (tx: postgres.Sql) => tx`update pages set space_id = ${S2} where id = ${PARENT}`],
    ['moved to the trash', (tx: postgres.Sql) => tx`update pages set deleted_at = now() where id = ${PARENT}`],
  ])('the parent is being %s first: the create waits, then answers 404 and inserts nothing', async (_name, write) => {
    const locked = gate();
    const commit = gate();
    const writer = pg.begin(async (t) => {
      const tx = t as unknown as postgres.Sql; // postgres.js types TransactionSql without its call signature
      await tx`select id from pages where id = ${PARENT} for no key update`;
      await write(tx);
      locked.open();
      await commit.wait;
    });
    await locked.wait;

    const created = outcome(createChild());
    try {
      // The create must be blocked on the parent row, not finished: without the lock it inserts at once.
      expect(await Promise.race([created.then((o) => `settled:${o}`), waitForLockWaiter()])).toBe('waiting');
    } finally {
      commit.open();
      await writer;
    }
    expect(await created).toBe('404:');
    expect(await children()).toEqual([]);
    await settleQueue();
    expect(queued).toEqual([]);
  });

  it('the create holds the parent first: the writer waits, and its walk under the lock sees the child', async () => {
    const inserted = gate();
    const release = gate();
    afterInsert = async () => {
      inserted.open();
      await release.wait;
    };
    const created = createChild();
    await inserted.wait;

    let seenUnderLock: string[] | null = null;
    const writer = pg.begin(async (t) => {
      const tx = t as unknown as postgres.Sql; // postgres.js types TransactionSql without its call signature
      await tx`select id from pages where id = ${PARENT} for no key update`;
      seenUnderLock = (await tx<{ id: string }[]>`select id from pages where parent_page_id = ${PARENT}`).map((r) => r.id);
    });
    try {
      expect(await Promise.race([writer.then(() => 'settled'), waitForLockWaiter()])).toBe('waiting');
    } finally {
      release.open();
    }
    const page = await created;
    await writer;
    expect(seenUnderLock).toEqual([page.id]);
    expect(await children()).toEqual([{ id: page.id, spaceId: S1 }]);
    // Queued after the commit: the job's own connection already sees the page.
    await settleQueue();
    expect(queued).toEqual([{ job: 'add-page-watchers', visible: true }]);
  });

  it('with a caller transaction the lock is taken inside it: the writer first means 404 for the caller', async () => {
    const locked = gate();
    const commit = gate();
    const writer = pg.begin(async (t) => {
      const tx = t as unknown as postgres.Sql; // postgres.js types TransactionSql without its call signature
      await tx`select id from pages where id = ${PARENT} for no key update`;
      await tx`update pages set space_id = ${S2} where id = ${PARENT}`;
      locked.open();
      await commit.wait;
    });
    await locked.wait;

    const created = outcome(db.transaction().execute((trx) => createChild(trx as never)));
    try {
      expect(await Promise.race([created.then((o) => `settled:${o}`), waitForLockWaiter()])).toBe('waiting');
    } finally {
      commit.open();
      await writer;
    }
    expect(await created).toBe('404:');
    expect(await children()).toEqual([]);
  });

  it('a parent held past the lock bound: 503 engine_busy, nothing inserted, one PAGE_CREATE_BUSY line', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let busy: string[] = [];
    const locked = gate();
    const commit = gate();
    const writer = pg.begin(async (t) => {
      const tx = t as unknown as postgres.Sql; // postgres.js types TransactionSql without its call signature
      await tx`select id from pages where id = ${PARENT} for update`;
      locked.open();
      await commit.wait;
    });
    await locked.wait;
    try {
      expect(await outcome(createChild())).toBe('503:engine_busy');
    } finally {
      commit.open();
      await writer;
      busy = busyLines(warn);
      warn.mockRestore();
    }
    expect(busy).toEqual(['PAGE_CREATE_BUSY code=55P03: answered 503 engine_busy']);
    expect(await children()).toEqual([]);
    await settleQueue();
    expect(queued).toEqual([]);
  }, 15_000);

  it('an uncontended create under a parent inserts the child after its last sibling and queues the watcher', async () => {
    const first = await createChild();
    const second = await createChild();
    const rows = await pg<{ id: string; position: string }[]>`
      select id, position from pages where parent_page_id = ${PARENT} order by position collate "C"`;
    expect(rows.map((r) => r.id)).toEqual([first.id, second.id]);
    await settleQueue();
    expect(queued).toEqual([
      { job: 'add-page-watchers', visible: true },
      { job: 'add-page-watchers', visible: true },
    ]);
  });

  describe('the committed-create record (seam #121)', () => {
    const bind = (mode: 'remote' | 'native') =>
      bindCreateEffectsPort({ mode, settleRestricted: async () => 'pending', audit: () => undefined, settleOpen: async () => undefined });
    afterEach(() => bind('native'));
    /** A root create (no parent lock, so no restricted-section tables) inside a request scope: what it recorded. */
    const rootCreate = (withTrx: boolean) =>
      ClsServiceManager.getClsService().run(async () => {
        const create = (trx?: never) => pageService.create(ALICE, WS, { spaceId: S1, title: 'Root' } as never, trx);
        const page = withTrx ? await db.transaction().execute((trx) => create(trx as never)) : await create();
        return { page, recorded: takeCommittedCreate() };
      });

    it('remote, own transaction: the committed row is recorded for the route', async () => {
      bind('remote');
      const { page, recorded } = await rootCreate(false);
      expect(recorded).toEqual({ pageId: page.id, spaceId: S1, row: page });
      expect(await pg`select 1 from pages where id = ${page.id}`).toHaveLength(1);
    });

    it("remote, a caller's transaction (the keyed create): nothing recorded (the caller answers after its own commit)", async () => {
      bind('remote');
      expect((await rootCreate(true)).recorded).toBeUndefined();
    });

    it('native mode: nothing recorded', async () => {
      bind('native');
      expect((await rootCreate(false)).recorded).toBeUndefined();
    });
  });

  describe('duplicatePage in the same space (the copy goes under the original\'s parent)', () => {
    const ORIGINAL = uuid(710);
    const copies = () =>
      pg<{ id: string }[]>`select id from pages where parent_page_id = ${PARENT} and id <> ${ORIGINAL}`;
    const duplicate = async () => {
      const original = await pageRepo.findById(ORIGINAL);
      return outcome(pageService.duplicatePage(original as never, undefined, { id: ALICE, workspaceId: WS } as never));
    };
    beforeEach(async () => {
      await pg`insert into pages (id, title, position, parent_page_id, space_id, workspace_id)
               values (${ORIGINAL}, 'Original', 'a0', ${PARENT}, ${S1}, ${WS})`;
    });

    it.each([
      ['moved to another space', (tx: postgres.Sql) => tx`update pages set space_id = ${S2} where id in (${PARENT}, ${ORIGINAL})`],
      ['moved to the trash', (tx: postgres.Sql) => tx`update pages set deleted_at = now() where id = ${PARENT}`],
    ])('the parent is being %s first: the copy waits, then answers 404 and copies nothing', async (_name, write) => {
      const locked = gate();
      const commit = gate();
      const writer = pg.begin(async (t) => {
        const tx = t as unknown as postgres.Sql; // postgres.js types TransactionSql without its call signature
        await tx`select id from pages where id in (${PARENT}, ${ORIGINAL}) order by id for no key update`;
        await write(tx);
        locked.open();
        await commit.wait;
      });
      await locked.wait;
      const copied = duplicate();
      try {
        expect(await Promise.race([copied.then((o) => `settled:${o}`), waitForLockWaiter()])).toBe('waiting');
      } finally {
        commit.open();
        await writer;
      }
      expect(await copied).toBe('404:');
      expect(await copies()).toEqual([]);
    });

    it('a parent held past the lock bound: 503 engine_busy, nothing copied, one PAGE_COPY_BUSY line', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      let busy: string[] = [];
      const locked = gate();
      const commit = gate();
      const writer = pg.begin(async (t) => {
        const tx = t as unknown as postgres.Sql;
        await tx`select id from pages where id = ${PARENT} for update`;
        locked.open();
        await commit.wait;
      });
      await locked.wait;
      try {
        expect(await duplicate()).toBe('503:engine_busy');
      } finally {
        commit.open();
        await writer;
        busy = busyLines(warn);
        warn.mockRestore();
      }
      expect(busy).toEqual(['PAGE_COPY_BUSY code=55P03 stage=transaction: answered 503 engine_busy']);
      expect(await copies()).toEqual([]);
    }, 15_000); // bounded by the 2 s lock wait; without the bound the copy would wait for the writer forever

    it('uncontended: the copy lands under the same parent, in the same space', async () => {
      const result = await duplicate();
      expect(result).toMatch(/^created:/);
      const rows = await pg<{ id: string; spaceId: string }[]>`
        select id, space_id as "spaceId" from pages where parent_page_id = ${PARENT} and id <> ${ORIGINAL}`;
      expect(rows).toEqual([{ id: result.slice('created:'.length), spaceId: S1 }]);
    });
  });
});
