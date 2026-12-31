/**
 * CCC integration — NOT upstream Docmost code (#1493).
 *
 * Repairs stored jsonb written before the number budget (jsonb-number-budget.ts) existed: a row whose exponent-form
 * numbers expand past `JSONB_EXPONENT_TEXT_MAX` keeps expanding on every read until it is rewritten. Runs in every
 * process that loads AuthzModule; a session advisory lock lets one run go at a time, and the per-row locks and the
 * completion marker make a second runner harmless.
 *
 * Armed `COMPACTION_ARM_DELAY_MS` after boot (a rolling deploy's pre-fix task may still write such rows until then).
 * Each run: the restores listed in `JSONB_REPAIR_RESTORE` (only of an epoch below the job's own); then, unless the
 * current epoch's marker exists, passes over `JSONB_REPAIR_TABLES`; then the backup retention sweep. A pass is a
 * read-only keyset scan (`JSONB_REPAIR_SCAN_BATCH` ids per statement, a failed batch retried one id at a time) and, per
 * over-budget row, one short transaction: lock it `FOR NO KEY UPDATE` while still over budget, copy its content to
 * `ccc_jsonb_repair_backup` and replace it with `ccc_jsonb_null_exponent_numbers(content)` (no `updated_at` change).
 * Not repaired, and counted as remaining:
 *   - a page whose heal row has a NULL image (its load rebuilds from `content`, verified against the digest of the
 *     content the store wrote; a rewrite would break that rebuild): its next open stores a bounded copy;
 *   - a row too deep for the plpgsql walk (54001) that its Node fallback (`repairInNode`) cannot take either: too
 *     deep for it too, or over `JSONB_REPAIR_NODE_TEXT_MAX_BYTES` of text;
 *   - a lock timeout, deadlock or statement timeout (`busy`).
 * The marker is written only by a pass that found nothing over budget and left nothing remaining or failed, in a run
 * whose restores all succeeded; a pass
 * that only repaired is followed at once by a verifying pass; anything else logs `JSONB_NUMBER_REPAIR_INCOMPLETE` and
 * the run repeats every `JSONB_REPAIR_RETRY_MS`. Each heal or unwalkable row a pass leaves logs
 * `JSONB_NUMBER_REPAIR_ROW_SKIPPED`; every failure logs its SQLSTATE. A failed id read (`SCAN_FAILED stage=ids`) skips
 * the rest of that table for the pass and counts as an error; a failed batch check (`stage=check`) is decided again one
 * id at a time and counts nothing by itself. Logs carry counts and ids only, never content.
 */
import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql, type RawBuilder } from 'kysely';
import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { COMPACTION_ARM_DELAY_MS } from '../collab-ingress/doc-bounds';
import { JSONB_EXPONENT_TEXT_MAX, jsonbOverBudgetSql, stringifyWithoutExponentNumbers } from './jsonb-number-budget';
import { installJsonbRepairAtBoot } from './jsonb-number-repair.installer';

/** The marker's name in `ccc_data_repairs`. */
export const JSONB_REPAIR_NAME = 'jsonb-number-budget';
/** Bump to run the repair again (a new marker), e.g. after a rollback let pre-budget code write again. */
export const JSONB_REPAIR_EPOCH = 1;
/** Every jsonb `content` column the fork writes user content to; each table's key is `id uuid`. */
export const JSONB_REPAIR_TABLES = ['comments', 'pages', 'page_history', 'page_transclusions', 'templates'] as const;
export type JsonbRepairTable = (typeof JSONB_REPAIR_TABLES)[number];

export interface JsonbRepairRestore {
  readonly epoch: number;
  /** One table only; absent: every table of that epoch. */
  readonly table?: JsonbRepairTable;
}
/**
 * Restores shipped by a release: each backup row of the epoch (and table) not yet restored is put back when its row
 * still holds exactly what the repair wrote; a row changed since is reported, never overwritten. A restore names an
 * epoch below `JSONB_REPAIR_EPOCH`, so its release bumps the epoch and the new epoch's repair re-decides every restored
 * row; one of the current epoch or later is refused (the repair would undo it each run, or once marked leave the
 * restored rows over budget).
 */
export const JSONB_REPAIR_RESTORE: ReadonlyArray<JsonbRepairRestore> = [];

