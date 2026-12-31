/**
 * CCC integration — NOT upstream Docmost code (#1493).
 *
 * Installs what the legacy jsonb number repair (jsonb-number-repair.ts) needs in Docmost's own database, in the
 * `heal-image.installer.ts` shape: a boot installer rather than a Kysely migration (no upstream file changes), idempotent
 * and advisory-locked so every boot, process and replica may run it, and FAIL-CLOSED (bounded retry, then the boot
 * throws): it only creates new objects, so a failure is a broken database or DDL, best seen at deploy, not hidden in a
 * background retry.
 *
 *   ccc_jsonb_null_exponent_numbers(jsonb) → jsonb
 *       the value with every exponent-form number (the predicate of `JSONB_EXPONENT_PATH`) replaced by `null`; array
 *       order and every other value kept. A recursive plpgsql walk, so the expanded number text never reaches Node.
 *       Raises 54001 (stack depth) on a value nested deeper than a few hundred levels under the default 2 MB stack
 *       (about 400 on arm64, 600 on x86-64).
 *   ccc_data_repairs(name, epoch) primary key
 *       completion markers: a row exists only once a repair's full pass for that epoch came back clean.
 *   ccc_jsonb_repair_backup
 *       the undo log: each repaired row's exact original and what replaced it, written in the repair's transaction.
 *       Read only by the restore and the retention sweep (its originals are the values that expand on read).
 */
import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { KyselyDB } from '@docmost/db/types/kysely.types';

export const JSONB_REPAIR_FUNCTION = 'ccc_jsonb_null_exponent_numbers';
export const DATA_REPAIRS_TABLE = 'ccc_data_repairs';
export const JSONB_REPAIR_BACKUP_TABLE = 'ccc_jsonb_repair_backup';
/** Advisory-lock key serializing the DDL across replicas and processes. Distinct from the other CCC installers'. */
export const JSONB_REPAIR_INSTALL_LOCK_KEY = 1493149301;

const sanitizeInt = (raw: string | undefined, def: number, min: number): number => {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= min ? n : def;
};

/**
 * The bounds are `JSONB_EXPONENT_PATH`'s, compared as `numeric`: keep the two in step (the pg spec compares this
 * function with the JS projection, and the scan predicate with it).
 */
const NULL_EXPONENT_NUMBERS_DDL = `
create or replace function ccc_jsonb_null_exponent_numbers(v jsonb) returns jsonb
language plpgsql immutable strict parallel safe as $fn$
declare
  t text := jsonb_typeof(v);
  n numeric;
  items jsonb[] := '{}';
  ks text[] := '{}';
  e jsonb;
  k text;
begin
  if t = 'number' then
    n := v::numeric;
    if n >= 1e21 or n <= -1e21 or (n <> 0 and n > -0.000001 and n < 0.000001) then
      return 'null'::jsonb;
    end if;
    return v;
  elsif t = 'array' then
    for e in select x from jsonb_array_elements(v) as x loop
      items := items || ccc_jsonb_null_exponent_numbers(e);
    end loop;
    return to_jsonb(items);
  elsif t = 'object' then
    for k, e in select x.key, x.value from jsonb_each(v) as x loop
      ks := ks || k;
      items := items || ccc_jsonb_null_exponent_numbers(e);
    end loop;
    return (select coalesce(jsonb_object_agg(a.k, a.e), '{}'::jsonb) from unnest(ks, items) as a(k, e));
  end if;
  return v;
end
$fn$`;

/** The idempotent DDL, serialized across replicas and processes by a transaction-scoped advisory lock. */
export async function installJsonbRepair(db: KyselyDB): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`set local lock_timeout = '5s'`.execute(trx);
    await sql`select pg_advisory_xact_lock(${JSONB_REPAIR_INSTALL_LOCK_KEY})`.execute(trx);
    await sql.raw(NULL_EXPONENT_NUMBERS_DDL).execute(trx);
    await sql`
      create table if not exists ccc_data_repairs (
        name         text        not null,
        epoch        integer     not null,
        completed_at timestamptz not null default now(),
        detail       jsonb,
        primary key (name, epoch)
      )
    `.execute(trx);
    await sql`
      create table if not exists ccc_jsonb_repair_backup (
        id          bigint      generated always as identity primary key,
        epoch       integer     not null,
        table_name  text        not null,
        row_id      uuid        not null,
        original    jsonb       not null,
        repaired    jsonb       not null,
        repaired_at timestamptz not null default now(),
        restored_at timestamptz
      )
    `.execute(trx);
    await sql`
      create index if not exists ccc_jsonb_repair_backup_epoch_table
        on ccc_jsonb_repair_backup (epoch, table_name, id)
    `.execute(trx);
  });
}

/** The boot install: bounded retries, then a throw that fails the boot (fail closed). */
export async function installJsonbRepairAtBoot(
  db: KyselyDB,
  logger: Pick<Logger, 'log' | 'warn' | 'error'> = new Logger('JsonbRepairInstaller'),
  maxAttempts = sanitizeInt(process.env.JSONB_REPAIR_INSTALL_MAX_ATTEMPTS, 15, 1),
  retryMs = sanitizeInt(process.env.JSONB_REPAIR_INSTALL_RETRY_MS, 2000, 0),
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await installJsonbRepair(db);
      logger.log(`${JSONB_REPAIR_BACKUP_TABLE} and ${JSONB_REPAIR_FUNCTION} ensured on Docmost DB`);
      return;
    } catch (e) {
      const msg = (e as Error).message;
      if (attempt >= maxAttempts) {
        logger.error(`JSONB_REPAIR_INSTALL_FAILED after ${attempt} attempts — refusing to boot: ${msg}`);
        throw new Error(`jsonb repair install failed: ${msg}`);
      }
      logger.warn(`jsonb repair install attempt ${attempt} failed: ${msg}`);
      await new Promise((r) => {
        const t = setTimeout(r, retryMs);
        t.unref?.();
      });
    }
  }
}
