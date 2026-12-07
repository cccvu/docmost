import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { Readable } from 'stream';
import { PG_URL, bootstrapSchema, mkReadModelDb, mkReadModelPg } from '../../service-bridge/read-model-pg.testkit';

// import.service statically imports import-formatter, which pulls an ESM-only package jest does not transform (as in
// import.service.spec.ts); importZip never uses it.
jest.mock('../../integrations/import/utils/import-formatter', () => ({}));

import { ImportService } from '../../integrations/import/services/import.service';
import {
  IMPORT_QUEUE,
  ImportQueueLimitException,
  countActiveImports,
  insertWithinImportQueue,
} from './import-admission';

/**
 * wiki-v2 #1035: the import queue limits on real Postgres, with the production Kysely plugins (CamelCasePlugin:
 * `fileTasks` → `file_tasks`). What counts as an active import (an `import` task, `processing`, created in the last
 * 24 h, in the workspace), and that the count + insert under the workspace's advisory lock admits exactly one of two
 * concurrent imports by the same user, through the real `ImportService.importZip`. Self-skips without
 * AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = PG_URL ? describe : describe.skip;
const SCHEMA = 'import_admission_pg_spec';

d('import queue limits on real Postgres (wiki-v2 #1035)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 6);
    db = mkReadModelDb(appPg);
    // The columns Docmost's file_tasks has that the import admission reads or importZip writes.
    await pg.unsafe(`
      create table file_tasks (
        id text primary key,
        type text,
        source text,
        status text,
        file_name text not null,
        file_path text not null,
        file_size bigint,
        file_ext text,
        error_message text,
        creator_id text,
        space_id text,
        workspace_id text not null,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
    `);
  });
  beforeEach(async () => {
    await pg`truncate file_tasks`;
  });
  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  let n = 0;
  const seed = async (row: { type?: string; status?: string; creator: string; ws?: string; ageHours?: number }) => {
    n++;
    await pg`
      insert into file_tasks (id, type, status, file_name, file_path, creator_id, workspace_id, created_at)
      values (${`seed-${n}`}, ${row.type ?? 'import'}, ${row.status ?? 'processing'}, 'a.zip', 'p/a.zip',
              ${row.creator}, ${row.ws ?? 'ws1'}, now() - make_interval(hours => ${row.ageHours ?? 0}))`;
  };

  it("counts only the workspace's import tasks that are processing and under 24 h old", async () => {
    await seed({ creator: 'u1' }); // counts for u1 and the workspace
    await seed({ creator: 'u1', type: 'export' }); // an export task: not an import
    await seed({ creator: 'u1', status: 'success' });
    await seed({ creator: 'u1', status: 'failed' });
    await seed({ creator: 'u1', ageHours: IMPORT_QUEUE.activeWindowHours + 1 }); // older than the window
    await seed({ creator: 'u2', ageHours: IMPORT_QUEUE.activeWindowHours - 1 }); // inside the window
    await seed({ creator: 'u1', ws: 'ws2' }); // another workspace

    await expect(countActiveImports(db as any, { userId: 'u1', workspaceId: 'ws1' })).resolves.toEqual({
      user: 1,
      workspace: 2,
    });
    await expect(countActiveImports(db as any, { userId: 'u3', workspaceId: 'ws1' })).resolves.toEqual({
      user: 0,
      workspace: 2,
    });
  });

  it('only export tasks, old or finished imports: a new import is admitted', async () => {
    await seed({ creator: 'u1', type: 'export' });
    await seed({ creator: 'u1', ageHours: IMPORT_QUEUE.activeWindowHours + 1 });
    await seed({ creator: 'u1', status: 'success' });
    const row = await insertWithinImportQueue(db as any, { userId: 'u1', workspaceId: 'ws1' }, (trx) =>
      trx.insertInto('fileTasks').values(task('t-ok', 'u1')).returningAll().executeTakeFirst(),
    );
    expect(row).toMatchObject({ id: 't-ok', status: 'processing' });
  });

  it('refuses the workspace past 10 active imports, inserting nothing', async () => {
    for (let i = 0; i < IMPORT_QUEUE.perWorkspace; i++) await seed({ creator: `w${i}` });
    await expect(
      insertWithinImportQueue(db as any, { userId: 'new-user', workspaceId: 'ws1' }, (trx) =>
        trx.insertInto('fileTasks').values(task('t-11', 'new-user')).execute(),
      ),
    ).rejects.toMatchObject({ response: { code: 'import_queue_full' } });
    expect((await pg`select count(*)::int as c from file_tasks where id = 't-11'`)[0].c).toBe(0);
  });

  it('two concurrent locked admissions into the last workspace slot: exactly one row', async () => {
    for (let i = 0; i < IMPORT_QUEUE.perWorkspace - 1; i++) await seed({ creator: `w${i}` });
    const admit = (id: string, user: string) =>
      insertWithinImportQueue(db as any, { userId: user, workspaceId: 'ws1' }, async (trx) => {
        // hold the lock a moment, so the other admission really waits on it
        await trx.selectNoFrom((eb) => eb.fn('pg_sleep', [eb.val(0.2)]).as('s')).execute();
        return trx.insertInto('fileTasks').values(task(id, user)).execute();
      });
    const results = await Promise.allSettled([admit('race-a', 'ua'), admit('race-b', 'ub')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refused?.reason).toBeInstanceOf(ImportQueueLimitException);
    expect((await pg`select count(*)::int as c from file_tasks where id like 'race-%'`)[0].c).toBe(1);
  });

  it('two concurrent importZip calls by the same user: one task row, the other refused 429 with its archive deleted', async () => {
    // Both requests stream their archive before either inserts (so both pass the cheap pre-check), then race on
    // the locked count + insert.
    let arrived = 0;
    let releaseUploads!: () => void;
    const bothStreamed = new Promise<void>((r) => (releaseUploads = r));
    const stored = new Set<string>();
    const storage = {
      upload: jest.fn(async (path: string, stream: Readable) => {
        for await (const _ of stream) void _;
        stored.add(path);
        if (++arrived === 2) releaseUploads();
        await bothStreamed;
      }),
      delete: jest.fn(async (path: string) => {
        stored.delete(path);
      }),
    };
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const service = new ImportService({} as any, storage as any, db as any, queue as any, {} as any);
    const zip = () => Promise.resolve({ filename: 'export.zip', file: Readable.from([Buffer.alloc(64)]) } as any);

    const results = await Promise.allSettled([
      service.importZip(zip(), 'generic', 'u1', 'space-1', 'ws1'),
      service.importZip(zip(), 'generic', 'u1', 'space-1', 'ws1'),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refused?.reason).toBeInstanceOf(ImportQueueLimitException);
    expect(refused?.reason.getResponse()).toMatchObject({ code: 'import_in_progress' });

    const rows = await pg`select id, file_path, status from file_tasks`;
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('processing');
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(expect.anything(), { fileTaskId: rows[0].id });
    // the loser's archive is gone; the winner's is the only one left
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect([...stored]).toEqual([rows[0].file_path]);
  });
});

function task(id: string, creatorId: string) {
  return {
    id,
    type: 'import',
    source: 'generic',
    status: 'processing',
    fileName: 'a.zip',
    filePath: `ws1/imports/${id}/a.zip`,
    fileSize: 1,
    fileExt: 'zip',
    creatorId,
    spaceId: 'space-1',
    workspaceId: 'ws1',
  };
}
