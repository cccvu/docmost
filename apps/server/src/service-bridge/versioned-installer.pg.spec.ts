import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { Logger } from '@nestjs/common';
import { AuthzOutboxInstaller } from './authz-outbox.installer';
import { CYCLE_GUARD_INSTALL_LOCK_KEY, PageCycleGuardInstaller } from './page-cycle-guard.installer';
import { PageRestrictionGuardInstaller } from './page-restriction-guard.installer';
import { PG_URL, mkReadModelPg, bootstrapSchema, mkReadModelDb } from './read-model-pg.testkit';

/**
 * Real-Postgres proof of the shared installer protocol (`versioned-installer.ts`) through all three installers:
 * a stamp never vouches for a definition it did not install. A function redefined by `create or replace` keeps
 * its comment, and a trigger re-created under its own name keeps the function stamp, so currentness also compares
 * the installed definitions; the next boot restores them. And a replica that waited on the install lock re-checks
 * under it and runs no DDL. Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = PG_URL ? describe : describe.skip;

describe('real-PG versioned installer gate', () => {
  it('is not vacuous: runs against a real Postgres when the CI lane requires it', () => {
    if (process.env.AUTHZ_REQUIRE_PG === '1') expect(PG_URL).toBeTruthy();
  });
});

const SCHEMA = 'versioned_installer_pg_spec';

type Installer = { install(): Promise<boolean>; isCurrent(): Promise<boolean>; onApplicationBootstrap(): Promise<void> };

d('versioned installers on real Postgres', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let logSpy: jest.SpyInstance;
  const ENV = [
    'AUTHZ_OUTBOX_INSTALL_MAX_ATTEMPTS',
    'PAGE_CYCLE_GUARD_INSTALL_MAX_ATTEMPTS',
    'PAGE_RESTRICTION_GUARD_INSTALL_MAX_ATTEMPTS',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  const installers: Record<string, () => Installer> = {
    outbox: () => new AuthzOutboxInstaller(db as never, 'remote'),
    cycle: () => new PageCycleGuardInstaller(db as never, 'remote'),
    restriction: () => new PageRestrictionGuardInstaller(db as never, 'remote'),
  };

  /** Every installer-owned function and trigger definition in the schema. */
  const definitions = async () => {
    const fns = await pg<{ name: string; def: string }[]>`
      select p.proname as name, pg_get_functiondef(p.oid) as def
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = current_schema() order by p.proname`;
    const triggers = await pg<{ name: string; def: string; enabled: string }[]>`
      select t.tgname as name, pg_get_triggerdef(t.oid) as def, t.tgenabled::text as enabled
      from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = current_schema() and not t.tgisinternal order by t.tgname`;
    return { fns: fns.map((f) => ({ ...f })), triggers: triggers.map((t) => ({ ...t })) };
  };

  beforeAll(async () => {
    ENV.forEach((k) => (savedEnv[k] = process.env[k]));
    ENV.forEach((k) => (process.env[k] = '1'));
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 2);
    appPg = mkReadModelPg(SCHEMA, 4);
    db = mkReadModelDb(appPg);
    await pg`create table users (id uuid primary key, email varchar)`;
    await pg`create table spaces (id uuid primary key, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`
      create table space_members (
        id uuid primary key default gen_random_uuid(), user_id uuid, group_id uuid, space_id uuid not null,
        role varchar not null, deleted_at timestamptz
      )`;
    await pg`create table group_users (id uuid primary key default gen_random_uuid(), user_id uuid, group_id uuid)`;
    await pg`
      create table pages (
        id uuid primary key, title varchar, parent_page_id uuid references pages (id) on delete cascade,
        space_id uuid not null references spaces (id) on delete cascade, workspace_id uuid not null,
        deleted_at timestamptz
      )`;
    await pg`
      create table page_access (
        id uuid primary key default gen_random_uuid(), page_id uuid not null unique references pages (id),
        workspace_id uuid not null, space_id uuid not null, access_level varchar not null
      )`;
    await pg`
      create table page_permissions (
        id uuid primary key default gen_random_uuid(), page_access_id uuid not null references page_access (id),
        user_id uuid, group_id uuid, role varchar not null
      )`;
  });

  afterAll(async () => {
    ENV.forEach((k) => (savedEnv[k] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[k])));
    const closed = await Promise.allSettled([appPg?.end?.({ timeout: 5 }), pg?.end?.({ timeout: 5 })]);
    const failed = closed.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
  });

  beforeEach(async () => {
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    // Each case starts from a fresh install: dropping the functions drops their triggers too.
    await pg`
      drop function if exists authz_outbox_capture(), ccc_page_cycle_guard(), ccc_page_restriction_guard(),
        ccc_page_access_guard(), ccc_page_lineage_facts(uuid, uuid) cascade`;
    for (const make of Object.values(installers)) await make().install();
  });

  afterEach(() => logSpy.mockRestore());

  // A foreign `create or replace` (same name and signature, so the comment survives) or a trigger re-created
  // under its own name, each a definition the installer did not write.
  it.each<[string, string, string]>([
    [
      'outbox',
      'a no-op capture function body',
      'create or replace function authz_outbox_capture() returns trigger as $$ begin return null; end; $$ language plpgsql',
    ],
    [
      'outbox',
      'a pages capture trigger with a narrower event set',
      `drop trigger authz_outbox_pages on pages;
       create trigger authz_outbox_pages after insert on pages for each row execute function authz_outbox_capture()`,
    ],
    [
      'cycle',
      'a no-op cycle guard body',
      'create or replace function ccc_page_cycle_guard() returns trigger language plpgsql as $$ begin return new; end $$',
    ],
    [
      'cycle',
      'a cycle guard trigger on another column',
      `drop trigger ccc_page_cycle_guard on pages;
       create trigger ccc_page_cycle_guard before update of title on pages
       for each row execute function ccc_page_cycle_guard()`,
    ],
    [
      'restriction',
      'a lineage function that never finds a restriction',
      `create or replace function ccc_page_lineage_facts(start_id uuid, ws uuid, out found_restricted boolean,
         out complete boolean) language sql volatile as $$ select false, true $$`,
    ],
    [
      'restriction',
      'a no-op access guard body',
      'create or replace function ccc_page_access_guard() returns trigger language plpgsql as $$ begin return new; end $$',
    ],
    [
      'restriction',
      'a space guard trigger on another column',
      `drop trigger ccc_page_space_guard on pages;
       create trigger ccc_page_space_guard before update of title on pages
       for each row execute function ccc_page_restriction_guard('space')`,
    ],
    [
      'restriction',
      'an access guard trigger without its update event',
      `drop trigger ccc_page_access_guard on page_access;
       create trigger ccc_page_access_guard before insert on page_access
       for each row execute function ccc_page_access_guard()`,
    ],
  ])('%s: %s is NOT current, and the next boot restores the installed definitions', async (which, _label, change) => {
    const installer = installers[which]();
    const good = await definitions();
    expect(await installer.isCurrent()).toBe(true);
    await pg.unsafe(change);
    expect(await definitions()).not.toEqual(good);
    expect(await installer.isCurrent()).toBe(false);
    await installer.onApplicationBootstrap();
    expect(await definitions()).toEqual(good);
    expect(await installer.isCurrent()).toBe(true);
    expect(await installer.install()).toBe(false);
  });

  it('a replica that waited on the install lock re-checks under it and runs no DDL', async () => {
    await pg`drop function ccc_page_cycle_guard() cascade`;
    const a = installers.cycle();
    const b = installers.cycle();
    expect(await a.isCurrent()).toBe(false);
    const holder = await pg.reserve();
    try {
      await holder`begin`;
      await holder`select pg_advisory_xact_lock(${CYCLE_GUARD_INSTALL_LOCK_KEY})`;
      const runs = [a.install(), b.install()];
      // Both passed the unlocked pre-check and now wait on the install lock.
      let waiting = 0;
      for (let i = 0; i < 200 && waiting < 2; i++) {
        await new Promise((r) => setTimeout(r, 25));
        const [w] = await pg<{ n: number }[]>`
          select count(*)::int as n from pg_locks
          where locktype = 'advisory' and not granted and objid = ${CYCLE_GUARD_INSTALL_LOCK_KEY}`;
        waiting = w.n;
      }
      expect(waiting).toBe(2);
      await holder`commit`;
      expect((await Promise.all(runs)).sort()).toEqual([false, true]);
    } finally {
      holder.release();
    }
    expect(await a.isCurrent()).toBe(true);
  });
});
