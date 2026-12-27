import { Logger } from '@nestjs/common';
import { Kysely, RawBuilder, sql } from 'kysely';
import { createHash } from 'crypto';

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * The protocol the boot installers share (`AuthzOutboxInstaller`, `PageCycleGuardInstaller`,
 * `PageRestrictionGuardInstaller`): a version stamp, a currentness check that reads the installed definitions,
 * one advisory-locked transaction bounded by `lock_timeout`, a re-check under that lock, and a bounded boot retry
 * that fails closed.
 */

/** A positive integer from the environment, else `def`. */
export const sanitizeInt = (raw: string | undefined, def: number, min: number): number => {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= min ? n : def;
};

/** How long an install waits for each table lock before the boot loop retries. */
export const INSTALL_LOCK_TIMEOUT = '3s';

/**
 * The one order every installer takes table locks in. The installers boot concurrently under different advisory
 * locks, so two of them taking two shared tables in opposite orders can deadlock on a first boot.
 */
export const INSTALL_TABLE_LOCK_ORDER = [
  'space_members',
  'group_users',
  'page_access',
  'page_permissions',
  'pages',
  'users',
  'spaces',
] as const;
export type InstallTable = (typeof INSTALL_TABLE_LOCK_ORDER)[number];

/** One DDL statement (or batch) and the shared tables it locks. */
export interface InstallStep {
  sql: string;
  locks?: readonly InstallTable[];
}

/** A trigger the install creates, and the function it must call. */
export interface StampedTrigger {
  table: string;
  name: string;
  fn: string;
}

export interface VersionedInstallSpec {
  lockKey: number;
  version: string;
  steps: readonly InstallStep[];
  /** Functions stamped with `<version>:<fingerprint>`, as `name(argtypes)`. */
  functions: readonly string[];
  /** Triggers in the fingerprint; each must exist, be enabled and call its function. */
  triggers: readonly StampedTrigger[];
  /** A further boolean condition for "current" (e.g. a table stamp). */
  extraCurrent?: RawBuilder<boolean>;
  /** Runs under the lock, before any DDL; a throw rolls the install back. */
  preflight?: (trx: Kysely<any>) => Promise<void>;
  /** Raw statements run after the DDL, before the function stamps. */
  extraStamps?: readonly string[];
}

/** The stamp value: a hash of the installer's DDL text. */
export const ddlVersion = (ddl: readonly string[]): string =>
  `ccc:${createHash('sha256').update(ddl.join('\n')).digest('hex').slice(0, 16)}`;

/** Throws unless `steps` take their table locks in `INSTALL_TABLE_LOCK_ORDER`. */
export const assertLockOrder = (steps: readonly InstallStep[]): void => {
  let last = -1;
  for (const table of steps.flatMap((s) => s.locks ?? [])) {
    const at = INSTALL_TABLE_LOCK_ORDER.indexOf(table);
    if (at < last) {
      throw new Error(`install steps lock ${table} after ${INSTALL_TABLE_LOCK_ORDER[last]}: out of INSTALL_TABLE_LOCK_ORDER`);
    }
    last = at;
  }
};

/**
 * A hash of the installed definitions: every function's `pg_get_functiondef` and every trigger's
 * `pg_get_triggerdef` plus its enabled state. The install records it in the stamp, so a later
 * `create or replace` of a function body or a re-created trigger no longer matches.
 */
const fingerprintSql = (spec: VersionedInstallSpec): RawBuilder<string> => sql<string>`
  encode(sha256(convert_to(concat_ws(E'\n',
    (select string_agg(coalesce(pg_get_functiondef(to_regprocedure(f.sig)), 'missing ' || f.sig), E'\n' order by f.ord)
       from unnest(${spec.functions}::text[]) with ordinality as f(sig, ord)),
    (select string_agg(coalesce(
         (select pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text from pg_trigger t
           where t.tgrelid = to_regclass(x.rel) and t.tgname = x.name and not t.tgisinternal),
         'missing ' || x.name), E'\n' order by x.ord)
       from unnest(${spec.triggers.map((t) => t.table)}::text[], ${spec.triggers.map((t) => t.name)}::text[])
         with ordinality as x(rel, name, ord))
  ), 'UTF8')), 'hex')`;

/**
 * True when every stamped function carries `<version>:<fingerprint of what is installed now>`, every trigger is
 * enabled and calls its function, and `extraCurrent` holds.
 */