/** Session advisory lock: one run at a time across processes and replicas. */
export const JSONB_REPAIR_RUN_LOCK_KEY = 1493149302;
export const JSONB_REPAIR_SCAN_BATCH = 500;
export const JSONB_REPAIR_RETRY_MS = 6 * 60 * 60 * 1000;
export const JSONB_REPAIR_SWEEP_MS = 24 * 60 * 60 * 1000;
export const JSONB_REPAIR_BACKUP_RETENTION_DAYS = 90;
/** Passes per run: a repairing pass is followed by a verifying one; rows that keep appearing stop it here. */
export const JSONB_REPAIR_MAX_PASSES = 3;
/**
 * The most text of one row `repairInNode` reads into this process (measured in Postgres before any of it is sent): twice
 * the largest page document the collab store accepts. A larger row is left unwalkable for the operator.
 */
export const JSONB_REPAIR_NODE_TEXT_MAX_BYTES = 16 * 1024 * 1024;
/** Edited row ids named per restore log line, and failed rows logged per restored table. */
const RESTORE_REPORT_IDS = 20;

const STACK_DEPTH = '54001';
const BUSY_SQLSTATES: ReadonlySet<string> = new Set(['55P03', '40P01', '57014']);
const sqlstate = (e: unknown): string | undefined => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

export interface JsonbRepairOptions {
  armDelayMs?: number;
  retryMs?: number;
  sweepMs?: number;
  epoch?: number;
  restore?: ReadonlyArray<JsonbRepairRestore>;
  batchSize?: number;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  logger?: Pick<Logger, 'log' | 'warn' | 'error'>;
  /** Spec seam for `JSONB_REPAIR_NODE_TEXT_MAX_BYTES`. */
  nodeTextMaxBytes?: number;
  /** Spec seam: runs after the scan selected a row and before its repair transaction. */
  beforeRepair?: (table: JsonbRepairTable, id: string) => Promise<void>;
}
export const JSONB_REPAIR_OPTIONS = Symbol('JSONB_REPAIR_OPTIONS');

export interface JsonbRepairPass {
  pass: number;
  scanned: number;
  /** Rows found over budget (by the scan, or by Node for a comment the scan could not walk). */
  found: number;
  repaired: number;
  healSkipped: number;
  unwalkable: number;
  busy: number;
  errors: number;
  /** The process began shutting down mid-pass. */
  aborted: boolean;
}

export const passRemaining = (p: JsonbRepairPass): number => p.healSkipped + p.unwalkable + p.busy;
export const passClean = (p: JsonbRepairPass): boolean =>
  !p.aborted && p.found === 0 && passRemaining(p) === 0 && p.errors === 0;

export type JsonbRepairOutcome = 'complete' | 'incomplete' | 'busy';
export type JsonbRepairRowOutcome = 'repaired' | 'clean' | 'heal' | 'unwalkable' | 'busy' | 'error';

