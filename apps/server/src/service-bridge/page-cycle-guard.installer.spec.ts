import {
  CYCLE_GUARD_INSTALL_LOCK_KEY,
  PAGE_CYCLE_GUARD_VERSION,
  PageCycleGuardInstaller,
} from './page-cycle-guard.installer';
import { INSTALL_FP, spyKysely, SpyQuery, withInstallFingerprint } from './kysely-spy.testkit';

/**
 * The page cycle-guard installer's BOOT contract (#485): mode-gated, no DDL when already current, advisory-locked,
 * bounded by `lock_timeout` on the live `pages` table, retried, and FAIL-CLOSED in remote — a remote boot that
 * cannot install the trigger must refuse to start, or the concurrent-move race the trigger closes silently reopens.
 * The trigger's SQL behaviour itself is proven against a real Postgres in `service-page-lifecycle.pg.spec.ts`.
 */
describe('PageCycleGuardInstaller', () => {
  const ENV = [
    'PAGE_CYCLE_GUARD_INSTALL_MAX_ATTEMPTS',
    'PAGE_CYCLE_GUARD_INSTALL_RETRY_MS',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    ENV.forEach((k) => (saved[k] = process.env[k]));
    process.env.PAGE_CYCLE_GUARD_INSTALL_RETRY_MS = '0';
  });
  afterEach(() =>
    ENV.forEach((k) =>
      saved[k] === undefined
        ? delete process.env[k]
        : (process.env[k] = saved[k]),
    ),
  );

  const isCurrentQuery = (q: SpyQuery) => q.sql.includes('obj_description');
  const boot = (spy: ReturnType<typeof spyKysely>, mode = 'remote') =>
    new PageCycleGuardInstaller(spy.db, mode as any).onApplicationBootstrap();

  it('installs NOTHING in native mode', async () => {
    const spy = spyKysely(() => []);
    await boot(spy, 'native');
    expect(spy.calls).toHaveLength(0);
    expect(spy.tx).toEqual([]);
  });

  it('runs NO DDL when the installed guard is current (version stamp + enabled trigger)', async () => {
    const spy = spyKysely((q) => (isCurrentQuery(q) ? [{ current: true }] : []));
    await boot(spy);
    expect(spy.tx).toEqual([]);
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0].parameters).toContain(PAGE_CYCLE_GUARD_VERSION);
  });

  it('installs the guard in ONE transaction under its OWN install lock, bounded by lock_timeout before any DDL', async () => {
    const spy = spyKysely(withInstallFingerprint(() => []));
    await boot(spy);

    expect(spy.tx).toEqual(['begin', 'commit']);
    const sqls = spy.calls.map((c) => c.sql);
    const at = (needle: string) => sqls.findIndex((s) => s.includes(needle));
    // The install lock is its own statement with its own key. The trigger body's per-workspace lock is text inside
    // the function DDL, so it cannot stand in for a removed install lock.
    const installLock = sqls.indexOf('select pg_advisory_xact_lock($1)');
    expect(installLock).toBeGreaterThan(-1);
    expect(spy.calls[installLock].parameters).toEqual([CYCLE_GUARD_INSTALL_LOCK_KEY]);
    expect(CYCLE_GUARD_INSTALL_LOCK_KEY).toBe(485485001);
    const lockTimeout = at("set local lock_timeout = '3s'");
    expect(lockTimeout).toBeGreaterThan(installLock);
    expect(lockTimeout).toBeLessThan(at('create or replace function ccc_page_cycle_guard()'));
    expect(lockTimeout).toBeLessThan(at('drop trigger if exists ccc_page_cycle_guard on pages'));
    const all = sqls.join('\n');
    // The per-workspace lock the trigger itself takes BEFORE walking (the race-safety of the guard).
    expect(all).toMatch(/pg_advisory_xact_lock\(485485, hashtext\(new\.workspace_id::text\)\)/);
    expect(all).toContain('before update of parent_page_id on pages\nfor each row execute function ccc_page_cycle_guard()');
    // Stamped, so the next boot's isCurrent() skips the DDL.
    expect(all).toContain(`comment on function ccc_page_cycle_guard() is '${PAGE_CYCLE_GUARD_VERSION}:${INSTALL_FP}'`);
  });

  it('RETRIES after a lock_timeout on the live table, then succeeds', async () => {
    process.env.PAGE_CYCLE_GUARD_INSTALL_MAX_ATTEMPTS = '5';
    let failedOnce = false;
    const spy = spyKysely(withInstallFingerprint((q) => {
      if (!failedOnce && q.sql.includes('create trigger ccc_page_cycle_guard')) {
        failedOnce = true;
        throw new Error('canceling statement due to lock timeout');
      }
      return [];
    }));
    await expect(boot(spy)).resolves.toBeUndefined();
    expect(spy.tx).toEqual(['begin', 'rollback', 'begin', 'commit']);
  });

  it('REFUSES TO BOOT (fail-closed) in remote when the install never succeeds', async () => {
    process.env.PAGE_CYCLE_GUARD_INSTALL_MAX_ATTEMPTS = '2';
    const spy = spyKysely((q) => {
      if (isCurrentQuery(q)) return [];
      throw new Error('permission denied for table pages');
    });
    await expect(boot(spy)).rejects.toThrow(/page cycle guard install failed in remote mode/);
    expect(spy.tx).toEqual(['begin', 'rollback', 'begin', 'rollback']); // both attempts, both rolled back
  });
});
