import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isExpectedSkip, mapOutboxRow, OutboxRow } from './authz-change-event';
import { CAPTURED_TABLES } from './authz-outbox.installer';

/**
 * The raw-outbox-row -> typed-event mapping owns ALL of Docmost's schema knowledge (Group D, #171). These
 * pin the wrinkles the platform must never know about: the soft-vs-hard-delete divergence, the page_access
 * restriction idiom, and the page_permissions cascade-delete skip covered by PageRestrictionChanged.
 *
 * NB: `payload` keys are SNAKE_CASE here because that is the shape mapOutboxRow receives. The feed reads the
 * column as TEXT (`payload::text`) and JSON.parses it back to the ORIGINAL stored snake_case object before
 * mapping (see AuthzChangeFeedService.parsePayload); CamelCasePlugin never touches a string, so no camel-casing
 * occurs (#181). The real-PG spec proves this end-to-end.
 */
const row = (over: Partial<OutboxRow> & Pick<OutboxRow, 'op' | 'tableName' | 'payload'>): OutboxRow => ({
  id: 42,
  ...over,
});

describe('mapOutboxRow', () => {
  it('spaces INSERT -> SpaceChanged (not deleted)', () => {
    expect(
      mapOutboxRow(row({ op: 'INSERT', tableName: 'spaces', payload: { id: 's1', workspace_id: 'w1' } })),
    ).toEqual({ seq: 42, type: 'SpaceChanged', spaceId: 's1', workspaceId: 'w1', deleted: false });
  });

  it('spaces UPDATE with deleted_at -> SpaceChanged deleted (soft-delete)', () => {
    expect(
      mapOutboxRow(row({ op: 'UPDATE', tableName: 'spaces', payload: { id: 's1', workspace_id: 'w1', deleted_at: '2026-01-01T00:00:00Z' } })),
    ).toMatchObject({ type: 'SpaceChanged', deleted: true });
  });

  it('spaces hard DELETE -> SpaceChanged deleted', () => {
    expect(
      mapOutboxRow(row({ op: 'DELETE', tableName: 'spaces', payload: { id: 's1', workspace_id: 'w1' } })),
    ).toMatchObject({ type: 'SpaceChanged', deleted: true });
  });

  it('space_members INSERT (user) -> SpaceMemberChanged', () => {
    expect(
      mapOutboxRow(row({ op: 'INSERT', tableName: 'space_members', payload: { space_id: 's1', user_id: 'u1', group_id: null, role: 'writer' } })),
    ).toEqual({ seq: 42, type: 'SpaceMemberChanged', spaceId: 's1', userId: 'u1', groupId: null, role: 'writer', removed: false });
  });

  it('space_members UPDATE-to-deleted_at -> removed (soft-delete divergence)', () => {
    expect(
      mapOutboxRow(row({ op: 'UPDATE', tableName: 'space_members', payload: { space_id: 's1', group_id: 'g1', user_id: null, role: 'reader', deleted_at: 'x' } })),
    ).toMatchObject({ type: 'SpaceMemberChanged', groupId: 'g1', removed: true });
  });

  it('group_users hard DELETE -> GroupMemberChanged removed', () => {
    expect(
      mapOutboxRow(row({ op: 'DELETE', tableName: 'group_users', payload: { group_id: 'g1', user_id: 'u1' } })),
    ).toEqual({ seq: 42, type: 'GroupMemberChanged', groupId: 'g1', userId: 'u1', removed: true });
  });

  it('pages structural change -> PageStructureChanged', () => {
    expect(
      mapOutboxRow(row({ op: 'UPDATE', tableName: 'pages', payload: { id: 'p1', space_id: 's1', parent_page_id: 'p0' } })),
    ).toEqual({ seq: 42, type: 'PageStructureChanged', pageId: 'p1', spaceId: 's1', parentPageId: 'p0', deleted: false });
  });

  it('page_access INSERT -> PageRestrictionChanged restricted=true', () => {
    expect(
      mapOutboxRow(row({ op: 'INSERT', tableName: 'page_access', payload: { id: 'pa1', page_id: 'p1' } })),
    ).toEqual({ seq: 42, type: 'PageRestrictionChanged', pageId: 'p1', restricted: true });
  });

  it('page_access DELETE -> PageRestrictionChanged restricted=false', () => {
    expect(
      mapOutboxRow(row({ op: 'DELETE', tableName: 'page_access', payload: { id: 'pa1', page_id: 'p1' } })),
    ).toMatchObject({ type: 'PageRestrictionChanged', restricted: false });
  });

  it('page_permissions with trigger-enriched page_id -> PagePermissionChanged', () => {
    expect(
      mapOutboxRow(row({ op: 'INSERT', tableName: 'page_permissions', payload: { page_access_id: 'pa1', page_id: 'p1', user_id: 'u1', group_id: null, role: 'reader' } })),
    ).toEqual({ seq: 42, type: 'PagePermissionChanged', pageId: 'p1', userId: 'u1', groupId: null, role: 'reader', removed: false });
  });

  it('page_permissions normal DELETE with a resolved page_id -> PagePermissionChanged removed=true', () => {
    // The common single-permission revoke: page_access still exists so page_id resolves; the grant must be
    // reported REMOVED (not skipped, and removed must track the op — guards the removed:isDelete branch).
    expect(
      mapOutboxRow(row({ op: 'DELETE', tableName: 'page_permissions', payload: { page_access_id: 'pa1', page_id: 'p1', user_id: 'u1', group_id: null, role: 'reader' } })),
    ).toEqual({ seq: 42, type: 'PagePermissionChanged', pageId: 'p1', userId: 'u1', groupId: null, role: 'reader', removed: true });
  });

  it('page_permissions cascade-delete with UNRESOLVED page_id -> skip (null; covered by PageRestrictionChanged)', () => {
    expect(
      mapOutboxRow(row({ op: 'DELETE', tableName: 'page_permissions', payload: { page_access_id: 'pa1', page_id: null, user_id: 'u1' } })),
    ).toBeNull();
  });

  it('unknown table -> null', () => {
    expect(mapOutboxRow(row({ op: 'INSERT', tableName: 'users', payload: { id: 'u1' } }))).toBeNull();
  });

  it('missing required id -> null (defensive)', () => {
    expect(mapOutboxRow(row({ op: 'INSERT', tableName: 'space_members', payload: { user_id: 'u1', role: 'reader' } }))).toBeNull();
  });

  // Every id an event cannot exist without, per table: the full payload maps, and nulling any one of them skips it.
  const complete: Record<string, Record<string, unknown>> = {
    spaces: { id: 's1', workspace_id: 'w1' },
    space_members: { space_id: 's1', user_id: 'u1', group_id: null, role: 'reader' },
    group_users: { group_id: 'g1', user_id: 'u1' },
    pages: { id: 'p1', space_id: 's1', parent_page_id: null },
    page_access: { id: 'pa1', page_id: 'p1' },
    page_permissions: { page_access_id: 'pa1', page_id: 'p1', user_id: 'u1', group_id: null, role: 'reader' },
  };
  const required: [string, string][] = [
    ['spaces', 'id'],
    ['space_members', 'space_id'],
    ['group_users', 'group_id'],
    ['group_users', 'user_id'],
    ['pages', 'id'],
    ['pages', 'space_id'],
    ['page_access', 'page_id'],
    ['page_permissions', 'page_id'],
  ];

  it('covers every captured outbox table, and each complete payload maps to an event', () => {
    expect(new Set(Object.keys(complete))).toEqual(new Set(CAPTURED_TABLES));
    expect(new Set(required.map(([t]) => t))).toEqual(new Set(Object.keys(complete)));
    for (const [tableName, payload] of Object.entries(complete)) {
      for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        expect(mapOutboxRow(row({ op, tableName, payload }))).not.toBeNull();
      }
    }
  });

  it.each(required)('%s with %s null -> null', (tableName, key) => {
    for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
      expect(mapOutboxRow(row({ op, tableName, payload: { ...complete[tableName], [key]: null } }))).toBeNull();
    }
  });
});

