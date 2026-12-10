import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { createHash } from 'crypto';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { AUTHZ_MODE, AuthzMode } from '../authz/mode/authz-mode';

/** Advisory-lock key so concurrent replicas / processes serialize the DDL (no DROP/CREATE-trigger race). */
export const OUTBOX_INSTALL_LOCK_KEY = 774615092310;

/** Minimum PostgreSQL major version (server_version_num) the change feed requires: 13 (130000) for the
 *  non-wrapping `xid8` type + `pg_current_xact_id()` + `pg_snapshot_xmin(pg_current_snapshot())` that back the
 *  commit-safe consumption gate (Group D R2, issue #171). Deploy is Postgres 18; this is the floor invariant. */
const MIN_PG_VERSION_NUM = 130000;

/** A TERMINAL install failure (the engine can never satisfy the feed's commit-safety contract). Distinct from
 *  a transient "Docmost tables not ready" so the boot fails IMMEDIATELY without burning the retry budget. */
export class UnsupportedPgVersionError extends Error {
  constructor(readonly versionNum: number) {
    super(
      `PostgreSQL server_version_num ${versionNum} < ${MIN_PG_VERSION_NUM}: the authz change feed requires xid8 / ` +
        `pg_current_xact_id / pg_snapshot_xmin (PG 13+) for its commit-safe watermark`,
    );
    this.name = 'UnsupportedPgVersionError';
  }
}

// The outbox table. `processed_at`/`attempts`/`error` are the LEGACY platform-consumer columns, kept
// for schema compatibility; the platform consumer uses its OWN cursor.
const OUTBOX_TABLE_DDL = `
create table if not exists authz_outbox (
  id           bigserial primary key,
  op           text        not null,
  table_name   text        not null,
  payload      jsonb       not null,
  created_at   timestamptz not null default now(),
  processed_at timestamptz,
  error        text,
  attempts     integer     not null default 0
);
alter table authz_outbox add column if not exists attempts integer not null default 0;
create index if not exists authz_outbox_unprocessed_idx on authz_outbox (id) where processed_at is null;
create index if not exists authz_outbox_created_at_idx on authz_outbox (created_at);`;

// R2 commit-safe watermark: capture the inserting transaction id (xid8, the 64-bit non-wrapping
// FullTransactionId) on every outbox row. The DEFAULT evaluates in the WRITING transaction's context, so
// every trigger (a legacy platform one too, which omits xact_id) gets the correct id. Backfill existing
// rows to a settled sentinel ('3' = the first normal xid8; every pre-migration row is already committed,
// so any value below the live xmin is correct). NOT NULL so a
// null can never be silently withheld by the feed gate (that would be a fail-open skip); the small table
// makes the validating scan trivial. The (xact_id, id) index backs the feed's ordered, gated scan.
const OUTBOX_XACT_DDL = `
alter table authz_outbox add column if not exists xact_id xid8;
update authz_outbox set xact_id = '3'::xid8 where xact_id is null;
alter table authz_outbox alter column xact_id set default pg_current_xact_id();
alter table authz_outbox alter column xact_id set not null;
create index if not exists authz_outbox_xact_idx on authz_outbox (xact_id, id);`;

// GC high-water mark: the max (xact_id, id) ever removed by the retention sweep. The feed's stale-cursor
// check compares a consumer's cursor against this so age-based retention can NEVER silently skip an
// un-consumed event (a consumer at/below this mark gets a 409 -> rebaseline). A singleton row.
const OUTBOX_GC_DDL = `
create table if not exists authz_outbox_gc (
  singleton boolean primary key default true,
  xact_id   xid8    not null default '0',
  id        bigint  not null default 0
);
insert into authz_outbox_gc (singleton) values (true) on conflict do nothing;`;

