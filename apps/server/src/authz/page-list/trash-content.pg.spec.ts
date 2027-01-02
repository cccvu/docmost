// PageService's module graph pulls the collab WebSocket stack (lib0 ESM) jest cannot parse; the trash list never touches it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { defaultEncodeCursor } from '@docmost/db/pagination/cursor-pagination';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import { requirePg, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';
import { TRASH_CONTENT_BUDGET_BYTES, applyTrashContent, readTrashContent, trashCursor } from './trash-content';
import { LABEL_SCAN } from '../pdp-label.repo';

/**
 * The trash list on real Postgres 18 through the production driver stack, called through the upstream seam
 * (`PageService.getDeletedSpacePages`). Rows the access gate denies are never paged, never reach a cursor and count
 * nothing toward the content budget. The repo lists no content; the service reads it in one statement in list order, cuts the page at the first row past the budget and points
 * `nextCursor` after the last row kept, so walking the cursor returns every trashed page once, in order, each response
 * within the budget (a lone oversized first row carries no content). Sizes are measured on the stored text, so
 * exponent-form numbers count as Postgres writes them. Self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('trash content budget');

const SCHEMA = 'trash_content_pg_spec';
const SPACE = uuid(53001);
const OTHER_SPACE = uuid(53002);
const WORKSPACE = uuid(53003);
const USER = { id: uuid(53004), name: 'Trasher' };
const KiB = 1024;

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

d('trash content budget on real Postgres', () => {
  let pg: postgres.Sql;
  let rawPg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let repo: PageRepo;
  let n = 0;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    rawPg = mkReadModelPg(SCHEMA, 1, { types: {} }); // postgres.js's own parsers: int8 reads as a string
    appPg = mkReadModelPg(SCHEMA, 2);
    db = mkReadModelDb(appPg);
    await pg`create table users (id uuid primary key, name varchar, avatar_url varchar)`;
    await pg`create table spaces (id uuid primary key, name varchar, slug varchar)`;
    await pg`
      create table pages (
        id uuid primary key, slug_id varchar not null, title varchar, icon varchar, cover_photo varchar, position varchar,
        content jsonb, parent_page_id uuid, creator_id uuid, last_updated_by_id uuid, deleted_by_id uuid,
        space_id uuid not null, workspace_id uuid not null, is_locked boolean not null default false,
        is_base boolean not null default false, contributor_ids uuid[], created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(), deleted_at timestamptz
      )`;
    await pg`insert into users (id, name) values (${USER.id}, ${USER.name})`;
    await pg`insert into spaces (id, name, slug) values (${SPACE}, 'S', 's'), (${OTHER_SPACE}, 'O', 'o')`;
    repo = new PageRepo(db as never, {} as never, {} as never);
  });
  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
    await rawPg?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await pg`delete from pages`;
    n = 0;
  });

  /** A trashed page in `SPACE` whose stored content is about `kib` KiB; each one trashed a second before the last. */
  const trashed = async (content: unknown, extra: Record<string, unknown> = {}) => {
    n += 1;
    const id = uuid(170000 + n);
    await pg`
      insert into pages ${pg({
        id,
        slug_id: `s${n}`,
        title: `T${n}`,
        content: content === null ? null : (pg.json(content as never) as never),
        space_id: SPACE,
        workspace_id: WORKSPACE,
        deleted_by_id: USER.id,
        deleted_at: new Date(Date.UTC(2026, 0, 1) - n * 1000),
        ...extra,
      })}`;
    return id;
  };
  const ofKiB = (kib: number) => doc('x'.repeat(kib * KiB));
  const deletedAtOf = async (id: string) => (await pg<{ d: Date }[]>`select deleted_at as d from pages where id = ${id}`)[0].d;
  const storedSize = async (ids: string[]) => {
    const rows = await pg<{ id: string; n: number }[]>`select id, octet_length(content::text) as n from pages where id = any(${ids}::uuid[])`;
    return new Map(rows.map((r) => [r.id, r.n]));
  };
  const service = (accessible?: (id: string) => boolean) => ({
    db,
    pageRepo: repo,
    pagePermissionRepo: {
      filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) => pageIds.filter((id) => !accessible || accessible(id)),
    },
  });
  const list = (s: ReturnType<typeof service>, pagination: Record<string, unknown>) =>
    PageService.prototype.getDeletedSpacePages.call(s as never, SPACE, USER.id, pagination as never) as Promise<{
      items: Array<{ id: string; content: unknown; contentOmitted: boolean }>;
      meta: { limit: number; hasNextPage: boolean; hasPrevPage: boolean; nextCursor: string | null; prevCursor: string | null };
    }>;
  /** A cursor's sort keys, decoded as the repo's paginator decodes them. */
  const decodeCursor = (c: string) => {
    const q = new URLSearchParams(Buffer.from(c, 'base64url').toString('utf8'));
    return { deletedAt: q.get('deletedAt'), id: q.get('id') };
  };
  /** No cursor in `cursors` carries a hidden row's id or deletedAt. */
  const expectNoHidden = (cursors: string[], hiddenIds: Set<string>, hiddenAt: Set<string>) => {
    const keys = cursors.map(decodeCursor);
    expect(keys.filter((k) => hiddenIds.has(k.id!))).toEqual([]);
    expect(keys.filter((k) => hiddenAt.has(k.deletedAt!))).toEqual([]);
  };
  /** `count` small trashed pages, newest first; the 1-based positions in `hidden` are denied by the gate. */
  const seed = async (count: number, hidden: number[]) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(await trashed(ofKiB(1)));
    const hiddenIds = new Set(hidden.map((p) => ids[p - 1]));
    const rows = await pg<{ id: string; deletedAt: Date }[]>`select id, deleted_at as "deletedAt" from pages where id = any(${[...hiddenIds]}::uuid[])`;
    return {
      ids,
      hiddenIds,
      hiddenAt: new Set(rows.map((r) => r.deletedAt.toISOString())),
      viewable: ids.filter((id) => !hiddenIds.has(id)),
    };
  };

  it('the repo lists trashed pages without content', async () => {
    await trashed(ofKiB(1));
    const { items } = await repo.getDeletedPagesInSpace(SPACE, { limit: 20 } as never);
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('content');
    expect(items[0]).toMatchObject({ title: 'T1', deletedBy: { id: USER.id }, space: { id: SPACE } });
  });

  it('walking nextCursor returns every trashed page once, in order, each response within the budget', async () => {
    const sizes = [100, 1500, 1500, 1500, 5000, 10, 10, 2000, 2000, 50, 3000, 20, 4096];
    const ids: string[] = [];
    for (const kib of sizes) ids.push(await trashed(ofKiB(kib)));
    const stored = await storedSize(ids);
    const s = service();
    const seen: string[] = [];
    const pages: string[][] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 30; guard++) {
      const res = await list(s, { limit: 5, ...(cursor ? { cursor } : {}) });
      expect(res.items.length).toBeGreaterThan(0);
      const bytes = res.items.reduce((sum, r) => sum + (r.content === null ? 0 : stored.get(r.id)!), 0);
      if (res.items.length === 1 && res.items[0].contentOmitted) {
        expect(res.items[0].content).toBeNull();
        expect(stored.get(res.items[0].id)!).toBeGreaterThan(TRASH_CONTENT_BUDGET_BYTES);
      } else {
        expect(bytes).toBeLessThanOrEqual(TRASH_CONTENT_BUDGET_BYTES);
        for (const r of res.items) expect(r.contentOmitted).toBe(false);
      }
      pages.push(res.items.map((r) => r.id));
      seen.push(...res.items.map((r) => r.id));
      if (!res.meta.hasNextPage) break;
      cursor = res.meta.nextCursor!;
    }
    expect(seen).toEqual(ids); // created newest-first by deleted_at, which is the list's order
    // The budget, not the page size, ended the early pages: 100+1500+1500 | 1500 | 5000 alone | 10+10+2000+2000 | ...
    expect(pages.slice(0, 3).map((p) => p.length)).toEqual([3, 1, 1]);
    const content = await list(s, { limit: 5 });
    expect(content.items[0].content).toEqual(ofKiB(100));
  });

  it('a page the access gate denies is absent and its content is never counted toward the budget', async () => {
    const a = await trashed(ofKiB(1));
    const b = await trashed(ofKiB(5000)); // alone past the budget
    const c = await trashed(ofKiB(1));
    const res = await list(service((id) => id !== b), { limit: 20 });
    expect(res.items.map((r) => r.id)).toEqual([a, c]);
    expect(res.items.every((r) => r.content !== null && !r.contentOmitted)).toBe(true);
    expect(res.meta).toMatchObject({ hasNextPage: false, nextCursor: null });
  });

  // Hidden: an edge of the repo's first page (2), its peek at limit 2 (3), a run (6-8), one between (11, 13), the tail (15).
  const HIDDEN = [2, 3, 6, 7, 8, 11, 13, 15];

  it('forward walk (limit 2): exactly the viewable rows, in order, once; no cursor names a hidden row', async () => {
    const { ids, hiddenIds, hiddenAt, viewable } = await seed(15, HIDDEN);
    const s = service((id) => !hiddenIds.has(id));
    const seen: string[] = [];
    const cursors: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const res = await list(s, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...res.items.map((r) => r.id));
      const emitted = [res.meta.nextCursor, res.meta.prevCursor].filter((c): c is string => !!c);
      expectNoHidden(emitted, hiddenIds, hiddenAt);
      cursors.push(...emitted);
      if (res.meta.hasNextPage) expect(res.meta.nextCursor).toBe(trashCursor({ id: res.items[res.items.length - 1].id, deletedAt: await deletedAtOf(res.items[res.items.length - 1].id) }));
      if (!res.meta.hasNextPage) break;
      cursor = res.meta.nextCursor!;
    }
    expect(seen).toEqual(viewable);
    expect(new Set(seen).size).toBe(seen.length);
    expect(viewable).toEqual([1, 4, 5, 9, 10, 12, 14].map((p) => ids[p - 1]));
    expect(cursors.length).toBeGreaterThan(0);
  });

  it('backward walk (beforeCursor only, limit 2): exactly the viewable rows, once; no cursor names a hidden row', async () => {
    const { hiddenIds, hiddenAt, viewable } = await seed(15, HIDDEN);
    const s = service((id) => !hiddenIds.has(id));
    // Older than every row: the first backward page is the two oldest viewable rows.
    let beforeCursor = defaultEncodeCursor([['deletedAt', new Date(Date.UTC(2025, 0, 1))], ['id', uuid(1)]] as never);
    const pages: string[][] = [];
    const cursors: string[] = [];
    for (let guard = 0; guard < 20; guard++) {
      const res = await list(s, { limit: 2, beforeCursor });
      pages.push(res.items.map((r) => r.id));
      const emitted = [res.meta.nextCursor, res.meta.prevCursor].filter((c): c is string => !!c);
      expectNoHidden(emitted, hiddenIds, hiddenAt);
      cursors.push(...emitted);
      expect(res.meta.hasPrevPage).toBe(false);
      if (!res.meta.hasNextPage) break;
      expect(res.meta.nextCursor).not.toBeNull();
      // Continue from the newest row returned (the repo's own cursor for it).
      beforeCursor = trashCursor({ id: res.items[0].id, deletedAt: await deletedAtOf(res.items[0].id) });
    }
    const seen = pages.reverse().flat();
    expect(seen).toEqual(viewable);
    expect(new Set(seen).size).toBe(seen.length);
    expect(cursors.length).toBeGreaterThan(0);
  });

  it('a hidden run across the repo window edge (rows 2-130 of 140): both walks reach every viewable row through later windows', async () => {
    const hidden = Array.from({ length: 129 }, (_, i) => i + 2);
    const { ids, hiddenIds, hiddenAt, viewable } = await seed(140, hidden);
    expect(hidden.length).toBeGreaterThan(LABEL_SCAN.PAGE_WINDOW);
    const s = service((id) => !hiddenIds.has(id));
    // Forward, limit 1: row 1's peek (row 131) and the page after it both sit past the first window.
    const first = await list(s, { limit: 1 });
    expect(first.items.map((r) => r.id)).toEqual([ids[0]]);
    expect(first.meta.hasNextPage).toBe(true);
    const forward: string[] = [ids[0]];
    let cursor = first.meta.nextCursor!;
    for (let guard = 0; guard < 20; guard++) {
      const res = await list(s, { limit: 1, cursor });
      forward.push(...res.items.map((r) => r.id));
      expectNoHidden([res.meta.nextCursor, res.meta.prevCursor].filter((c): c is string => !!c), hiddenIds, hiddenAt);
      if (!res.meta.hasNextPage) break;
      cursor = res.meta.nextCursor!;
    }
    expect(forward).toEqual(viewable);
    // Backward, limit 1, from older than every row: row 131's page must still find row 1 beyond the hidden run.
    let beforeCursor = defaultEncodeCursor([['deletedAt', new Date(Date.UTC(2025, 0, 1))], ['id', uuid(1)]] as never);
    const backward: string[] = [];
    for (let guard = 0; guard < 20; guard++) {
      const res = await list(s, { limit: 1, beforeCursor });
      backward.unshift(...res.items.map((r) => r.id));
      expectNoHidden([res.meta.nextCursor, res.meta.prevCursor].filter((c): c is string => !!c), hiddenIds, hiddenAt);
      if (!res.meta.hasNextPage) break;
      beforeCursor = trashCursor({ id: res.items[0].id, deletedAt: await deletedAtOf(res.items[0].id) });
    }
    expect(backward).toEqual(viewable);
  });

  it("a fork-built cursor is byte-equal to the repo's cursor for the same row (millisecond deletedAt)", async () => {
    const a = await trashed(ofKiB(1), { deleted_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, 123)) });
    await trashed(ofKiB(1));
    const repoPage = await repo.getDeletedPagesInSpace(SPACE, { limit: 1 } as never);
    expect(repoPage.items.map((r) => r.id)).toEqual([a]);
    expect(trashCursor(repoPage.items[0] as never)).toBe(repoPage.meta.nextCursor);
    const res = await list(service(), { limit: 1 });
    expect(res.meta.nextCursor).toBe(repoPage.meta.nextCursor);
  });

  it('an empty page after a cursor keeps hasPrevPage true, as the repo answers it', async () => {
    const a = await trashed(ofKiB(1));
    const b = await trashed(ofKiB(1));
    const cursor = trashCursor({ id: a, deletedAt: await deletedAtOf(a) });
    const res = await list(service((id) => id !== b), { limit: 1, cursor });
    const upstream = await repo.getDeletedPagesInSpace(SPACE, { limit: 1, cursor: trashCursor({ id: b, deletedAt: await deletedAtOf(b) }) } as never);
    expect(upstream.items).toEqual([]);
    expect(res).toEqual({ items: [], meta: upstream.meta });
    expect(res.meta).toEqual({ limit: 1, hasNextPage: false, hasPrevPage: true, nextCursor: null, prevCursor: null });
  });

  it('a backward page (beforeCursor only) is not cut: rows past the budget are flagged', async () => {
    const ids = [await trashed(ofKiB(10)), await trashed(ofKiB(3000)), await trashed(ofKiB(3000)), await trashed(ofKiB(10))];
    const beforeCursor = defaultEncodeCursor([
      ['deletedAt', new Date(Date.UTC(2026, 0, 1) - 4 * 1000)],
      ['id', ids[3]],
    ] as never);
    const res = await list(service(), { limit: 20, beforeCursor });
    expect(res.items.map((r) => [r.id, r.contentOmitted, r.content === null])).toEqual([
      [ids[0], false, false],
      [ids[1], false, false],
      [ids[2], true, true],
    ]);
  });

  it('readTrashContent: content only within the budget, exponent numbers measured expanded, string totals', async () => {
    const nums = { type: 'doc', attrs: { n: new Array(10).fill(1e308) } }; // 60 characters compact per ten numbers ...
    const a = await trashed(doc('a'));
    const b = await trashed(nums);
    const stored = await storedSize([a, b]);
    expect(stored.get(b)!).toBeGreaterThan(3000); // ... 309 each as Postgres writes them
    expect(Buffer.byteLength(JSON.stringify(nums))).toBeLessThan(200);
    const budget = stored.get(a)! + 1000;
    const rows = await readTrashContent(db as never, SPACE, [a, b], budget);
    expect(rows.map((r) => [r.id, r.found, Number(r.total), r.content === null])).toEqual([
      [a, true, stored.get(a)!, false],
      [b, true, stored.get(a)! + stored.get(b)!, true],
    ]);
    const exact = await readTrashContent(db as never, SPACE, [a, b], stored.get(a)! + stored.get(b)!);
    expect(exact.every((r) => r.content !== null)).toBe(true);
    // Without the driver's int8 parser the totals are strings; the cut still compares numbers.
    const raw = await readTrashContent(mkReadModelDb(rawPg) as never, SPACE, [a, b], budget);
    expect(typeof raw[0].total).toBe('string');
    const listed = { items: [a, b].map((id, i) => ({ id, deletedAt: new Date(Date.UTC(2026, 0, 1) - (i + 1) * 1000) })), meta: { limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null } };
    const out = applyTrashContent(listed, raw, { budget, backward: false });
    expect(out.items.map((r) => r.id)).toEqual([a]);
    expect(out.meta.hasNextPage).toBe(true);
  });

  it('a page purged, restored or moved out of the space before the read is not returned', async () => {
    const kept = await trashed(doc('kept'));
    const restored = await trashed(doc('restored'));
    const moved = await trashed(doc('moved'));
    const listed = await repo.getDeletedPagesInSpace(SPACE, { limit: 20 } as never);
    const purged = await trashed(doc('purged'));
    listed.items.push({ ...listed.items[0], id: purged }); // listed, then purged below
    await pg`delete from pages where id = ${purged}`;
    await pg`update pages set deleted_at = null where id = ${restored}`;
    await pg`update pages set space_id = ${OTHER_SPACE} where id = ${moved}`;
    const rows = await readTrashContent(db as never, SPACE, listed.items.map((r) => r.id));
    expect(rows.map((r) => [r.id, r.found, r.content === null])).toEqual([
      [kept, true, false],
      [restored, false, true],
      [moved, false, true],
      [purged, false, true],
    ]);
    const out = applyTrashContent(listed as never, rows, { backward: false });
    expect(out.items.map((r) => r.id)).toEqual([kept]);
  });

  it('a page with no content is listed with null content, not flagged', async () => {
    const id = await trashed(null);
    const res = await list(service(), { limit: 20 });
    expect(res.items).toEqual([expect.objectContaining({ id, content: null, contentOmitted: false })]);
  });
});