@Injectable()
export class JsonbNumberRepair implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown {
  private readonly logger: Pick<Logger, 'log' | 'warn' | 'error'>;
  private readonly armDelayMs: number;
  private readonly retryMs: number;
  private readonly sweepMs: number;
  readonly epoch: number;
  private readonly restoreList: ReadonlyArray<JsonbRepairRestore>;
  private readonly batchSize: number;
  private readonly lockTimeoutMs: number;
  private readonly statementTimeoutMs: number;
  private readonly nodeTextMaxBytes: number;
  private readonly beforeRepair?: JsonbRepairOptions['beforeRepair'];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private running = false;

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @Optional() @Inject(JSONB_REPAIR_OPTIONS) options?: JsonbRepairOptions,
  ) {
    const o = options ?? {};
    this.logger = o.logger ?? new Logger(JsonbNumberRepair.name);
    this.armDelayMs = o.armDelayMs ?? COMPACTION_ARM_DELAY_MS;
    this.retryMs = o.retryMs ?? JSONB_REPAIR_RETRY_MS;
    this.sweepMs = o.sweepMs ?? JSONB_REPAIR_SWEEP_MS;
    this.epoch = o.epoch ?? JSONB_REPAIR_EPOCH;
    this.restoreList = o.restore ?? JSONB_REPAIR_RESTORE;
    this.batchSize = o.batchSize ?? JSONB_REPAIR_SCAN_BATCH;
    this.lockTimeoutMs = o.lockTimeoutMs ?? 2000;
    this.statementTimeoutMs = o.statementTimeoutMs ?? 30_000;
    this.nodeTextMaxBytes = o.nodeTextMaxBytes ?? JSONB_REPAIR_NODE_TEXT_MAX_BYTES;
    this.beforeRepair = o.beforeRepair;
  }

  async onApplicationBootstrap(): Promise<void> {
    await installJsonbRepairAtBoot(this.db, this.logger);
    this.schedule(Math.max(0, this.armDelayMs - process.uptime() * 1000));
  }

  onModuleDestroy(): void {
    this.stop();
  }

  beforeApplicationShutdown(): void {
    this.stop();
  }

  /** True while a run is timed (for specs). */
  get armed(): boolean {
    return this.timer !== null;
  }

  private stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    this.timer = null;
    const outcome = await this.runOnce();
    this.schedule(outcome === 'complete' ? this.sweepMs : this.retryMs);
  }

  /** One run (restores, the repair unless marked, the sweep) under the run lock. Never throws. */
  async runOnce(): Promise<JsonbRepairOutcome> {
    if (this.running || this.stopped) return 'busy';
    this.running = true;
    try {
      return await this.db.connection().execute(async (conn) => {
        const { rows } = await sql<{ got: boolean }>`select pg_try_advisory_lock(${JSONB_REPAIR_RUN_LOCK_KEY}) as got`.execute(conn);
        if (rows[0]?.got !== true) return 'busy';
        try {
          const restoreFailed = await this.restore();
          const outcome = (await this.marked()) ? 'complete' : await this.repairToCompletion(restoreFailed);
          await this.sweep();
          return outcome;
        } finally {
          await sql`select pg_advisory_unlock(${JSONB_REPAIR_RUN_LOCK_KEY})`.execute(conn);
        }
      });
    } catch (e) {
      this.logger.warn(`JSONB_NUMBER_REPAIR_FAILED (will retry): ${(e as Error).message}`);
      return 'incomplete';
    } finally {
      this.running = false;
    }
  }

  async marked(): Promise<boolean> {
    const { rows } = await sql<{ one: number }>`
      select 1 as one from ccc_data_repairs where name = ${JSONB_REPAIR_NAME} and epoch = ${this.epoch}
    `.execute(this.db);
    return rows.length > 0;
  }

  /**
   * Passes until one is clean (then the marker) or one leaves something (INCOMPLETE). A restore row that failed this
   * run counts as an error of its first pass: marked, the epoch would never re-decide that row once it is restored.
   */
  async repairToCompletion(restoreFailed = 0): Promise<'complete' | 'incomplete'> {
    let last: JsonbRepairPass | null = null;
    for (let pass = 1; pass <= JSONB_REPAIR_MAX_PASSES; pass++) {
      last = await this.runPass(pass);
      if (pass === 1) last.errors += restoreFailed;
      if (passClean(last)) {
        await sql`
          insert into ccc_data_repairs (name, epoch, detail)
          values (${JSONB_REPAIR_NAME}, ${this.epoch}, cast(${JSON.stringify({ passes: pass, scanned: last.scanned })} as text)::jsonb)
          on conflict (name, epoch) do nothing
        `.execute(this.db);
        this.logger.log(`JSONB_NUMBER_REPAIR_COMPLETE epoch=${this.epoch} passes=${pass} scanned=${last.scanned}`);
        return 'complete';
      }
      if (last.aborted || passRemaining(last) > 0 || last.errors > 0) break;
    }
    const p = last as JsonbRepairPass;
    this.logger.warn(
      `JSONB_NUMBER_REPAIR_INCOMPLETE remaining=${passRemaining(p)} heal_skipped=${p.healSkipped} unwalkable=${p.unwalkable} errors=${p.errors} busy=${p.busy} repaired=${p.repaired} epoch=${this.epoch} pass=${p.pass}`,
    );
    return 'incomplete';
  }

  /** One full pass over every table. */
  async runPass(pass: number): Promise<JsonbRepairPass> {
    const p: JsonbRepairPass = { pass, scanned: 0, found: 0, repaired: 0, healSkipped: 0, unwalkable: 0, busy: 0, errors: 0, aborted: false };
    for (const table of JSONB_REPAIR_TABLES) {
      const before = { scanned: p.scanned, repaired: p.repaired };
      await this.scanTable(table, p);
      this.logger.log(
        `JSONB_NUMBER_REPAIR pass=${pass} table=${table} scanned=${p.scanned - before.scanned} repaired=${p.repaired - before.repaired}`,
      );
      if (p.aborted) break;
    }
    return p;
  }

  private async scanTable(table: JsonbRepairTable, p: JsonbRepairPass): Promise<void> {
    const t = sql.raw(table);
    const over = sql.raw(jsonbOverBudgetSql('content'));
    let after: string | null = null;
    for (;;) {
      if (this.stopped) {
        p.aborted = true;
        return;
      }
      let ids: string[];
      try {
        const rows = await this.readOnly(
          sql<{ id: string }>`select id::text as id from ${t} where ${after === null ? sql`true` : sql`id > ${after}::uuid`} order by id limit ${sql.lit(this.batchSize)}`,
        );
        ids = rows.map((r) => r.id);
      } catch (e) {
        this.logger.warn(`JSONB_NUMBER_REPAIR_SCAN_FAILED stage=ids table=${table} sqlstate=${sqlstate(e) ?? 'none'}`);
        p.errors++;
        return;
      }
      if (ids.length === 0) return;
      p.scanned += ids.length;
      after = ids[ids.length - 1];

      const candidates: string[] = [];
      const nodeWalk: string[] = [];
      try {
        const rows = await this.readOnly(
          sql<{ id: string }>`select id::text as id from ${t} where id = any(${ids}::uuid[]) and ${over} order by id`,
        );
        candidates.push(...rows.map((r) => r.id));
      } catch (e) {
        // One bad row must not hide the others: decide each id on its own.
        this.logger.warn(`JSONB_NUMBER_REPAIR_SCAN_FAILED stage=check table=${table} sqlstate=${sqlstate(e) ?? 'none'}`);
        for (const id of ids) {
          try {
            const rows = await this.readOnly(sql<{ id: string }>`select id::text as id from ${t} where id = ${id}::uuid and ${over}`);
            if (rows.length > 0) candidates.push(id);
          } catch (e) {
            const code = sqlstate(e) ?? '';
            if (code === STACK_DEPTH) nodeWalk.push(id);
            else if (BUSY_SQLSTATES.has(code)) p.busy++;
            else {
              this.logger.warn(`JSONB_NUMBER_REPAIR_ROW_FAILED table=${table} id=${id} sqlstate=${code || 'none'}`);
              p.errors++;
            }
          }
        }
      }

      for (const id of candidates) {
        p.found++;
        if (this.beforeRepair) await this.beforeRepair(table, id);
        let outcome = await this.repairRow(table, id);
        if (outcome === 'unwalkable') outcome = await this.repairInNode(table, id);
        this.count(p, table, id, outcome);
      }
      for (const id of nodeWalk) {
        if (this.beforeRepair) await this.beforeRepair(table, id);
        const outcome = await this.repairInNode(table, id);
        if (outcome !== 'clean') p.found++;
        this.count(p, table, id, outcome);
      }
      if (ids.length < this.batchSize) return;
    }
  }

  private count(p: JsonbRepairPass, table: JsonbRepairTable, id: string, outcome: JsonbRepairRowOutcome): void {
    if (outcome === 'heal' || outcome === 'unwalkable') {
      this.logger.warn(`JSONB_NUMBER_REPAIR_ROW_SKIPPED table=${table} id=${id} reason=${outcome}`);
    }
    if (outcome === 'repaired') p.repaired++;
    else if (outcome === 'heal') p.healSkipped++;
    else if (outcome === 'unwalkable') p.unwalkable++;
    else if (outcome === 'busy') p.busy++;
    else if (outcome === 'error') p.errors++;
  }

  private async readOnly<R>(query: RawBuilder<R>): Promise<R[]> {
    return this.db.transaction().execute(async (trx) => {
      await sql`set transaction read only`.execute(trx);
      await sql`select set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true)`.execute(trx);
      return (await query.execute(trx)).rows;
    });
  }

  /** A write transaction with its waits bounded before its first lock. */
  private async bounded<R>(work: (trx: KyselyDB) => Promise<R>): Promise<R> {
    return this.db.transaction().execute(async (trx) => {
      await sql`select set_config('lock_timeout', ${String(this.lockTimeoutMs)}, true)`.execute(trx);
      await sql`select set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true)`.execute(trx);
      return work(trx as unknown as KyselyDB);
    });
  }

  private rowFailure(table: JsonbRepairTable, id: string, e: unknown): JsonbRepairRowOutcome {
    const code = sqlstate(e);
    if (code === STACK_DEPTH) return 'unwalkable';
    if (code !== undefined && BUSY_SQLSTATES.has(code)) return 'busy';
    this.logger.warn(`JSONB_NUMBER_REPAIR_ROW_FAILED table=${table} id=${id} sqlstate=${code ?? 'none'}`);
    return 'error';
  }

  /** The SQL repair of one row, re-decided under its lock. */
  async repairRow(table: JsonbRepairTable, id: string): Promise<JsonbRepairRowOutcome> {
    const t = sql.raw(table);
    const over = sql.raw(jsonbOverBudgetSql('content'));
    try {
      return await this.bounded(async (trx): Promise<JsonbRepairRowOutcome> => {
        const locked = await sql`select id from ${t} where id = ${id}::uuid and ${over} for no key update`.execute(trx);
        if (locked.rows.length === 0) return 'clean';
        if (table === 'pages') {
          const heal = await sql`select 1 as one from ccc_page_heal_image where page_id = ${id}::uuid and image is null`.execute(trx);
          if (heal.rows.length > 0) return 'heal';
        }
        await sql`
          with b as (
            insert into ccc_jsonb_repair_backup (epoch, table_name, row_id, original, repaired)
            select ${this.epoch}, ${table}, id, content, ccc_jsonb_null_exponent_numbers(content) from ${t} where id = ${id}::uuid
            returning repaired
          )
          update ${t} set content = (select repaired from b) where id = ${id}::uuid
        `.execute(trx);
        return 'repaired';
      });
    } catch (e) {
      return this.rowFailure(table, id, e);
    }
  }

  /**
   * A row too deep for the plpgsql walk (54001), repaired from its text in Node under the same lock, with the same
   * backup. In order, under the lock: the SQL predicate's verdict (false: clean); the row's text size, read in Postgres
   * (over `nodeTextMaxBytes`, or unreadable: unwalkable, and no text reaches this process); a heal-NULL page (heal);
   * only then the text. A row too deep for the predicate too (jsonpath, about 10,000 levels) is decided from that text
   * by `jsonbTextExponentLength`, never rewritten. Past the recursion limit of Node 22's `JSON.stringify` with a replacer
   * (a few thousand levels) the row stays unwalkable. A number past a double's range is written as `null`.
   */
  async repairInNode(table: JsonbRepairTable, id: string): Promise<JsonbRepairRowOutcome> {
    const t = sql.raw(table);
    const over = sql.raw(jsonbOverBudgetSql('content'));
    try {
      return await this.bounded(async (trx): Promise<JsonbRepairRowOutcome> => {
        const locked = await sql`select id from ${t} where id = ${id}::uuid for no key update`.execute(trx);
        if (locked.rows.length === 0) return 'clean';
        let verdict: boolean | null;
        await sql`savepoint ccc_jsonb_verdict`.execute(trx);
        try {
          const res = await sql<{ over: boolean }>`select ${over} as over from ${t} where id = ${id}::uuid`.execute(trx);
          verdict = res.rows[0]?.over === true;
        } catch (e) {
          if (sqlstate(e) !== STACK_DEPTH) throw e;
          await sql`rollback to savepoint ccc_jsonb_verdict`.execute(trx);
          verdict = null;
        }
        if (verdict === false) return 'clean';
        let bytes: number;
        await sql`savepoint ccc_jsonb_size`.execute(trx);
        try {
          const res = await sql<{ bytes: string | number | null }>`
            select octet_length(content::text) as bytes from ${t} where id = ${id}::uuid
          `.execute(trx);
          bytes = Number(res.rows[0]?.bytes ?? 0);
        } catch (e) {
          const code = sqlstate(e);
          if (code !== undefined && BUSY_SQLSTATES.has(code)) throw e;
          // Too large to write out as text at all (54000, XX000): too large for this walk too.
          await sql`rollback to savepoint ccc_jsonb_size`.execute(trx);
          return 'unwalkable';
        }
        if (!(bytes <= this.nodeTextMaxBytes)) return 'unwalkable';
        if (verdict === true && table === 'pages') {
          const heal = await sql`select 1 as one from ccc_page_heal_image where page_id = ${id}::uuid and image is null`.execute(trx);
          if (heal.rows.length > 0) return 'heal';
        }
        const { rows } = await sql<{ body: string | null }>`select content::text as body from ${t} where id = ${id}::uuid`.execute(trx);
        const body = rows[0]?.body;
        if (body === undefined || body === null) return 'clean';
        if (verdict === null) return jsonbTextExponentLength(body) <= JSONB_EXPONENT_TEXT_MAX ? 'clean' : 'unwalkable';
        let replacement: string | undefined;
        try {
          replacement = stringifyWithoutExponentNumbers(JSON.parse(body));
        } catch (e) {
          if (e instanceof RangeError) return 'unwalkable';
          throw e;
        }
        if (replacement === undefined) return 'unwalkable';
        await sql`
          with b as (
            insert into ccc_jsonb_repair_backup (epoch, table_name, row_id, original, repaired)
            select ${this.epoch}, ${table}, id, content, cast(${replacement} as text)::jsonb from ${t} where id = ${id}::uuid
            returning repaired
          )
          update ${t} set content = (select repaired from b) where id = ${id}::uuid
        `.execute(trx);
        return 'repaired';
      });
    } catch (e) {
      return this.rowFailure(table, id, e);
    }
  }

  /**
   * The configured restores of an epoch below the job's own: put back each backup row whose row still holds exactly
   * what the repair wrote. Any other epoch is refused and logged. Returns how many rows failed to restore.
   */
  async restore(): Promise<number> {
    let failedTotal = 0;
    for (const r of this.restoreList) {
      if (!(r.epoch < this.epoch)) {
        this.logger.warn(`JSONB_NUMBER_REPAIR_RESTORE_REFUSED epoch=${r.epoch} current=${this.epoch}`);
        continue;
      }
      const tables = r.table ? [r.table] : JSONB_REPAIR_TABLES;
      for (const table of tables) {
        if (!(JSONB_REPAIR_TABLES as readonly string[]).includes(table)) continue;
        const t = sql.raw(table);
        const { rows } = await sql<{ bid: string; rid: string }>`
          select id::text as bid, row_id::text as rid from ccc_jsonb_repair_backup
           where epoch = ${r.epoch} and table_name = ${table} and restored_at is null order by id
        `.execute(this.db);
        let restored = 0;
        let gone = 0;
        let failed = 0;
        const edited: string[] = [];
        for (const { bid, rid } of rows) {
          try {
            const outcome = await this.bounded(async (trx) => {
              const locked = await sql`select id from ${t} where id = ${rid}::uuid for no key update`.execute(trx);
              if (locked.rows.length === 0) return 'gone';
              // Compare-and-swap: only a row still holding exactly what the repair wrote.
              const put = await sql`
                update ${t} s set content = b.original
                  from ccc_jsonb_repair_backup b
                 where b.id = ${bid}::bigint and s.id = b.row_id and s.content::text = b.repaired::text
              `.execute(trx);
              if (Number(put.numAffectedRows ?? 0) === 0) return 'edited';
              await sql`update ccc_jsonb_repair_backup set restored_at = now() where id = ${bid}::bigint`.execute(trx);
              return 'restored';
            });
            if (outcome === 'restored') restored++;
            else if (outcome === 'gone') gone++;
            else edited.push(rid);
          } catch (e) {
            failed++;
            if (failed <= RESTORE_REPORT_IDS) {
              this.logger.warn(
                `JSONB_NUMBER_REPAIR_RESTORE_FAILED epoch=${r.epoch} table=${table} id=${rid} sqlstate=${sqlstate(e) ?? 'none'}`,
              );
            }
          }
        }
        failedTotal += failed;
        if (rows.length > 0) {
          this.logger.warn(
            `JSONB_NUMBER_REPAIR_RESTORE epoch=${r.epoch} table=${table} restored=${restored} edited=${edited.length} gone=${gone} failed=${failed}` +
              (edited.length > 0 ? ` edited_ids=${edited.slice(0, RESTORE_REPORT_IDS).join(',')}` : ''),
          );
        }
      }
    }
    return failedTotal;
  }

  /** Retention: backup rows past the restore window, and rows whose source row is gone. */
  async sweep(): Promise<{ expired: number; orphaned: number }> {
    const expired = await sql`
      delete from ccc_jsonb_repair_backup
       where repaired_at < now() - make_interval(days => ${sql.lit(JSONB_REPAIR_BACKUP_RETENTION_DAYS)})
    `.execute(this.db);
    let orphaned = 0;
    for (const table of JSONB_REPAIR_TABLES) {
      const res = await sql`
        delete from ccc_jsonb_repair_backup b
         where b.table_name = ${table} and not exists (select 1 from ${sql.raw(table)} s where s.id = b.row_id)
      `.execute(this.db);
      orphaned += Number(res.numAffectedRows ?? 0);
    }
    const out = { expired: Number(expired.numAffectedRows ?? 0), orphaned };
    if (out.expired + out.orphaned > 0) {
      this.logger.log(`JSONB_NUMBER_REPAIR_SWEEP expired=${out.expired} orphaned=${out.orphaned}`);
    }
    return out;
  }
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MINUS = 0x2d;
const DOT = 0x2e;
const ZERO = 0x30;
const isDigit = (c: number): boolean => c >= ZERO && c <= 0x39;
/** A character that may not follow a plain-decimal number in jsonb text (`e`, `E`, `+`, `-`, `.`). */
const notPlainAfter = (c: number): boolean => c === 0x65 || c === 0x45 || c === 0x2b || c === MINUS || c === DOT;