// The captured-table list is hand-maintained in four places; CAPTURED_TABLES (the triggers) is the reference. The
// other three are not exported, so they are read from source.
describe('the captured-table lists agree', () => {
  const quoted = (file: string, block: RegExp, item: RegExp): string[] => {
    const src = readFileSync(join(__dirname, file), 'utf8');
    const body = block.exec(src)?.[0] ?? '';
    return [...body.matchAll(item)].map((m) => m[1]).sort();
  };
  const captured = [...CAPTURED_TABLES].sort();

  it.each([
    ['the AUTHZ_TABLES set', 'authz-change-event.ts', /const AUTHZ_TABLES = new Set\(\[[^\]]*\]\)/, /'(\w+)'/g],
    ['the mapOutboxRow switch', 'authz-change-event.ts', /switch \(row\.tableName\) \{[\s\S]*?default:/, /case '(\w+)':/g],
    ['the capture function branches', 'authz-outbox.installer.ts', /const CAPTURE_FN = `[\s\S]*?`;/, /tg_table_name = '(\w+)'/g],
  ])('%s names exactly the captured tables', (_name, file, block, item) => {
    expect(quoted(file, block, item)).toEqual(captured);
  });

  it('only a page_permissions DELETE is an expected skip among captured tables', () => {
    const skipped = captured.flatMap((tableName) =>
      (['INSERT', 'UPDATE', 'DELETE'] as const)
        .filter((op) => isExpectedSkip(row({ op, tableName, payload: {} })))
        .map((op) => `${tableName} ${op}`),
    );
    expect(skipped).toEqual(['page_permissions DELETE']);
    expect(isExpectedSkip(row({ op: 'INSERT', tableName: 'users', payload: {} }))).toBe(true);
  });
});