// The capture function. Stores ONLY the authz-relevant columns per table (jsonb_build_object, never the
// full row) so large columns like pages.content/ydoc never land in the retained outbox. Enriches
// page_permissions with page_id (resolved while the RI cascade still leaves page_access visible). NOTIFY
// on `authz_outbox`, the fork change feed's LISTEN channel (and the legacy platform trigger's).
const CAPTURE_FN = `
create or replace function authz_outbox_capture() returns trigger as $$
declare full_row jsonb; rec jsonb;
begin
  full_row := to_jsonb(case when tg_op = 'DELETE' then OLD else NEW end);
  if (tg_table_name = 'spaces') then
    rec := jsonb_build_object('id', full_row->'id', 'workspace_id', full_row->'workspace_id', 'deleted_at', full_row->'deleted_at');
  elsif (tg_table_name = 'space_members') then
    rec := jsonb_build_object('space_id', full_row->'space_id', 'user_id', full_row->'user_id', 'group_id', full_row->'group_id', 'role', full_row->'role', 'deleted_at', full_row->'deleted_at');
  elsif (tg_table_name = 'group_users') then
    rec := jsonb_build_object('group_id', full_row->'group_id', 'user_id', full_row->'user_id');
  elsif (tg_table_name = 'pages') then
    rec := jsonb_build_object('id', full_row->'id', 'space_id', full_row->'space_id', 'parent_page_id', full_row->'parent_page_id', 'deleted_at', full_row->'deleted_at');
  elsif (tg_table_name = 'page_access') then
    rec := jsonb_build_object('page_id', full_row->'page_id');
  elsif (tg_table_name = 'page_permissions') then
    rec := jsonb_build_object(
      'page_access_id', full_row->'page_access_id', 'user_id', full_row->'user_id',
      'group_id', full_row->'group_id', 'role', full_row->'role',
      'page_id', (select pa.page_id from page_access pa where pa.id = (full_row->>'page_access_id')::uuid)
    );
  else
    rec := full_row;
  end if;
  insert into authz_outbox (op, table_name, payload) values (tg_op, tg_table_name, rec);
  perform pg_notify('authz_outbox', '');
  return null;
end; $$ language plpgsql;`;

// Membership + page-restriction tables: full row triggers (a role change is an UPDATE).
const ROW_TRIGGERS_DDL = ['space_members', 'group_users', 'page_access', 'page_permissions']
  .map(
    (table) => `
drop trigger if exists authz_outbox_${table} on ${table};
create trigger authz_outbox_${table}
  after insert or update or delete on ${table}
  for each row execute function authz_outbox_capture();`,
  )
  .join('\n');

// Pages: structural edges (space + parent) + soft-delete transitions only — a title/content edit must
// NOT churn SpiceDB. Fire on space_id, parent_page_id, deleted_at (a trash/restore is structural).
const PAGES_TRIGGER_DDL = `
drop trigger if exists authz_outbox_pages on pages;
create trigger authz_outbox_pages
  after insert or delete or update of space_id, parent_page_id, deleted_at on pages
  for each row execute function authz_outbox_capture();`;

// Spaces: the space->workspace connective edge (workspace_id) + soft-delete only. NB: deliberately NO
// trigger on `users` — platform-admin is granted by the platform's control plane, never Docmost roles.
const SPACES_TRIGGER_DDL = `
drop trigger if exists authz_outbox_users on users;
drop trigger if exists authz_outbox_spaces on spaces;
create trigger authz_outbox_spaces
  after insert or delete or update of workspace_id, deleted_at on spaces
  for each row execute function authz_outbox_capture();`;

/** Every DDL statement the install runs, in order. Membership tables, then `pages`, then `spaces`: the table-lock order
 *  `PageRestrictionGuardInstaller` (which boots concurrently) follows too. */
const OUTBOX_DDL = [OUTBOX_TABLE_DDL, OUTBOX_XACT_DDL, OUTBOX_GC_DDL, CAPTURE_FN, ROW_TRIGGERS_DDL, PAGES_TRIGGER_DDL, SPACES_TRIGGER_DDL];

/** Changes whenever any DDL above does; stamped on the table and the capture function so an unchanged boot runs no DDL. */
export const AUTHZ_OUTBOX_VERSION = `ccc:${createHash('sha256').update(OUTBOX_DDL.join('\n')).digest('hex').slice(0, 16)}`;

/** The tables that carry a capture trigger, each named `authz_outbox_<table>`. */
const CAPTURED_TABLES = ['space_members', 'group_users', 'page_access', 'page_permissions', 'pages', 'spaces'];

