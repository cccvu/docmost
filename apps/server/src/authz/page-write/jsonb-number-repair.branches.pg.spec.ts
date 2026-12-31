import * as postgres from 'postgres';
import type { Kysely } from 'kysely';
import { bootstrapSchema, mkReadModelDb, mkReadModelPg, requirePg, uuid } from '../../service-bridge/read-model-pg.testkit';
import { installHealImageTable } from './heal-image.installer';
import { installJsonbRepair } from './jsonb-number-repair.installer';
import {
  JSONB_REPAIR_NAME,
  JSONB_REPAIR_RUN_LOCK_KEY,
  JSONB_REPAIR_TABLES,
  JsonbNumberRepair,
  type JsonbRepairOptions,
  type JsonbRepairTable,
} from './jsonb-number-repair';
import { JSONB_EXPONENT_PATH } from './jsonb-number-budget';

/**
 * The repair job's remaining branches on real Postgres, over minimal `(id, content)` tables: a run that finds the run
 * lock held, the restore's `gone`, `failed` and per-table cases, the heal-NULL page on the Node path, the Node path's
 * size cap, and rows too deep for the jsonpath, decided from their text. jsonb-number-repair.pg.spec.ts runs the job on
 * the real Docmost schema. Self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('jsonb number repair branches');

jest.setTimeout(120_000);

const SCHEMA = 'jsonb_number_repair_branches_pg_spec';
const nest = (depth: number, inner: string) => '['.repeat(depth) + inner + ']'.repeat(depth);
/** 300 × 1e308: 92,700 characters once stored, over the 65,536 budget. */
const OVER_NUMS = JSON.stringify(Array(300).fill(1e308));
const UNDER_NUMS = JSON.stringify([...Array(100).fill(1e308), 1e-7]);
const overDoc = () => JSON.stringify({ type: 'doc', nums: Array(300).fill(1e308), keep: 12.5 });

