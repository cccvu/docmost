import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { NotFoundException } from '@nestjs/common';
import { ServiceWorkspaceService } from './service-workspace.service';
import {
  requirePg,
  uuid,
  fakeWorkspaceResolver,
  mkReadModelPg,
  bootstrapSchema,
  mkReadModelDb,
  createReadModelTables,
} from './read-model-pg.testkit';

/**
 * Real-Postgres proof of the workspace-settings JSONB shallow-merge (issue #174 remainder, item 4). The unit
 * spec (`service-workspace.service.spec.ts`) only string-matches `coalesce(settings, '{}') || jsonb_build_object(...)`
 * on the compiled SQL via the Kysely spy; it seeds a fixture with a sibling key but never round-trips the
 * merge through Postgres. This spec writes a real settings object and reads it back to prove sibling keys
 * SURVIVE the update (a plain `= jsonb_build_object(...)` assignment would drop them).
 *
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = requirePg('workspace-settings');

const SCHEMA = 'service_workspace_pg_spec';
const WS_ID = uuid(100);

d('ServiceWorkspaceService.updateSettings JSONB merge on real Postgres', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let svc: ServiceWorkspaceService;

  const readSettings = async (): Promise<Record<string, unknown>> => {
    const rows = await pg<{ settings: Record<string, unknown> }[]>`select settings from workspaces where id = ${WS_ID}`;
    return rows[0].settings;
  };

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 4);
    appPg = mkReadModelPg(SCHEMA, 2);
    db = mkReadModelDb(appPg);
    await createReadModelTables(pg);
    svc = new ServiceWorkspaceService(db as any, fakeWorkspaceResolver(WS_ID));
  });

  afterAll(async () => {
    await db?.destroy?.();
    await pg?.end?.({ timeout: 5 });
    await appPg?.end?.({ timeout: 5 });
  });

  beforeEach(async () => {
    // A real settings object with a sibling key AND a nested object that the merge must not disturb.
    await pg`truncate workspaces`;
    await pg`
      insert into workspaces (id, name, settings, created_at, deleted_at)
      values (${WS_ID}, 'Example Wiki', ${pg.json({ defaultPageEditMode: 'edit', other: 'keep-me', nested: { a: 1 } })}, now(), null)`;
  });

  it('changing defaultPageEditMode preserves sibling keys (the shallow-merge round-trip)', async () => {
    const view = await svc.updateSettings({ defaultPageEditMode: 'read' } as any);
    expect(view).toEqual({ name: 'Example Wiki', defaultPageEditMode: 'read' });

    const settings = await readSettings();
    expect(settings.defaultPageEditMode).toBe('read'); // the changed key
    expect(settings.other).toBe('keep-me'); // the sibling key SURVIVES the merge
    expect(settings.nested).toEqual({ a: 1 }); // and a nested sibling too
  });

  it('a name-only update leaves the entire settings object untouched', async () => {
    const view = await svc.updateSettings({ name: 'Renamed' } as any);
    expect(view).toEqual({ name: 'Renamed', defaultPageEditMode: 'edit' });

    const settings = await readSettings();
    expect(settings).toEqual({ defaultPageEditMode: 'edit', other: 'keep-me', nested: { a: 1 } });
  });

  it('a combined name + mode update commits both and still preserves siblings', async () => {
    const view = await svc.updateSettings({ name: 'Both', defaultPageEditMode: 'read' } as any);
    expect(view).toEqual({ name: 'Both', defaultPageEditMode: 'read' });

    const settings = await readSettings();
    expect(settings.other).toBe('keep-me');
    expect(settings.defaultPageEditMode).toBe('read');
  });

  it('404s when the workspace row is soft-deleted (the deleted_at guard on the write)', async () => {
    await pg`update workspaces set deleted_at = now() where id = ${WS_ID}`;
    await expect(svc.updateSettings({ defaultPageEditMode: 'read' } as any)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a no-op update (neither field set) returns the current view and issues no write', async () => {
    const before = await pg<{ settings: Record<string, unknown>; updated_at: Date }[]>`
      select settings, updated_at from workspaces where id = ${WS_ID}`;
    const view = await svc.updateSettings({} as any);
    expect(view).toEqual({ name: 'Example Wiki', defaultPageEditMode: 'edit' });
    const after = await pg<{ settings: Record<string, unknown>; updated_at: Date }[]>`
      select settings, updated_at from workspaces where id = ${WS_ID}`;
    expect(after[0].settings).toEqual(before[0].settings);
    // The short-circuit returns getSettings() with NO UPDATE, so updated_at is byte-identical. This is what
    // actually proves "no write": dropping the short-circuit runs the fragments UPDATE (which always sets
    // `updated_at = now()`), bumping updated_at even with no field change, which reddens this assertion.
    expect(after[0].updated_at.getTime()).toBe(before[0].updated_at.getTime());
  });

  it('an update touches only the resolved workspace row: a second workspace keeps its name, settings and updated_at', async () => {
    const OTHER_ID = uuid(200);
    await pg`
      insert into workspaces (id, name, settings, created_at, updated_at, deleted_at)
      values (${OTHER_ID}, 'Other Wiki', ${pg.json({ defaultPageEditMode: 'edit', other: 'theirs' })},
              now(), '2020-01-01T00:00:00Z', null)`;
    const before = await pg`select name, settings, updated_at from workspaces where id = ${OTHER_ID}`;

    await svc.updateSettings({ name: 'Renamed', defaultPageEditMode: 'read' } as any);

    const after = await pg`select name, settings, updated_at from workspaces where id = ${OTHER_ID}`;
    expect(after).toEqual(before);
    expect(after[0].name).toBe('Other Wiki');
    expect((await readSettings()).defaultPageEditMode).toBe('read'); // the resolved workspace did change
  });

  it('NULL settings go through coalesce: setting the mode on a NULL column writes an object with just that key', async () => {
    await pg`update workspaces set settings = null where id = ${WS_ID}`;

    const view = await svc.updateSettings({ defaultPageEditMode: 'read' } as any);

    expect(view).toEqual({ name: 'Example Wiki', defaultPageEditMode: 'read' });
    // Without the coalesce, `NULL || jsonb` is NULL and the mode would be silently lost.
    expect(await readSettings()).toEqual({ defaultPageEditMode: 'read' });
  });

  it('getSettings normalizes an unknown defaultPageEditMode to null in the view while preserving the stored value', async () => {
    await pg`update workspaces set settings = ${pg.json({ defaultPageEditMode: 'weird', other: 'keep-me' })} where id = ${WS_ID}`;
    const view = await svc.getSettings();
    expect(view.defaultPageEditMode).toBeNull(); // only 'read' | 'edit' pass the view guard
    expect((await readSettings()).defaultPageEditMode).toBe('weird'); // the raw jsonb is not rewritten
  });
});
