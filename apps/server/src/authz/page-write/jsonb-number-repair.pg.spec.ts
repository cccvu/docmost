import * as postgres from 'postgres';
import { readdirSync } from 'fs';
import { join } from 'path';
import { Kysely, Migrator, type Migration } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { uuid, requirePg, mkReadModelPg, bootstrapSchema, ensureMigrationExtensions, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';
import { AuthzOutboxInstaller } from '../../service-bridge/authz-outbox.installer';
import { PageCycleGuardInstaller } from '../../service-bridge/page-cycle-guard.installer';
import { PageRestrictionGuardInstaller } from '../../service-bridge/page-restriction-guard.installer';
import { installHealImageTable } from './heal-image.installer';
import { installJsonbRepair } from './jsonb-number-repair.installer';
import { JSONB_REPAIR_NAME, JsonbNumberRepair, type JsonbRepairOptions, type JsonbRepairTable } from './jsonb-number-repair';
import { JSONB_EXPONENT_PATH, jsonbOverBudgetSql, stringifyWithoutExponentNumbers } from './jsonb-number-budget';

/**
 * #1493 (e): the legacy jsonb number repair on real Postgres, on the REAL Docmost schema (every migration) with the
 * fork's page triggers (the authz outbox, the restriction and cycle guards) and the heal image table, as a remote boot
 * installs them. Rows are written as raw jsonb text (what a pre-budget writer stored), never through the budget
 * serializer. Pins: which rows change, when the completion marker may be written, concurrent writers, the backup and
 * restore, the retention sweep, the SQL walk against the JS projection, and PG 18's depth limits under the default
 * 2 MB stack. Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = requirePg('jsonb number repair (#1493)');

jest.setTimeout(120_000);

const SCHEMA = 'jsonb_number_repair_pg_spec';
const MIGRATIONS = join(__dirname, '..', '..', 'database', 'migrations');
const WS = uuid(1);
const SPACE = uuid(2);
const USER = uuid(3);

/** Over the 64 KiB budget: 300 × `1e308` (309 characters each once stored). */
const overDoc = (tag: string) => ({
  type: 'doc',
  tag,
  keep: 12.5,
  s: '1e308',
  attrs: { width: 640, ratio: 6.02e23, tiny: 1e-7 },
  nums: [...Array(300).fill(1e308), -5e-324, 1e21],
});
/** Exponent-form numbers, but under the budget (100 × 309 characters): stored as written. */
const underDoc = () => ({ type: 'doc', ratio: 6.02e23, nums: Array(100).fill(1e308) });
const legitDoc = () => ({
  type: 'doc',
  attrs: { width: 640, level: 2, ratio: 6.02e23, tiny: 1e-7 },
  content: [{ type: 'text', text: '1e+308 is only text' }],
});
const nest = (depth: number, inner: string) => '['.repeat(depth) + inner + ']'.repeat(depth);
const OVER_NUMS = JSON.stringify(Array(300).fill(1e308));
/** Written by psql: numbers no double holds (a plain one kept exactly, an exponent-form one at 1e29, 250 at 1e300). */
const PSQL_TEXT =
  '{"p": 0.1000000000000000000000000001, "big": 123456789012345678901234567890.5, "nums": [' +
  Array(250).fill('1.00000000000000000000000000001e300').join(',') +
  ']}';

d('legacy jsonb number repair (#1493)', () => {
  let admin: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let logs: string[];
  const mkPg = (max: number, app: string) => mkReadModelPg(`${SCHEMA}, public`, max, { connection: { application_name: app }, types: {} });
  const job = (o: JsonbRepairOptions = {}) =>
    new JsonbNumberRepair(db as never, {
      lockTimeoutMs: 500,
      logger: { log: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m), error: (m: string) => void logs.push(m) },
      ...o,
    });
  const contentText = async (table: string, id: string): Promise<string | null> =>
    (await admin.unsafe(`select content::text as c from ${table} where id = $1`, [id]))[0]?.c ?? null;
  /** The jsonb text Postgres writes for `json` (the JS value's projection, normalized as jsonb). */
  const asJsonb = async (json: string): Promise<string> => (await admin`select (${json}::text)::jsonb::text as t`)[0].t;
  const insert = async (table: JsonbRepairTable, id: string, json: string) => {
    if (table === 'comments') {
      await admin`insert into comments (id, content, page_id, workspace_id, space_id, creator_id) values (${id}, ${json}::text::jsonb, ${uuid(201)}, ${WS}, ${SPACE}, ${USER})`;
    } else if (table === 'pages') {
      await admin`insert into pages (id, slug_id, title, content, space_id, workspace_id, creator_id) values (${id}, ${'s' + id.slice(-6)}, 'p', ${json}::text::jsonb, ${SPACE}, ${WS}, ${USER})`;
    } else if (table === 'page_history') {
      await admin`insert into page_history (id, page_id, content, space_id, workspace_id) values (${id}, ${uuid(201)}, ${json}::text::jsonb, ${SPACE}, ${WS})`;
    } else if (table === 'page_transclusions') {
      await admin`insert into page_transclusions (id, workspace_id, page_id, transclusion_id, content) values (${id}, ${WS}, ${uuid(201)}, ${'t' + id.slice(-6)}, ${json}::text::jsonb)`;
    } else {
      await admin`insert into templates (id, title, content, workspace_id) values (${id}, 't', ${json}::text::jsonb, ${WS})`;
    }
  };
  const ROWS: Array<[JsonbRepairTable, number, () => string, 'over' | 'keep']> = [
    ['pages', 201, () => JSON.stringify(legitDoc()), 'keep'],
    ['pages', 202, () => JSON.stringify(underDoc()), 'keep'],
    ['pages', 203, () => JSON.stringify(overDoc('p')), 'over'],
    ['pages', 204, () => JSON.stringify(overDoc('heal')), 'over'], // heal row with a NULL image
    ['pages', 205, () => PSQL_TEXT, 'over'],
    ['pages', 206, () => `{"type":"doc","x":${nest(508, OVER_NUMS)}}`, 'over'], // as deep as a stored page gets
    ['comments', 101, () => JSON.stringify(legitDoc()), 'keep'],
    ['comments', 102, () => JSON.stringify(underDoc()), 'keep'],
    ['comments', 103, () => JSON.stringify(overDoc('c')), 'over'],
    ['comments', 104, () => `{"type":"doc","content":${nest(1000, OVER_NUMS)}}`, 'over'], // too deep for plpgsql
    ['comments', 105, () => `{"type":"doc","content":${nest(13000, '"1e308"')}}`, 'keep'], // too deep for jsonpath and Node 22's JSON.stringify
    ['comments', 107, () => `{"type":"doc","content":${nest(5000, OVER_NUMS)}}`, 'keep'], // too deep for Node too: unwalkable
    ['page_history', 301, () => JSON.stringify(legitDoc()), 'keep'],
    ['page_history', 302, () => JSON.stringify(underDoc()), 'keep'],
    ['page_history', 303, () => JSON.stringify(overDoc('h')), 'over'],
    ['page_transclusions', 401, () => JSON.stringify(legitDoc()), 'keep'],
    ['page_transclusions', 402, () => JSON.stringify(overDoc('t')), 'over'],
    ['templates', 501, () => JSON.stringify(legitDoc()), 'keep'],
    ['templates', 502, () => JSON.stringify(overDoc('tp')), 'over'],
  ];
  const OVER = ROWS.filter((r) => r[3] === 'over');
  const VIA_NODE = [104]; // over budget, too deep for the plpgsql walk on every build (page 206 is, on arm64)

  const clearContent = async () => {
    await admin`delete from comments`;
    await admin`delete from page_history`;
    await admin`delete from page_transclusions`;
    await admin`delete from templates`;
    await admin`delete from pages`;
    await admin`delete from ccc_jsonb_repair_backup`;
    await admin`delete from ccc_data_repairs`;
  };
  /** Seeds every row (pages first: the others reference page 201) and the heal-NULL page's heal row. */
  const seed = async (): Promise<Map<string, string>> => {
    await clearContent();
    for (const [table, n, json] of [...ROWS].sort((a, b) => Number(b[0] === 'pages') - Number(a[0] === 'pages'))) {
      await insert(table, uuid(n), json());
    }
    await admin`insert into ccc_page_heal_image (page_id, image, row_sha, epoch) values (${uuid(204)}, null, 'sha', 0)`;
    const before = new Map<string, string>();
    for (const [table, n] of ROWS) before.set(uuid(n), (await contentText(table, uuid(n))) as string);
    return before;
  };
  const backups = async (id: string) =>
    admin`select epoch, table_name, original::text as original, repaired::text as repaired, restored_at from ccc_jsonb_repair_backup where row_id = ${id} order by id`;
  const marker = async () => admin`select epoch, completed_at, detail::text as detail from ccc_data_repairs where name = ${JSONB_REPAIR_NAME}`;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    await ensureMigrationExtensions();
    admin = mkPg(4, 'jsonb-repair-admin');
    appPg = mkReadModelPg(`${SCHEMA}, public`, 4, { connection: { application_name: 'jsonb-repair-app' } });
    db = mkReadModelDb(appPg);
    const migrationDb = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: mkPg(1, 'jsonb-repair-migrate') }) });
    try {
      const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
      const migrator = new Migrator({
        db: migrationDb,
        // its own schema: Kysely finds a migration table in any schema, so another spec's would be taken for this one's
        migrationTableSchema: SCHEMA,
        provider: {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          getMigrations: async () => Object.fromEntries(files.map((f) => [f.replace(/\.ts$/, ''), require(join(MIGRATIONS, f)) as Migration])),
        },
      });
      const { error } = await migrator.migrateToLatest();
      if (error) throw error;
    } finally {
      await migrationDb.destroy();
    }
    await (new AuthzOutboxInstaller(db as never, 'remote') as unknown as { install(): Promise<void> }).install();
    await new PageCycleGuardInstaller(db as never, 'remote').install();
    await new PageRestrictionGuardInstaller(db as never, 'remote').install();
    await installHealImageTable(db as never);
    await installJsonbRepair(db as never);
    await installJsonbRepair(db as never); // idempotent
    await admin`insert into workspaces (id, name) values (${WS}, 'Acme')`;
    await admin`insert into users (id, email, workspace_id) values (${USER}, 'u@example.test', ${WS})`;
    await admin`insert into spaces (id, name, slug, workspace_id) values (${SPACE}, 'Eng', 'eng', ${WS})`;
  });

  beforeEach(() => {
    logs = [];
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.end({ timeout: 5 });
  });

  // The limits depend on the build: about 400 and 11,800 levels on arm64, 620 and 10,000 on x86-64 (CI).
  it("PG 18's depth limits under the default 2 MB stack: the plpgsql walk a few hundred levels, jsonpath about 10,000", async () => {
    expect((await admin`show max_stack_depth`)[0].max_stack_depth).toBe('2MB');
    const walk = (depth: number) => admin.unsafe(`select ccc_jsonb_null_exponent_numbers($1::text::jsonb)::text as t`, [nest(depth, '1e308')]);
    expect((await walk(350))[0].t).toBe(nest(350, 'null'));
    await expect(walk(1000)).rejects.toMatchObject({ code: '54001' });
    const scan = (depth: number) => admin.unsafe(`select $1::text::jsonb @? '${JSONB_EXPONENT_PATH}' as hit`, [nest(depth, '1e308')]);
    expect((await scan(9000))[0].hit).toBe(true);
    await expect(scan(13000)).rejects.toMatchObject({ code: '54001' });
  });

  it('the SQL walk writes exactly the JS projection (stringifyWithoutExponentNumbers) on random values', async () => {
    let seedN = 1493;
    const rnd = () => ((seedN = (seedN * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const num = (): number => {
      const pick = rnd();
      if (pick < 0.15) return 0;
      if (pick < 0.3) return Math.round(rnd() * 1e6) / 100;
      const exp = Math.floor(rnd() * 640) - 323;
      const n = (1 + rnd() * 9) * 10 ** exp;
      return Number.isFinite(n) ? (rnd() < 0.5 ? -n : n) : 1e308;
    };
    const value = (depth: number): unknown => {
      const pick = rnd();
      if (depth > 4 || pick < 0.4) return [num, () => 'x1e+21', () => true, () => null, num][Math.floor(rnd() * 5)]();
      if (pick < 0.7) return Array.from({ length: Math.floor(rnd() * 6) }, () => value(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 6) }, (_, i) => [`k${i}`, value(depth + 1)]));
    };
    for (let i = 0; i < 200; i++) {
      const v = value(0);
      const [row] = await admin`
        select ccc_jsonb_null_exponent_numbers((${JSON.stringify(v)}::text)::jsonb)::text as sql,
               ((${stringifyWithoutExponentNumbers(v) as string})::text)::jsonb::text as js`;
      expect(row.sql).toBe(row.js);
    }
    // the boundaries of JSONB_EXPONENT_PATH, as numeric
    const [b] = await admin`select ccc_jsonb_null_exponent_numbers('[1e21, 999999999999999999999, -1e21, 0.000001, 0.00000099, -0.0000001, 0, -0.0]'::jsonb)::text as t`;
    expect(b.t).toBe('[null, 999999999999999999999, null, 0.000001, null, null, 0, 0.0]');
  });

  describe('a deploy over legacy rows', () => {
    let before: Map<string, string>;
    let outbox: number;
    let pageUpdatedAt: string;

    beforeAll(async () => {
      before = await seed();
      outbox = (await admin`select count(*)::int as n from authz_outbox`)[0].n;
      pageUpdatedAt = (await admin`select updated_at::text as u from pages where id = ${uuid(203)}`)[0].u;
    });

    it('selection: only over-budget rows change, to the projection; too deep for plpgsql goes through Node; the heal-NULL page and the comment too deep for Node wait', async () => {
      await expect(job().runOnce()).resolves.toBe('incomplete');
      for (const [table, n, , kind] of ROWS) {
        const id = uuid(n);
        const now = await contentText(table, id);
        const healWaits = n === 204;
        if (kind === 'keep' || healWaits) {
          expect({ id, same: now === before.get(id) }).toEqual({ id, same: true });
          expect(await backups(id)).toHaveLength(0);
        } else if (n === 205) {
          const v = JSON.parse(now as string);
          expect(v.big).toBeNull();
          expect(v.nums.every((x: unknown) => x === null)).toBe(true);
          expect(now).toContain('"p": 0.1000000000000000000000000001'); // a plain number past a double, kept exactly
        } else {
          const expected = await asJsonb(stringifyWithoutExponentNumbers(JSON.parse(before.get(id) as string)) as string);
          expect({ id, now }).toEqual({ id, now: expected });
        }
      }
      const c = JSON.parse((await contentText('comments', uuid(103))) as string);
      expect([c.keep, c.s, c.attrs.width, c.attrs.ratio, c.attrs.tiny]).toEqual([12.5, '1e308', 640, null, null]);
      expect((await admin`select updated_at::text as u from pages where id = ${uuid(203)}`)[0].u).toBe(pageUpdatedAt);
      expect((await admin`select count(*)::int as n from authz_outbox`)[0].n).toBe(outbox);
      for (const table of ['comments', 'pages', 'page_history', 'page_transclusions', 'templates']) {
        expect(logs.some((l) => new RegExp(`^JSONB_NUMBER_REPAIR pass=1 table=${table} scanned=\\d+ repaired=\\d+$`).test(l))).toBe(true);
      }
      // the comments batch fails on the row too deep for jsonpath; each row left for the operator is named once
      expect(logs).toContain('JSONB_NUMBER_REPAIR_SCAN_FAILED stage=check table=comments sqlstate=54001');
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_ROW_SKIPPED'))).toEqual([
        `JSONB_NUMBER_REPAIR_ROW_SKIPPED table=comments id=${uuid(107)} reason=unwalkable`,
        `JSONB_NUMBER_REPAIR_ROW_SKIPPED table=pages id=${uuid(204)} reason=heal`,
      ]);
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_ROW_FAILED'))).toHaveLength(0);
    });

    it('recovery: each backup holds the replaced bytes exactly and what replaced them', async () => {
      for (const [, n] of OVER.filter((r) => r[1] !== 204)) {
        const id = uuid(n);
        const rows = await backups(id);
        expect({ id, rows: rows.length }).toEqual({ id, rows: 1 });
        expect(rows[0].original).toBe(before.get(id));
        expect(rows[0].repaired).toBe(await contentText(rows[0].table_name, id));
        expect(rows[0].epoch).toBe(1);
      }
      for (const n of VIA_NODE) {
        // only Node could have written these: the SQL walk cannot take their original
        await expect(admin`select ccc_jsonb_null_exponent_numbers(original) from ccc_jsonb_repair_backup where row_id = ${uuid(n)}`).rejects.toMatchObject({ code: '54001' });
      }
    });

    it('completion gating: while the heal-NULL page and the comment too deep for Node remain, every run is INCOMPLETE and writes no marker', async () => {
      expect(await marker()).toHaveLength(0);
      await expect(job().runOnce()).resolves.toBe('incomplete');
      expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=2 heal_skipped=1 unwalkable=1 errors=0 busy=0 repaired=0 epoch=1 pass=1');
      expect(await marker()).toHaveLength(0);
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR pass=2'))).toHaveLength(0); // nothing repaired: no verifying pass
      expect(logs).toContain(`JSONB_NUMBER_REPAIR_ROW_SKIPPED table=pages id=${uuid(204)} reason=heal`);
      expect(logs).toContain(`JSONB_NUMBER_REPAIR_ROW_SKIPPED table=comments id=${uuid(107)} reason=unwalkable`);
    });

    it('completion gating: a lock-timeout row keeps it INCOMPLETE; once free, a repairing pass, a verifying pass, then the marker', async () => {
      await admin`update ccc_page_heal_image set image = '\\x00'::bytea where page_id = ${uuid(204)}`; // the page was opened
      await admin`delete from comments where id = ${uuid(107)}`; // the operator removed it
      await insert('comments', uuid(106), JSON.stringify(overDoc('late')));
      const holder = await admin.reserve();
      try {
        await holder`begin`;
        await holder`select id from comments where id = ${uuid(106)} for update`;
        await expect(job().runOnce()).resolves.toBe('incomplete');
        expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=1 heal_skipped=0 unwalkable=0 errors=0 busy=1 repaired=1 epoch=1 pass=1');
        expect(await marker()).toHaveLength(0);
        expect(await backups(uuid(204))).toHaveLength(1); // the heal page, repaired now that its image exists
      } finally {
        await holder`rollback`;
        holder.release();
      }
      logs = [];
      await expect(job().runOnce()).resolves.toBe('complete');
      expect(logs).toContain('JSONB_NUMBER_REPAIR pass=1 table=comments scanned=6 repaired=1');
      expect(logs).toContain('JSONB_NUMBER_REPAIR pass=2 table=comments scanned=6 repaired=0');
      expect(logs.some((l) => l.startsWith('JSONB_NUMBER_REPAIR_COMPLETE epoch=1 passes=2'))).toBe(true);
      const [m] = await marker();
      expect(m.epoch).toBe(1);
      expect(m.completed_at).not.toBeNull();
      expect(JSON.parse(m.detail).passes).toBe(2);
      logs = [];
      await expect(job().runOnce()).resolves.toBe('complete'); // marked: no pass at all
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR pass='))).toHaveLength(0);
      expect((await admin`select count(*)::int as n from authz_outbox`)[0].n).toBe(outbox);
    });

    it('recovery: a restore release (an older epoch) puts back every unchanged row bit-exact and stamps it; an edited row is reported, not overwritten; the new epoch re-repairs the rest once', async () => {
      await admin`update page_transclusions set content = '{"edited": true}'::jsonb where id = ${uuid(402)}`;
      const restoreRelease = () => job({ epoch: 2, restore: [{ epoch: 1 }] });
      await expect(restoreRelease().runOnce()).resolves.toBe('complete');
      for (const [table, n] of OVER) {
        const id = uuid(n);
        const rows = await backups(id);
        const [b1] = rows.filter((r) => r.epoch === 1);
        const e2 = rows.filter((r) => r.epoch === 2);
        if (n === 402) {
          expect(await contentText(table, id)).toBe('{"edited": true}');
          expect(b1.restored_at).toBeNull();
          expect(e2).toHaveLength(0);
        } else {
          expect(b1.restored_at).not.toBeNull();
          // the restore put back the original bit-exact: the new epoch's backup holds it, and the row what replaced it
          expect({ id, rows: e2.length, same: e2[0]?.original === before.get(id) }).toEqual({ id, rows: 1, same: true });
          expect(e2[0].repaired).toBe(await contentText(table, id));
        }
      }
      const late = (await backups(uuid(106))).filter((r) => r.epoch === 2);
      expect(late.map((r) => r.original)).toEqual([await asJsonb(JSON.stringify(overDoc('late')))]);
      expect(logs).toContain(`JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=page_transclusions restored=0 edited=1 gone=0 failed=0 edited_ids=${uuid(402)}`);
      expect(logs).toContain('JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=pages restored=4 edited=0 gone=0 failed=0');
      expect((await marker()).map((m) => m.epoch).sort()).toEqual([1, 2]);
      const total = (await admin`select count(*)::int as n from ccc_jsonb_repair_backup`)[0].n;
      logs = [];
      await expect(restoreRelease().runOnce()).resolves.toBe('complete'); // restored rows are not restored twice; the edited one is reported again
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_RESTORE'))).toEqual([
        `JSONB_NUMBER_REPAIR_RESTORE epoch=1 table=page_transclusions restored=0 edited=1 gone=0 failed=0 edited_ids=${uuid(402)}`,
      ]);
      expect((await admin`select count(*)::int as n from ccc_jsonb_repair_backup`)[0].n).toBe(total);
    });

    it('retention: the sweep removes backups past 90 days and those whose row is gone', async () => {
      await admin`delete from comments where id = ${uuid(103)}`;
      await admin`update ccc_jsonb_repair_backup set repaired_at = now() - interval '91 days' where row_id = ${uuid(303)}`;
      await expect(job().sweep()).resolves.toEqual({ expired: 2, orphaned: 2 }); // each row has an epoch 1 and an epoch 2 backup
      expect(await backups(uuid(103))).toHaveLength(0);
      expect(await backups(uuid(303))).toHaveLength(0);
      expect(await backups(uuid(203))).toHaveLength(2);
    });
  });

  describe('restore epochs', () => {
    let before: Map<string, string>;
    let repairedOnce: Map<string, string | null>;
    const backupRows = async () =>
      admin`select id::text as id, epoch, row_id::text as row_id, original::text as original, restored_at from ccc_jsonb_repair_backup order by id`;
    const contents = async () => {
      const m = new Map<string, string | null>();
      for (const [table, n] of ROWS) m.set(uuid(n), await contentText(table, uuid(n)));
      return m;
    };

    beforeEach(async () => {
      before = await seed();
      await expect(job().runOnce()).resolves.toBe('incomplete'); // epoch 1: the heal-NULL page and comment 107 remain
      repairedOnce = await contents();
      logs = [];
    });

    it('a restore of the current epoch, or a later one, is refused and changes nothing', async () => {
      const backupsBefore = await backupRows();
      await expect(job({ restore: [{ epoch: 1 }, { epoch: 2 }] }).runOnce()).resolves.toBe('incomplete');
      expect(logs).toContain('JSONB_NUMBER_REPAIR_RESTORE_REFUSED epoch=1 current=1');
      expect(logs).toContain('JSONB_NUMBER_REPAIR_RESTORE_REFUSED epoch=2 current=1');
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_RESTORE '))).toHaveLength(0);
      expect(await contents()).toEqual(repairedOnce);
      expect(await backupRows()).toEqual(backupsBefore);
    });

    it('a restore of an older epoch while the newer epoch is incomplete restores once and never loops', async () => {
      const epoch1 = (await backupRows()).length;
      expect(epoch1).toBe(OVER.length - 1); // all but the heal-NULL page
      const restoreRelease = () => job({ epoch: 2, restore: [{ epoch: 1 }] });
      await expect(restoreRelease().runOnce()).resolves.toBe('incomplete');
      const rows = await backupRows();
      expect(rows.filter((r) => r.epoch === 1 && r.restored_at === null)).toHaveLength(0);
      const e2 = rows.filter((r) => r.epoch === 2);
      expect(e2).toHaveLength(epoch1); // the new epoch re-repaired each restored row once, from its original
      for (const r of e2) expect({ id: r.row_id, same: r.original === before.get(r.row_id) }).toEqual({ id: r.row_id, same: true });
      expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=2 heal_skipped=1 unwalkable=1 errors=0 busy=0 repaired=8 epoch=2 pass=1');
      const afterFirst = await contents();
      expect(afterFirst).toEqual(repairedOnce);

      for (let run = 0; run < 2; run++) {
        logs = [];
        await expect(restoreRelease().runOnce()).resolves.toBe('incomplete');
        expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR_RESTORE'))).toHaveLength(0);
        expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=2 heal_skipped=1 unwalkable=1 errors=0 busy=0 repaired=0 epoch=2 pass=1');
        expect(await backupRows()).toEqual(rows);
        expect(await contents()).toEqual(afterFirst);
      }
    });
  });

  describe('concurrency', () => {
    beforeEach(async () => {
      await seed();
      await admin`delete from ccc_page_heal_image`;
      await admin`delete from comments where id = ${uuid(107)}`;
    });

    it('a row rewritten under budget between the scan and the repair is left alone (re-decided under the lock)', async () => {
      const rewritten = '{"type": "doc", "rewritten": 1}';
      const repair = job({
        beforeRepair: async (table, id) => {
          if (id === uuid(303)) await admin`update page_history set content = ${rewritten}::text::jsonb where id = ${id}`;
        },
      });
      await expect(repair.runOnce()).resolves.toBe('complete');
      expect(await contentText('page_history', uuid(303))).toBe(rewritten);
      expect(await backups(uuid(303))).toHaveLength(0);
    });

    it('a write racing the repair is never clobbered', async () => {
      const racing = '{"type": "doc", "racing": 1}';
      let writer: Promise<unknown> | null = null;
      const repair = job({
        lockTimeoutMs: 5000,
        beforeRepair: async (table, id) => {
          if (id !== uuid(203)) return;
          const conn = await admin.reserve();
          await conn`begin`;
          await conn`update pages set content = ${racing}::text::jsonb where id = ${id}`; // holds the row
          writer = new Promise((r) => setTimeout(r, 300)).then(async () => {
            await conn`commit`;
            conn.release();
          });
        },
      });
      await expect(repair.runOnce()).resolves.toBe('complete');
      await writer;
      expect(await contentText('pages', uuid(203))).toBe(racing);
      expect(await backups(uuid(203))).toHaveLength(0);
    });

    it('a shutdown mid-pass aborts it: INCOMPLETE, no marker, and the tables not yet reached are untouched', async () => {
      const repair: JsonbNumberRepair = job({
        beforeRepair: async (table, id) => {
          if (id === uuid(103)) repair.onModuleDestroy();
        },
      });
      await expect(repair.runOnce()).resolves.toBe('incomplete');
      expect(await marker()).toHaveLength(0);
      expect(await backups(uuid(103))).toHaveLength(1); // the batch in hand finishes
      for (const n of [203, 205, 206, 303, 402, 502]) expect({ n, rows: (await backups(uuid(n))).length }).toEqual({ n, rows: 0 });
      expect(logs.filter((l) => l.startsWith('JSONB_NUMBER_REPAIR pass='))).toEqual([
        'JSONB_NUMBER_REPAIR pass=1 table=comments scanned=5 repaired=2',
        'JSONB_NUMBER_REPAIR pass=1 table=pages scanned=0 repaired=0',
      ]);
      expect(logs).toContain('JSONB_NUMBER_REPAIR_INCOMPLETE remaining=0 heal_skipped=0 unwalkable=0 errors=0 busy=0 repaired=2 epoch=1 pass=1');
    });

    it('two runners together are harmless: one runs (the other sees the lock), and even two passes at once repair each row once', async () => {
      const outcomes = await Promise.all([job().runOnce(), job().runOnce()]);
      expect(outcomes).toContain('complete');
      expect(await marker()).toHaveLength(1);
      for (const [, n] of OVER) expect(await backups(uuid(n))).toHaveLength(1);

      await seed();
      await admin`delete from ccc_page_heal_image`;
      await admin`delete from comments where id = ${uuid(107)}`;
      const [a, b] = await Promise.all([job().runPass(1), job().runPass(1)]);
      expect(a.repaired + b.repaired).toBe(OVER.length);
      expect(a.errors + b.errors + a.busy + b.busy).toBe(0);
      for (const [, n] of OVER) expect(await backups(uuid(n))).toHaveLength(1);
    });
  });

  it('the scan predicate is the budget module’s (the repair re-decides with it under the lock)', async () => {
    const [r] = await admin.unsafe(`select ${jsonbOverBudgetSql(`'${JSON.stringify(overDoc('x'))}'::jsonb`)} as over, ${jsonbOverBudgetSql(`'${JSON.stringify(underDoc())}'::jsonb`)} as under`);
    expect([r.over, r.under]).toEqual([true, false]);
  });
});
