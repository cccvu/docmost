import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { requirePg, bootstrapSchema, mkReadModelDb, mkReadModelPg } from '../../service-bridge/read-model-pg.testkit';
import { markImportTaskFailed } from './import-task-failure';

/**
 * wiki-v2 issue 1032: the failed-import compare-and-set (import-task-failure.ts) on real Postgres, with the
 * production Kysely plugins (CamelCasePlugin: `fileTasks` → `file_tasks`): only a `processing` row is set `failed`;
 * a `success` committed before the failure event is never overwritten. Self-skips without AUTHZ_TEST_PG_URL; the
 * `docmost-authz-pg` CI job provides Postgres.
 */
const d = requirePg('import task failure');
const SCHEMA = 'import_task_failure_pg_spec';

d('the failed-import compare-and-set on real Postgres (wiki-v2 issue 1032)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 2);
    db = mkReadModelDb(appPg);
    await pg.unsafe(`
      create table file_tasks (
        id text primary key,
        status text not null,
        error_message text,
        updated_at timestamptz
      );
      insert into file_tasks (id, status) values ('p', 'processing'), ('s', 'success'), ('f', 'failed');
    `);
  });
  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  const row = async (id: string) => (await pg`select status, error_message from file_tasks where id = ${id}`)[0];

  it('a processing task is set failed with the message', async () => {
    await expect(markImportTaskFailed(db as any, 'p', 'Import failed: x')).resolves.toBe(true);
    expect(await row('p')).toEqual({ status: 'failed', error_message: 'Import failed: x' });
  });

  it('a task that already succeeded (or failed) is left as it was', async () => {
    await expect(markImportTaskFailed(db as any, 's', 'Import failed: late')).resolves.toBe(false);
    expect(await row('s')).toEqual({ status: 'success', error_message: null });
    await expect(markImportTaskFailed(db as any, 'f', 'Import failed: again')).resolves.toBe(false);
    expect(await row('f')).toEqual({ status: 'failed', error_message: null });
  });
});
