import * as postgres from 'postgres';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { performance } from 'node:perf_hooks';
import { CamelCasePlugin, Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';

/**
 * wiki-v2 issue 1035 on real Postgres: the zip import's insert transaction never commits past the import's deadline
 * (seam #176, import-deadline.ts). These cases run the REAL `FileImportTaskService.processGenericImport`, the real page
 * spill, the real `executeTx` and the real importer re-check (`PdpSpaceMemberRepo` + CASL) against a real engine; only
 * the converter (the child process) and the PDP are doubles. Each failing case ends with the deadline's (or the
 * timeout's) worded failure, nothing committed, every page's attachments queued for deletion, the transaction closed,
 * and the pool still usable (the session was cancelled, never ended: see import-deadline.ts on `transaction_timeout`).
 *   - with less than a minute left the transaction is never opened (the in-transaction check never runs);
 *   - a deadline that passes while pages are inserted stops before the next page's insert;
 *   - a statement still running at the deadline is cancelled then (`pg_cancel_backend`), not at its own timeout;
 *   - a deadline that passes while the in-transaction PDP check is stalled ends the transaction then, not when the PDP
 *     answers;
 *   - the cancel reaches only its own transaction: one that arrives after it ended cancels nothing on that connection;
 *   - `lock_timeout`: an insert blocked behind another session for longer than 10 s fails with its own worded failure.
 *
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres and runs the pg specs in band.
 */
const PG_URL = process.env.AUTHZ_TEST_PG_URL;
const d = PG_URL ? describe : describe.skip;

describe('real-PG import deadline gate', () => {
  it('is not vacuous: runs against a real Postgres when the CI lane requires it', () => {
    if (process.env.AUTHZ_REQUIRE_PG === '1') expect(PG_URL).toBeTruthy();
  });
});

jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, batchConversion: () => ({ mockQueue: true }), untrustedMarkdownToHtml: async (md: string) => md };
});
jest.mock('./metadata-engine', () => ({ readImportMetadata: async () => null }));
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase() }));
jest.mock('./import-format-engine', () => {
  const actual = jest.requireActual('./import-format-engine');
  return {
    ...actual,
    formatImportPage: async (o: { html: string; sourcePageId: string; workspaceId: string; filePathToPageMetaMap: Map<string, { id: string }> }) => {
      const first = o.filePathToPageMetaMap.values().next().value as { id: string };
      return { html: o.html, backlinks: [{ sourcePageId: o.sourcePageId, targetPageId: first.id, workspaceId: o.workspaceId }], pageIcon: undefined };
    },
    parseImportPage: async (html: string) => ({
      title: null,
      prosemirrorJson: { type: 'doc', content: [] },
      textContent: html,
      ydoc: Buffer.from('y'),
    }),
  };
});

import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { PageService } from '../../core/page/services/page.service';
import { BacklinkRepo } from '@docmost/db/repos/backlink/backlink.repo';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PdpSpaceMemberRepo } from '../../authz/pdp-space-member.repo';
import { ImportTaskFailure } from '../content-parse/import-limits';
import { boundImportInsert, IMPORT_DEADLINE_MESSAGE, IMPORT_INSERT_TIMEOUT_MESSAGE, ImportDeadline } from './import-deadline';

jest.setTimeout(60_000);

const SCHEMA = 'import_deadline_pg_spec';
const APP = 'import-1035-app'; // the importer's pool, found by application_name in pg_stat_activity
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WS = uuid(1);
const SPACE = uuid(2);
const IMPORTER = uuid(3);