const sanitizeInt = (raw: string | undefined, def: number, min: number): number => {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= min ? n : def;
};

/**
 * CCC service-bridge — NOT upstream Docmost code (Group D, issue #171).
 *
 * Installs the transactional-outbox table + `authz_outbox_capture()` trigger function + the AFTER triggers
 * INSIDE Docmost's OWN database, at boot, when (and only when) `AUTHZ_MODE=remote`. This is the change-data-
 * capture the platform's authz change feed drains. The fork owns its schema, so the platform needs no Docmost DB
 * credentials or DDL/NOTIFY privileges.
 *
 * At-least-once + atomicity: the AFTER trigger writes the outbox row inside Docmost's own write
 * transaction (every write path, all-or-nothing), then `pg_notify` wakes any long-poll. The capture function
 * stores ONLY the authz-relevant columns per table (data minimization + no write amplification — never the
 * large `pages.content`/`ydoc`) and ENRICHES `page_permissions` with `page_id` (resolved from `page_access`
 * while the RI cascade still leaves it visible), so the change feed never needs a live `page_access` lookup.
 *
 * The COMMIT-SAFE WATERMARK (R2, issue #171): an `xact_id xid8` column (the inserting transaction id) whose
 * DEFAULT is `pg_current_xact_id()`, plus a `pg_current_xact_id`/`pg_snapshot_xmin` version invariant (fail-fast
 * in remote) and an `authz_outbox_gc` high-water table, so the feed's `(xact_id, id)` cursor is gap-free under
 * commit reordering AND retention can never silently skip. The column DEFAULT supplies `xact_id`; the capture
 * function never writes it.
 *
 * Design choices:
 *  - A boot installer, NOT a Kysely migration: it runs uniformly in dev + prod (auto-migrate is prod-only),
 *    is GATED on remote mode (native standalone Docmost installs NO CCC DDL), and lives entirely in the
 *    excluded `service-bridge/` prefix (zero upstream-file edits).
 *  - Idempotent + advisory-locked + version-stamped: safe to run on every boot and on every replica. An unchanged
 *    outbox (the stamp on the table and the capture function, every trigger enabled) runs no DDL at all; a changed
 *    one waits at most `lock_timeout` (3 s) for each table lock, `pages` included, then the boot loop retries.
 *  - Safe under MULTIPLE processes: the advisory lock serializes the DDL and it is idempotent. NB:
 *    ServiceBridgeModule is reachable from BOTH entrypoints (the main API AND the separate collab server, via
 *    DatabaseModule -> AuthzModule), so if the collab process is started it ALSO runs this installer + a
 *    LISTEN + a GC timer. That is currently dormant (the image CMD never starts `collab:prod` and nothing
 *    wires a separate collab service) and harmless (advisory-locked DDL + idempotent age-GC); the change-feed
 *    HTTP routes are served by the main API. A dedicated main-API-only gate is a follow-up if the collab
 *    process is ever enabled.
 *  - Superset-compatible with the LEGACY `authz_outbox` the retired platform installer created (keeps
 *    `processed_at`/`attempts`/`error` + the `authz_outbox` NOTIFY channel); an install upgrades it in place.
 *  - FAIL-CLOSED in remote: if the table + triggers cannot be established after the bounded retry, it THROWS
 *    (Nest aborts boot -> the container crashes + alarms) rather than run without CDC (a silent authorization
 *    drift). The internal LISTEN is a latency optimization owned by the feed service and is best-effort (the
 *    backstop poll is the correctness path), consistent with "the durable outbox is the source of truth".
 */