/**
 * The total length of the exponent-form numbers in `text`, jsonb's own text output (`content::text`): what
 * `jsonbExponentTextSql` sums, counted with no jsonpath and no parse, so at any depth. jsonb writes a number in plain
 * decimal with no leading zero, so a number is exponent-form when its integer part has at least 22 digits
 * (|n| ≥ 1e21), or it is `0.` and at least six zeros followed by a non-zero digit (0 < |n| < 1e-6); its whole token
 * counts, sign and trailing zeros included. Strings (keys too) are skipped, escapes included. One pass, linear in the
 * length. Text that is not jsonb output (an unterminated string, a number not in plain decimal) counts as Infinity, so
 * a caller comparing it with the budget fails closed.
 */
export function jsonbTextExponentLength(text: string): number {
  const n = text.length;
  let total = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      let from = i + 1;
      for (;;) {
        const q = text.indexOf('"', from);
        if (q < 0) return Infinity;
        let b = q - 1;
        while (b > i && text.charCodeAt(b) === BACKSLASH) b--;
        from = q + 1;
        if ((q - 1 - b) % 2 === 0) break; // an even run of backslashes: this quote closes the string
      }
      i = from;
    } else if (c === MINUS || isDigit(c)) {
      const start = i;
      if (c === MINUS) i++;
      const intStart = i;
      while (i < n && isDigit(text.charCodeAt(i))) i++;
      const intDigits = i - intStart;
      if (intDigits === 0) return Infinity;
      let fractionZeros = 0;
      let fractionNonZero = false;
      if (i < n && text.charCodeAt(i) === DOT) {
        i++;
        const fractionStart = i;
        while (i < n && text.charCodeAt(i) === ZERO) i++;
        fractionZeros = i - fractionStart;
        while (i < n && isDigit(text.charCodeAt(i))) {
          fractionNonZero = true;
          i++;
        }
        if (i === fractionStart) return Infinity;
      }
      if (i < n && notPlainAfter(text.charCodeAt(i))) return Infinity;
      const zeroInteger = intDigits === 1 && text.charCodeAt(intStart) === ZERO;
      if (intDigits >= 22 || (zeroInteger && fractionNonZero && fractionZeros >= 6)) total += i - start;
    } else {
      i++;
    }
  }
  return total;
}