export const isVersionCurrent = async (db: Kysely<any>, spec: VersionedInstallSpec): Promise<boolean> => {
  const res = await sql<{ current: boolean }>`
    with fp as (select ${fingerprintSql(spec)} as v)
    select coalesce(
      -- A tables-only install (no functions) is current on extraCurrent alone; a missing listed function stays NULL.
      (cardinality(${spec.functions}::text[]) = 0
        or (select bool_and(obj_description(to_regprocedure(f.sig), 'pg_proc') = ${spec.version} || ':' || fp.v)
              from unnest(${spec.functions}::text[]) as f(sig), fp))
      and (
        select count(*) from unnest(
          ${spec.triggers.map((t) => t.table)}::text[], ${spec.triggers.map((t) => t.name)}::text[],
          ${spec.triggers.map((t) => t.fn)}::text[]) as x(rel, name, fn)
        join pg_trigger t on t.tgrelid = to_regclass(x.rel) and t.tgname = x.name
        where t.tgfoid = to_regprocedure(x.fn) and t.tgenabled = 'O'
      ) = ${spec.triggers.length}
      and ${spec.extraCurrent ?? sql<boolean>`true`},
      false) as current
  `.execute(db);
  return res.rows[0]?.current === true;
};

/**
 * Idempotent: false (and no DDL) when already current. Otherwise one transaction takes the advisory lock, re-checks
 * currentness (a replica that waited on the lock finds the first one's install and runs no DDL), waits at most
 * `INSTALL_LOCK_TIMEOUT` for each table lock, runs the steps, and stamps.
 */
export const installVersioned = async (db: Kysely<any>, spec: VersionedInstallSpec): Promise<boolean> => {
  assertLockOrder(spec.steps);
  if (await isVersionCurrent(db, spec)) return false;
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(${spec.lockKey})`.execute(trx);
    if (await isVersionCurrent(trx, spec)) return false;
    await sql.raw(`set local lock_timeout = '${INSTALL_LOCK_TIMEOUT}'`).execute(trx);
    await spec.preflight?.(trx);
    for (const step of spec.steps) await sql.raw(step.sql).execute(trx);
    for (const stamp of spec.extraStamps ?? []) await sql.raw(stamp).execute(trx);
    const fp = (await sql<{ v: string }>`select ${fingerprintSql(spec)} as v`.execute(trx)).rows[0]?.v ?? '';
    if (!/^[0-9a-f]{64}$/.test(fp)) throw new Error(`install fingerprint is not a sha256 hex digest: ${fp}`);
    for (const fn of spec.functions) {
      await sql.raw(`comment on function ${fn} is '${spec.version}:${fp}'`).execute(trx);
    }
    return true;
  });
};

export interface BootInstallOptions {
  /** Used in log lines, e.g. `page cycle guard`. */
  label: string;
  logger: Logger;
  maxAttempts: number;
  retryMs: number;
  install: () => Promise<boolean>;
  /** An error that no retry can fix: rethrown at once. */
  isTerminal?: (e: unknown) => boolean;
  /** Appended to the fail-closed error message. */
  failDetail?: string;
}

/**
 * Runs `install` until it succeeds, at most `maxAttempts` times `retryMs` apart (Docmost's migrations may not have
 * created the tables yet, or a table lock timed out). Fail-closed: the last failure throws, so a remote boot never
 * runs without what the installer provides.
 */
export const runBootInstaller = async (o: BootInstallOptions): Promise<void> => {
  for (let attempt = 1; attempt <= o.maxAttempts; attempt++) {
    try {
      const changed = await o.install();
      o.logger.log(`${o.label} ${changed ? 'installed' : 'already current'} on Docmost DB (remote mode)`);
      return;
    } catch (e) {
      if (o.isTerminal?.(e)) {
        o.logger.error(`${o.label} install refused: ${(e as Error).message}`);
        throw e;
      }
      const msg = (e as Error).message;
      if (attempt === o.maxAttempts) {
        o.logger.error(`${o.label} install FAILED after ${attempt} attempts — refusing to boot: ${msg}`);
        throw new Error(`${o.label} install failed in remote mode${o.failDetail ?? ''}: ${msg}`);
      }
      o.logger.warn(`${o.label} install attempt ${attempt} failed (tables not ready or busy?): ${msg}`);
      await new Promise((r) => {
        const t = setTimeout(r, o.retryMs);
        t.unref?.();
      });
    }
  }
};