d('zip import on real Postgres: Postgres ends the insert transaction at the deadline (wiki-v2 #1035)', () => {
  const mkPg = (max: number, app: string): postgres.Sql =>
    postgres(PG_URL as string, {
      max,
      onnotice: () => {},
      connection: { search_path: SCHEMA, application_name: app },
    }) as unknown as postgres.Sql;

  let admin: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let extractDir: string;

  /** The PDP double: the importer's live `space_members` row; `hold` delays its answer (on the given call). */
  const pdp = { calls: 0, before: null as null | ((call: number) => Promise<void>) };
  const fakeAuthz = {
    tryCheckBulk: async (subject: { externalId: string }, checks: Array<{ resourceId: string }>) => {
      const call = ++pdp.calls;
      await pdp.before?.(call);
      const rows = await admin`select role from space_members where user_id = ${subject.externalId} and space_id = ${checks[0].resourceId}`;
      const role = rows[0]?.role as string | undefined;
      return [role === 'admin', role === 'admin' || role === 'writer', !!role];
    },
  };

  /**
   * The importer pool's open transactions: one idle inside a transaction (between statements, or aborted), or one that
   * has written (an xid). A short statement outside any import transaction is not one: the deadline's own
   * fire-and-forget cancel (`pg_cancel_backend`) on the same pool, and the type fetch postgres.js runs first on the new
   * connection that cancel may open, can still be running here on a loaded runner after the import rolled back.
   */
  const openImportTransactionRows = async () =>
    (await admin`select pid, state, left(query, 80) as query from pg_stat_activity where application_name = ${APP}
      and xact_start is not null and (state like 'idle in transaction%' or backend_xid is not null)`).map((r) => ({ ...r }));
  const openImportTransactions = async (): Promise<number> => (await openImportTransactionRows()).length;
  const importedPages = async (): Promise<number> => (await admin`select count(*)::int as n from pages`)[0].n as number;

  const files = (...rels: string[]) => {
    for (const rel of rels) {
      mkdirSync(join(extractDir, rel, '..'), { recursive: true });
      writeFileSync(join(extractDir, rel), `<p>${rel}</p>`);
    }
  };

  /** The service on the real database; `offset` moves the deadline's clock (ms) on top of the real monotonic one. */
  const makeTask = (insertMinMs?: number) => {
    const queued: string[] = [];
    const emitted: unknown[] = [];
    const clock = { offset: 0 };
    const deadline = new ImportDeadline({ insertMinMs, now: () => performance.now() + clock.offset });
    const pageService = {
      nextPagePosition: (spaceId: string, parent?: string, trx?: unknown) =>
        PageService.prototype.nextPagePosition.call({ db }, spaceId, parent, trx as never),
    };
    const repo = new PdpSpaceMemberRepo(db as never, {} as never, {} as never, {} as never, fakeAuthz as never);
    const spaceAbility = new SpaceAbilityFactory(repo);
    const task = new FileImportTaskService(
      {} as never,
      {} as never,
      pageService as never,
      new BacklinkRepo(db as never, {} as never),
      db as never,
      { rewriteAttachments: async ({ html }: { html: string }) => ({ html, linkTargets: [] }) } as never,
      { get: (token: unknown) => (token === SpaceAbilityFactory ? spaceAbility : undefined) } as never,
      { emit: (_name: string, payload: unknown) => void emitted.push(payload) } as never,
      { logBatchWithContext: () => undefined } as never,
      { add: async (_name: string, data: { pageId: string }) => void queued.push(data.pageId) } as never,
    );
    (task as any).logger = { log: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
    const fileTask = { id: 'task-1', source: 'generic', spaceId: SPACE, workspaceId: WS, creatorId: IMPORTER };
    const run = () =>
      task.processGenericImport({ extractDir, fileTask: fileTask as never, deadline }).finally(() => deadline.dispose());
    /** Leaves exactly `ms` on the deadline, from now, and fires it then (as its own timer would at 30 minutes). */
    const leave = (ms: number) => {
      clock.offset += deadline.remainingMs() - ms;
      setTimeout(() => deadline.expire(), ms).unref();
    };
    return { run, queued, emitted, deadline, leave };
  };

  beforeAll(async () => {
    const b = postgres(PG_URL as string, { max: 1, onnotice: () => {} });
    await b`drop schema if exists ${b(SCHEMA)} cascade`;
    await b`create schema ${b(SCHEMA)}`;
    await b.end({ timeout: 5 });
    admin = mkPg(4, 'import-1035-admin');
    appPg = mkPg(3, APP);
    db = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: appPg }), plugins: [new CamelCasePlugin()] });
    await admin.unsafe(`
      create table users (id uuid primary key, email varchar, role varchar, workspace_id uuid,
        deactivated_at timestamptz, deleted_at timestamptz);
      create table groups (id uuid primary key, name varchar);
      create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null, deleted_at timestamptz);
      create table space_members (id uuid primary key default gen_random_uuid(),
        user_id uuid references users (id) on delete cascade, group_id uuid references groups (id) on delete cascade,
        space_id uuid not null references spaces (id) on delete cascade, role varchar not null, deleted_at timestamptz);
      create table group_users (id uuid primary key default gen_random_uuid(),
        user_id uuid not null references users (id) on delete cascade, group_id uuid not null references groups (id) on delete cascade);
      create table pages (id uuid primary key, slug_id varchar, title varchar, icon varchar, content jsonb, text_content text,
        ydoc bytea, position varchar collate "C", parent_page_id uuid references pages (id) on delete cascade,
        space_id uuid not null references spaces (id) on delete cascade, workspace_id uuid not null, creator_id uuid,
        last_updated_by_id uuid, deleted_at timestamptz, created_at timestamptz not null default now());
      create table backlinks (id uuid primary key default gen_random_uuid(), source_page_id uuid not null references pages (id) on delete cascade,
        target_page_id uuid not null references pages (id) on delete cascade, workspace_id uuid not null,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique (source_page_id, target_page_id));
    `);
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    extractDir = mkdtempSync(join(tmpdir(), 'docmost-extract-'));
    await admin`truncate pages, space_members, users, spaces, backlinks cascade`;
    await admin`insert into users (id, workspace_id) values (${IMPORTER}, ${WS})`;
    await admin`insert into spaces (id, name, slug, workspace_id) values (${SPACE}, 'Eng', 'eng', ${WS})`;
    await admin`insert into space_members (user_id, space_id, role) values (${IMPORTER}, ${SPACE}, 'writer')`;
    pdp.calls = 0;
    pdp.before = null;
  });
  afterEach(() => rmSync(extractDir, { recursive: true, force: true }));

  /** After a failed import: nothing committed, no transaction left open, and the pool runs the next import. */
  const nothingCommittedAndPoolUsable = async () => {
    expect(await importedPages()).toBe(0);
    expect(await admin`select count(*)::int as n from backlinks`).toEqual([{ n: 0 }]);
    expect(await openImportTransactionRows()).toEqual([]);
    pdp.before = null;
    await makeTask().run();
    expect(await importedPages()).toBeGreaterThan(0);
  };

  it('control: with time left, the import commits under the statement and lock timeouts', async () => {
    files('a.html', 'b.html');
    const { run, emitted } = makeTask();
    await run();
    expect(await importedPages()).toBe(2);
    expect(emitted).toHaveLength(1);
  });

  it('a deadline that passes while the in-transaction PDP check is stalled: the transaction ends at the deadline', async () => {
    files('a.html', 'b.html');
    const { run, queued, emitted, leave } = makeTask(500);
    const LEFT = 1_500;
    let openDuringCheck = -1;
    let unstall!: () => void;
    const stalled = new Promise<void>((r) => (unstall = r));
    let left = 0;
    pdp.before = async (call) => {
      if (call === 1) (leave(LEFT), (left = performance.now())); // right before the transaction: 1.5 s left
      if (call === 2) {
        // inside the transaction, after every insert: the PDP does not answer (until the spec lets it)
        openDuringCheck = await openImportTransactions();
        await stalled;
      }
    };
    const err = await run().catch((e) => e);
    const ended = performance.now() - left;
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(IMPORT_DEADLINE_MESSAGE);
    expect(openDuringCheck).toBe(1); // the inserts had run; only COMMIT was left
    expect(ended).toBeGreaterThanOrEqual(LEFT - 50);
    expect(ended).toBeLessThan(LEFT + 3_000); // at the deadline, not when (if ever) the PDP answers
    expect(await openImportTransactionRows()).toEqual([]); // rolled back while the PDP is still stalled
    expect(queued).toHaveLength(2); // every page's uploads: the transaction rolled back for certain
    expect(emitted).toHaveLength(0);
    unstall(); // its late answer is discarded
    await nothingCommittedAndPoolUsable();
  });

  it('a statement still running at the deadline is cancelled then, not at its own 60 s timeout', async () => {
    files('a.html', 'b.html');
    await admin.unsafe(`
      create function stall_insert() returns trigger language plpgsql as $$ begin perform pg_sleep(20); return new; end $$;
      create trigger stall_insert before insert on pages for each row execute function stall_insert();
    `);
    try {
      const { run, queued, leave } = makeTask(500);
      const LEFT = 1_000;
      let left = 0;
      pdp.before = async (call) => {
        if (call === 1) (leave(LEFT), (left = performance.now()));
      };
      const err = await run().catch((e) => e);
      const ended = performance.now() - left;
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe(IMPORT_DEADLINE_MESSAGE);
      expect(ended).toBeLessThan(LEFT + 3_000); // the first insert would have slept 20 s
      expect(pdp.calls).toBe(1); // the in-transaction check never ran
      expect(queued).toHaveLength(2);
    } finally {
      await admin.unsafe('drop trigger stall_insert on pages; drop function stall_insert()');
    }
    await nothingCommittedAndPoolUsable();
  });

  it('the cancel names its transaction: inside it a statement is cancelled; after it ended, the connection is not touched', async () => {
    const soloPg = mkPg(1, 'import-1035-solo'); // one connection: the next statement runs on the same backend
    const solo = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: soloPg }) });
    const sleepFor = (s: number) => sql`select pg_sleep(${s})`;
    try {
      // inside: the deadline cancels the statement the transaction is running
      const inside = new ImportDeadline();
      const insideErr = await solo
        .transaction()
        .execute(async (trx) => {
          await boundImportInsert(trx as never, inside, db as never);
          setTimeout(() => inside.expire(), 300);
          await sleepFor(5).execute(trx);
        })
        .catch((e) => e);
      expect(insideErr?.code).toBe('57014');
      inside.dispose();

      // after: the transaction committed with its cancel still armed (never released); the same backend now runs
      // another statement when the deadline fires, and it is not cancelled
      const after = new ImportDeadline();
      await solo.transaction().execute(async (trx) => void (await boundImportInsert(trx as never, after, db as never)));
      setTimeout(() => after.expire(), 300);
      const started = performance.now();
      await expect(sleepFor(1.2).execute(solo)).resolves.toBeDefined();
      expect(performance.now() - started).toBeGreaterThanOrEqual(1_100);
      after.dispose();
    } finally {
      await solo.destroy();
    }
  });

  it('a deadline that passes while pages are inserted: stopped before the next page, before the in-transaction check', async () => {
    files('a.html', 'b.html', 'c.html');
    await admin.unsafe(`
      create function slow_insert() returns trigger language plpgsql as $$ begin perform pg_sleep(0.6); return new; end $$;
      create trigger slow_insert before insert on pages for each row execute function slow_insert();
    `);
    try {
      const { run, queued, leave } = makeTask(500);
      pdp.before = async (call) => {
        if (call === 1) leave(1_000); // 1 s left: the first two inserts start in time, the third does not
      };
      const err = await run().catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe(IMPORT_DEADLINE_MESSAGE);
      expect(pdp.calls).toBe(1); // the in-transaction check never ran
      expect(queued).toHaveLength(3);
    } finally {
      await admin.unsafe('drop trigger slow_insert on pages; drop function slow_insert()');
    }
    await nothingCommittedAndPoolUsable();
  });

  it('with less than a minute left, the transaction is never opened: the worded failure, cleanup queued', async () => {
    files('a.html', 'b.html');
    const { run, queued, leave } = makeTask();
    pdp.before = async (call) => {
      if (call === 1) leave(59_000);
    };
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(IMPORT_DEADLINE_MESSAGE);
    expect(pdp.calls).toBe(1); // the in-transaction check never ran
    expect(queued).toHaveLength(2);
    await nothingCommittedAndPoolUsable();
  });

  it('an insert blocked behind another session for longer than the lock timeout (10 s) fails, worded; nothing commits', async () => {
    files('a.html', 'b.html');
    const { run, queued } = makeTask();
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const holder = admin.begin(async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`lock table backlinks in access exclusive mode`;
      locked();
      await released;
    });
    await holding;
    const started = performance.now();
    const err = await run().catch((e) => e);
    const waited = performance.now() - started;
    release();
    await holder;
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(IMPORT_INSERT_TIMEOUT_MESSAGE);
    expect(waited).toBeGreaterThanOrEqual(9_500);
    expect(waited).toBeLessThan(30_000);
    expect(queued).toHaveLength(2);
    await nothingCommittedAndPoolUsable();
  });
});
