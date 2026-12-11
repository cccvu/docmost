import { assertLockOrder, InstallStep, installVersioned, VersionedInstallSpec } from './versioned-installer';
import { INSTALL_FP, spyKysely, SpyQuery, withInstallFingerprint } from './kysely-spy.testkit';

/**
 * The shared boot-installer protocol. The installers' own specs pin each one's DDL and boot loop; this one pins
 * the protocol itself: the re-check under the advisory lock, the table-lock order, and the fingerprint the stamp
 * records. `versioned-installer.pg.spec.ts` proves the same on a real Postgres.
 */
describe('versioned installer protocol', () => {
  const spec: VersionedInstallSpec = {
    lockKey: 42,
    version: 'ccc:test',
    steps: [
      { sql: 'create or replace function f() returns trigger language plpgsql as $$ begin return new; end $$' },
      { sql: 'create trigger t before update on pages for each row execute function f()', locks: ['pages'] },
    ],
    functions: ['f()'],
    triggers: [{ table: 'pages', name: 't', fn: 'f()' }],
  };
  const isCurrentQuery = (q: SpyQuery) => q.sql.includes('obj_description');
  const ddlRan = (calls: SpyQuery[]) => calls.some((c) => c.sql.includes('create trigger t') || c.sql.includes('lock_timeout'));

  it('runs no DDL when a replica that waited on the lock finds the install already current', async () => {
    let checks = 0;
    // Not current before the lock; current on the re-check under it (another replica installed meanwhile).
    const spy = spyKysely(withInstallFingerprint((q) => (isCurrentQuery(q) ? [{ current: ++checks > 1 }] : [])));
    await expect(installVersioned(spy.db, spec)).resolves.toBe(false);
    const sqls = spy.calls.map((c) => c.sql);
    const lock = sqls.indexOf('select pg_advisory_xact_lock($1)');
    expect(lock).toBeGreaterThan(-1);
    expect(sqls.findIndex((s, i) => i > lock && s.includes('obj_description'))).toBeGreaterThan(lock);
    expect(ddlRan(spy.calls)).toBe(false);
    expect(spy.tx).toEqual(['begin', 'commit']);
  });

  it('installs and stamps `<version>:<fingerprint>` when still not current under the lock', async () => {
    const spy = spyKysely(withInstallFingerprint((q) => (isCurrentQuery(q) ? [{ current: false }] : [])));
    await expect(installVersioned(spy.db, spec)).resolves.toBe(true);
    expect(ddlRan(spy.calls)).toBe(true);
    expect(spy.calls.map((c) => c.sql)).toContain(`comment on function f() is 'ccc:test:${INSTALL_FP}'`);
  });

  it('rolls back rather than stamp a fingerprint that is not a sha256 digest', async () => {
    const spy = spyKysely((q) =>
      q.sql.includes('pg_get_functiondef') && !isCurrentQuery(q) ? [{ v: "x' ; drop table pages; --" }] : [],
    );
    await expect(installVersioned(spy.db, spec)).rejects.toThrow(/not a sha256/);
    expect(spy.tx).toEqual(['begin', 'rollback']);
    expect(spy.calls.some((c) => c.sql.startsWith('comment on'))).toBe(false);
  });

  it.each<[string, InstallStep[]]>([
    ['pages before page_access', [{ sql: 'a', locks: ['pages'] }, { sql: 'b', locks: ['page_access'] }]],
    ['spaces before users within one step', [{ sql: 'a', locks: ['spaces', 'users'] }]],
  ])('refuses steps that lock %s (out of INSTALL_TABLE_LOCK_ORDER)', (_label, steps) => {
    expect(() => assertLockOrder(steps)).toThrow(/INSTALL_TABLE_LOCK_ORDER/);
  });

  it('accepts steps in INSTALL_TABLE_LOCK_ORDER, repeats and unlocked steps included', () => {
    expect(() =>
      assertLockOrder([
        { sql: 'fn' },
        { sql: 'a', locks: ['page_access'] },
        { sql: 'b', locks: ['page_access'] },
        { sql: 'c', locks: ['pages'] },
        { sql: 'd', locks: ['users', 'spaces'] },
      ]),
    ).not.toThrow();
  });

  it('checks the lock order before touching the database', async () => {
    const spy = spyKysely(() => []);
    await expect(
      installVersioned(spy.db, { ...spec, steps: [{ sql: 'a', locks: ['spaces'] }, { sql: 'b', locks: ['pages'] }] }),
    ).rejects.toThrow(/INSTALL_TABLE_LOCK_ORDER/);
    expect(spy.calls).toEqual([]);
  });
});