@Injectable()
export class AuthzOutboxInstaller implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuthzOutboxInstaller.name);
  // Bounded retry for the TRANSIENT "Docmost's own migrations have not created the tables yet" case (module
  // init order does NOT guarantee migrations ran before this bootstrap: DatabaseModule imports AuthzModule).
  // After the bound, FAIL the boot in remote rather than run without CDC. Read from env at construction so
  // the fail-closed path is unit-testable (defaults: 30 x 2s).
  private readonly maxAttempts = sanitizeInt(process.env.AUTHZ_OUTBOX_INSTALL_MAX_ATTEMPTS, 30, 1);
  private readonly retryMs = sanitizeInt(process.env.AUTHZ_OUTBOX_INSTALL_RETRY_MS, 2000, 0);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.mode !== 'remote') {
      this.logger.log('AUTHZ_MODE is not remote — skipping authz outbox install (no CCC CDC in native)');
      return;
    }
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const changed = await this.install();
        this.logger.log(
          `authz_outbox table + capture trigger ${changed ? 'installed' : 'already current'} on Docmost DB (remote mode)`,
        );
        return;
      } catch (e) {
        // A too-old engine can NEVER satisfy the feed contract — fail the boot now, do not retry 30x.
        if (e instanceof UnsupportedPgVersionError) {
          this.logger.error(`authz outbox install refused: ${e.message}`);
          throw e;
        }
        const msg = (e as Error).message;
        if (attempt === this.maxAttempts) {
          // Fail-closed: in remote mode a missing feed = silent authorization drift. Crash the boot.
          this.logger.error(`authz outbox install FAILED after ${attempt} attempts — refusing to boot: ${msg}`);
          throw new Error(`authz outbox install failed in remote mode (no change feed): ${msg}`);
        }
        this.logger.warn(`authz outbox install attempt ${attempt} failed (tables not ready or busy?): ${msg}`);
        await new Promise((r) => {
          const t = setTimeout(r, this.retryMs);
          t.unref?.();
        });
      }
    }
  }

  /** True when the installed outbox is this version: stamped table + function, every trigger enabled, none on users. */
  async isCurrent(): Promise<boolean> {
    const res = await sql<{ current: boolean }>`
      select coalesce(
        obj_description(to_regclass('authz_outbox'), 'pg_class') = ${AUTHZ_OUTBOX_VERSION}
        and obj_description(to_regprocedure('authz_outbox_capture()'), 'pg_proc') = ${AUTHZ_OUTBOX_VERSION}
        and to_regclass('authz_outbox_gc') is not null
        and (
          select count(*) from unnest(${CAPTURED_TABLES}::text[]) as c(rel)
          join pg_trigger t on t.tgrelid = to_regclass(c.rel) and t.tgname = 'authz_outbox_' || c.rel
          where t.tgfoid = to_regprocedure('authz_outbox_capture()') and t.tgenabled = 'O'
        ) = ${CAPTURED_TABLES.length}
        and not exists (select 1 from pg_trigger where tgname = 'authz_outbox_users' and tgrelid = to_regclass('users')),
        false) as current
    `.execute(this.db);
    return res.rows[0]?.current === true;
  }

  /**
   * Idempotent: returns false (and runs no DDL) when the outbox is already current. Otherwise the DDL runs in one
   * transaction, serialized across replicas/processes by a transaction-scoped advisory lock, and waits at most
   * `lock_timeout` for each table lock (`pages` included), so traffic never queues behind the install for longer
   * than that (the boot loop retries a timeout).
   */
  async install(): Promise<boolean> {
    if (await this.isCurrent()) return false;
    await this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(${OUTBOX_INSTALL_LOCK_KEY})`.execute(trx);
      await sql`set local lock_timeout = '3s'`.execute(trx);

      // Fail-fast supported-version invariant (Group D R2): the commit-safe watermark needs xid8 +
      // pg_current_xact_id + pg_snapshot_xmin (PG 13+). Assert BEFORE any DDL so a too-old engine crashes the
      // boot immediately (terminal, no retry) rather than installing an unsafe feed.
      const ver = await sql<{ v: number }>`select current_setting('server_version_num')::int as v`.execute(trx);
      const versionNum = Number(ver.rows[0]?.v ?? 0);
      if (versionNum < MIN_PG_VERSION_NUM) throw new UnsupportedPgVersionError(versionNum);

      for (const ddl of OUTBOX_DDL) await sql.raw(ddl).execute(trx);
      await sql.raw(`comment on table authz_outbox is '${AUTHZ_OUTBOX_VERSION}'`).execute(trx);
      await sql.raw(`comment on function authz_outbox_capture() is '${AUTHZ_OUTBOX_VERSION}'`).execute(trx);
    });
    return true;
  }
}