d('jsonb number repair branches on real Postgres', () => {
  let admin: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let logs: string[];
  const job = (o: JsonbRepairOptions = {}) =>
    new JsonbNumberRepair(db as never, {
      lockTimeoutMs: 500,
      logger: { log: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m), error: (m: string) => void logs.push(m) },
      ...o,
    });
  const insert = (table: JsonbRepairTable, id: string, json: string) =>
    admin.unsafe(`insert into ${table} (id, content) values ($1, $2::text::jsonb)`, [id, json]);
  const content = async (table: JsonbRepairTable, id: string): Promise<string | null> =>
    (await admin.unsafe(`select content::text as c from ${table} where id = $1`, [id]))[0]?.c ?? null;
  const backups = (id: string) =>
    admin`select epoch, table_name, restored_at from ccc_jsonb_repair_backup where row_id = ${id} order by id`;
  const marker = () => admin`select epoch from ccc_data_repairs where name = ${JSONB_REPAIR_NAME}`;
  const skipped = () => logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_ROW_SKIPPED'));

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    admin = mkReadModelPg(`${SCHEMA}, public`, 4, { types: {} });
    appPg = mkReadModelPg(`${SCHEMA}, public`, 4);
    db = mkReadModelDb(appPg);
    for (const t of JSONB_REPAIR_TABLES) await admin.unsafe(`create table ${t} (id uuid primary key, content jsonb)`);
    await installHealImageTable(db as never);
    await installJsonbRepair(db as never);
  });

  beforeEach(async () => {
    logs = [];
    await admin.unsafe(
      `truncate ${JSONB_REPAIR_TABLES.join(', ')}, ccc_page_heal_image, ccc_collab_binding_seal, ccc_jsonb_repair_backup, ccc_data_repairs`,
    );
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.end({ timeout: 5 });
  });

  it('another session holding the run lock: the run is busy and writes nothing', async () => {
    await insert('comments', uuid(1), overDoc());
    const before = await content('comments', uuid(1));
    const holder = await admin.reserve();
    try {
      await holder`select pg_advisory_lock(${JSONB_REPAIR_RUN_LOCK_KEY})`;
      await expect(job().runOnce()).resolves.toBe('busy');
    } finally {
      await holder`select pg_advisory_unlock(${JSONB_REPAIR_RUN_LOCK_KEY})`;
      holder.release();
    }
    expect(await content('comments', uuid(1))).toBe(before);
    expect(await backups(uuid(1))).toHaveLength(0);
    expect(await marker()).toHaveLength(0);
    expect(logs).toEqual([]);
    await expect(job().runOnce()).resolves.toBe('complete'); // free again: it runs
    expect(await backups(uuid(1))).toHaveLength(1);
  });

  describe('restore', () => {
    it('a row deleted since its repair is counted gone (and its backup swept as an orphan)', async () => {
      await insert('templates', uuid(2), overDoc());
      await expect(job().runOnce()).resolves.toBe('complete');
      await admin`delete from templates where id = ${uuid(2)}`;
      logs = [];
      await expect(job({ epoch: 2, restore: [{ epoch: 1 }] }).runOnce()).resolves.toBe('complete');
      expect(logs).toContain('JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=templates restored=0 edited=0 gone=1 failed=0');
      expect(await backups(uuid(2))).toHaveLength(0);
    });

    it('a row held by another session past the lock timeout is counted failed with its SQLSTATE, and left as repaired', async () => {
      await insert('comments', uuid(3), overDoc());
      await expect(job().runOnce()).resolves.toBe('complete');
      const repaired = await content('comments', uuid(3));
      logs = [];
      const holder = await admin.reserve();
      try {
        await holder`begin`;
        await holder`select id from comments where id = ${uuid(3)} for update`;
        await job({ epoch: 2, restore: [{ epoch: 1 }], lockTimeoutMs: 100 }).restore();
      } finally {
        await holder`rollback`;
        holder.release();
      }
      expect(logs).toEqual([
        `JSONB_NUMBER_REPAIR_RESTORE_FAILED epoch=1 table=comments id=${uuid(3)} sqlstate=55P03`,
        'JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=comments restored=0 edited=0 gone=0 failed=1',
      ]);
      expect(await content('comments', uuid(3))).toBe(repaired);
      expect((await backups(uuid(3))).map((b) => b.restored_at)).toEqual([null]);
    });

    it('a failed restore keeps the run from marking its epoch; the next run restores, re-repairs, then marks', async () => {
      const id = uuid(10);
      await insert('comments', id, overDoc());
      const original = await content('comments', id);
      await expect(job().runOnce()).resolves.toBe('complete');
      const repaired = await content('comments', id);
      const restoreRelease = (o: JsonbRepairOptions = {}) => job({ epoch: 2, restore: [{ epoch: 1 }], ...o });
      logs = [];
      const holder = await admin.reserve();
      try {
        await holder`begin`;
        await holder`select id from comments where id = ${id} for update`;
        await expect(restoreRelease({ lockTimeoutMs: 100 }).runOnce()).resolves.toBe('incomplete');
      } finally {
        await holder`rollback`;
        holder.release();
      }
      expect(logs).toContain(`JSONB_NUMBER_REPAIR_RESTORE_FAILED epoch=1 table=comments id=${id} sqlstate=55P03`);
      expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=0 heal_skipped=0 unwalkable=0 errors=1 busy=0 repaired=0 epoch=2 pass=1');
      expect((await marker()).map((m) => m.epoch)).toEqual([1]);
      expect(await content('comments', id)).toBe(repaired);

      logs = [];
      await expect(restoreRelease().runOnce()).resolves.toBe('complete');
      expect(logs).toContain('JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=comments restored=1 edited=0 gone=0 failed=0');
      const rows = await admin`select epoch, original::text as original, restored_at from ccc_jsonb_repair_backup where row_id = ${id} order by id`;
      expect(rows.map((r) => [r.epoch, r.restored_at !== null])).toEqual([
        [1, true],
        [2, false],
      ]);
      expect(rows[1].original).toBe(original); // the restored original, re-repaired by epoch 2
      expect(await content('comments', id)).toBe(repaired);
      expect((await marker()).map((m) => m.epoch).sort()).toEqual([1, 2]);
    });

    it('a restore naming one table restores only that table', async () => {
      await insert('templates', uuid(4), overDoc());
      await insert('comments', uuid(5), overDoc());
      const original = await content('templates', uuid(4));
      await expect(job().runOnce()).resolves.toBe('complete');
      logs = [];
      await job({ epoch: 2, restore: [{ epoch: 1, table: 'templates' }] }).restore();
      expect(logs).toEqual(['JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=templates restored=1 edited=0 gone=0 failed=0']);
      expect(await content('templates', uuid(4))).toBe(original);
      expect((await backups(uuid(4)))[0].restored_at).not.toBeNull();
      expect((await backups(uuid(5)))[0].restored_at).toBeNull();
    });
  });

  it('the Node path leaves a heal-NULL page for its heal at any size, unchanged and with no backup; once its image exists it repairs', async () => {
    const id = uuid(6);
    await insert('pages', id, `{"type":"doc","x":${nest(1000, OVER_NUMS)}}`); // too deep for the plpgsql walk
    await admin`insert into ccc_page_heal_image (page_id, image, row_sha, epoch) values (${id}, null, 'sha', 0)`;
    const before = await content('pages', id);
    await expect(job().repairRow('pages', id)).resolves.toBe('heal');
    await expect(job().repairInNode('pages', id)).resolves.toBe('heal');
    await expect(job({ nodeTextMaxBytes: 1 }).repairInNode('pages', id)).resolves.toBe('heal'); // over the size cap too
    expect(await content('pages', id)).toBe(before);
    expect(await backups(id)).toHaveLength(0);
    await admin`update ccc_page_heal_image set image = '\\x00'::bytea where page_id = ${id}`;
    await expect(job().repairInNode('pages', id)).resolves.toBe('repaired');
    expect(await backups(id)).toHaveLength(1);
  });

  it('the Node path reads no row larger than its cap: over it the row stays unwalkable, unchanged and with no backup', async () => {
    const id = uuid(7);
    await insert('comments', id, `{"type":"doc","content":${nest(1000, OVER_NUMS)}}`);
    const before = await content('comments', id);
    const bytes = Number((await admin`select octet_length(content::text) as n from comments where id = ${id}`)[0].n);
    await expect(job({ nodeTextMaxBytes: bytes - 1 }).runOnce()).resolves.toBe('incomplete');
    expect(skipped()).toEqual([`JSONB_NUMBER_REPAIR_ROW_SKIPPED table=comments id=${id} reason=unwalkable`]);
    expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=1 heal_skipped=0 unwalkable=1 errors=0 busy=0 repaired=0 epoch=1 pass=1');
    expect(await content('comments', id)).toBe(before);
    expect(await backups(id)).toHaveLength(0);
    logs = [];
    await expect(job({ nodeTextMaxBytes: bytes }).runOnce()).resolves.toBe('complete'); // exactly at the cap: read and repaired
    expect(await backups(id)).toHaveLength(1);
  });

  it('a row too deep for the jsonpath is decided from its text: under the budget clean, over it unwalkable', async () => {
    const under = uuid(8);
    const over = uuid(9);
    await insert('comments', under, `{"type":"doc","content":${nest(13000, UNDER_NUMS)}}`);
    const scan = (id: string) => admin.unsafe(`select content @? '${JSONB_EXPONENT_PATH}' as hit from comments where id = $1`, [id]);
    await expect(scan(under)).rejects.toMatchObject({ code: '54001' }); // a real jsonpath-too-deep row
    await expect(job().runOnce()).resolves.toBe('complete');
    expect(logs).toContain('JSONB_NUMBER_REPAIR_SCAN_FAILED stage=check table=comments sqlstate=54001');
    expect(skipped()).toEqual([]);
    expect(await backups(under)).toHaveLength(0);

    await admin`delete from ccc_data_repairs`;
    await insert('comments', over, `{"type":"doc","content":${nest(13000, OVER_NUMS)}}`);
    const before = await content('comments', over);
    logs = [];
    await expect(job().runOnce()).resolves.toBe('incomplete');
    expect(skipped()).toEqual([`JSONB_NUMBER_REPAIR_ROW_SKIPPED table=comments id=${over} reason=unwalkable`]);
    expect(await content('comments', over)).toBe(before);
    expect(await backups(over)).toHaveLength(0);
  });
});
