// PageService's module graph pulls the collab WebSocket stack (lib0 ESM) jest cannot parse; the trash list never touches it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

import { CamelCasePlugin, DatabaseConnection, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { HttpException, Logger } from '@nestjs/common';
import { PageService } from '../../core/page/services/page.service';
import { CursorPaginationResult, defaultDecodeCursor } from '@docmost/db/pagination/cursor-pagination';
import { authzUnavailable } from '../authz-unavailable';
import { LABEL_SCAN, scanBudget } from '../pdp-label.repo';
import { TRASH_CONTENT_BUDGET_BYTES, TrashContentRow, applyTrashContent, trashCursor } from './trash-content';

type Row = { id: string; deletedAt: Date; title: string };

const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, 0) - i * 1000);
const rowsOf = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, deletedAt: at(i), title: `T${i}` }));
const page = (items: Row[], meta: Partial<CursorPaginationResult<Row>['meta']> = {}): CursorPaginationResult<Row> => ({
  items,
  meta: { limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null, ...meta },
});

/** What the content read returns for `items` with per-row sizes `sizes`, under `budget` (the SQL's rule). */
function read(items: Row[], sizes: number[], budget: number, opts: { asString?: boolean; missing?: string[] } = {}): TrashContentRow[] {
  let total = 0;
  return items.map((r, i) => {
    const found = !opts.missing?.includes(r.id);
    total += found ? sizes[i] : 0;
    return {
      id: r.id,
      found,
      total: opts.asString ? String(total) : total,
      content: found && total <= budget ? { type: 'doc', n: i } : null,
    };
  });
}

const decode = (c: string) => defaultDecodeCursor(c, ['deletedAt', 'id'] as never) as Record<string, string>;

describe('applyTrashContent: the trash list content budget', () => {
  it('is 4 MiB', () => {
    expect(TRASH_CONTENT_BUDGET_BYTES).toBe(4 * 1024 * 1024);
  });

  it('everything fits: every row keeps its content, the meta is unchanged', () => {
    const items = rowsOf(3);
    const meta = { hasNextPage: true, nextCursor: 'NEXT', hasPrevPage: true, prevCursor: 'PREV' };
    const out = applyTrashContent(page(items, meta), read(items, [10, 20, 30], 60), { budget: 60, backward: false });
    expect(out.items.map((r) => [r.id, r.contentOmitted, r.content])).toEqual([
      ['p0', false, { type: 'doc', n: 0 }],
      ['p1', false, { type: 'doc', n: 1 }],
      ['p2', false, { type: 'doc', n: 2 }],
    ]);
    expect(out.items[0].title).toBe('T0');
    expect(out.meta).toEqual(page([], meta).meta);
  });

  it('a cut: rows up to the first one past the budget; hasNextPage and nextCursor after the last row kept', () => {
    const items = rowsOf(4);
    const out = applyTrashContent(page(items, { hasPrevPage: true, prevCursor: 'PREV' }), read(items, [10, 20, 31, 1], 60), {
      budget: 60,
      backward: false,
    });
    expect(out.items.map((r) => r.id)).toEqual(['p0', 'p1']);
    expect(out.items.every((r) => !r.contentOmitted && r.content)).toBe(true);
    expect(out.meta.hasNextPage).toBe(true);
    expect(out.meta.hasPrevPage).toBe(true);
    expect(out.meta.prevCursor).toBe('PREV');
    expect(decode(out.meta.nextCursor!)).toEqual({ deletedAt: at(1).toISOString(), id: 'p1' });
  });

  it('a lone row 0 past the budget is kept with no content, then the page ends', () => {
    const items = rowsOf(3);
    const out = applyTrashContent(page(items), read(items, [61, 1, 1], 60), { budget: 60, backward: false });
    expect(out.items).toEqual([{ ...items[0], content: null, contentOmitted: true }]);
    expect(out.meta.hasNextPage).toBe(true);
    expect(decode(out.meta.nextCursor!)).toEqual({ deletedAt: at(0).toISOString(), id: 'p0' });
  });

  it('a lone row 0 past the budget and nothing after it: no next page is invented', () => {
    const items = rowsOf(1);
    const out = applyTrashContent(page(items), read(items, [61], 60), { budget: 60, backward: false });
    expect(out.items).toEqual([{ ...items[0], content: null, contentOmitted: true }]);
    expect(out.meta.hasNextPage).toBe(false);
    expect(out.meta.nextCursor).toBeNull();
  });

  it('an empty page stays empty', () => {
    const out = applyTrashContent(page([]), [], { budget: 60, backward: false });
    expect(out).toEqual(page([]));
  });

  it('string totals (int8 read without the driver parser) are compared as numbers, not text', () => {
    const items = rowsOf(3);
    // As text, "9" > "60" and "100" < "60": both would be wrong.
    const out = applyTrashContent(page(items), read(items, [9, 40, 51], 60, { asString: true }), { budget: 60, backward: false });
    expect(out.items.map((r) => r.id)).toEqual(['p0', 'p1']);
    expect(out.items.map((r) => r.contentOmitted)).toEqual([false, false]);
  });

  it('a backward page (beforeCursor only) is not cut: rows past the budget are flagged, the meta is unchanged', () => {
    const items = rowsOf(4);
    const meta = { hasNextPage: true, nextCursor: 'N' };
    const out = applyTrashContent(page(items, meta), read(items, [10, 60, 1, 1], 60), { budget: 60, backward: true });
    expect(out.items.map((r) => [r.id, r.contentOmitted, r.content === null])).toEqual([
      ['p0', false, false],
      ['p1', true, true],
      ['p2', true, true],
      ['p3', true, true],
    ]);
    expect(out.meta).toEqual(page([], meta).meta);
  });

  it('a page no longer in the trash (purged or restored meanwhile) is dropped, and adds nothing to the total', () => {
    const items = rowsOf(3);
    const out = applyTrashContent(page(items), read(items, [10, 500, 50], 60, { missing: ['p1'] }), { budget: 60, backward: false });
    expect(out.items.map((r) => r.id)).toEqual(['p0', 'p2']);
    expect(out.meta.hasNextPage).toBe(false);
  });

  it('a cut right after a vanished row still points after it', () => {
    const items = rowsOf(3);
    const out = applyTrashContent(page(items), read(items, [10, 0, 51], 60, { missing: ['p1'] }), { budget: 60, backward: false });
    expect(out.items.map((r) => r.id)).toEqual(['p0']);
    expect(decode(out.meta.nextCursor!)).toEqual({ deletedAt: at(1).toISOString(), id: 'p1' });
  });

  it('refuses rows that do not line up with the listed pages', () => {
    const items = rowsOf(2);
    expect(() => applyTrashContent(page(items), read(items, [1], 60).slice(0, 1), { backward: false })).toThrow(/do not match/);
    const swapped = read(items, [1, 1], 60).reverse();
    expect(() => applyTrashContent(page(items), swapped, { backward: false })).toThrow(/do not match/);
  });
});

/** A Kysely whose driver answers the content read from `respond` and records each statement. */
function fakeDb(calls: string[], respond: (ids: string[]) => TrashContentRow[]) {
  const connection = {
    executeQuery: async (q: { sql: string; parameters: readonly unknown[] }) => {
      calls.push('content');
      expect(q.sql).toMatch(/with ordinality/);
      const ids = q.parameters.find((p) => Array.isArray(p)) as string[];
      return { rows: respond(ids) };
    },
    streamQuery: () => {
      throw new Error('unused');
    },
  } as unknown as DatabaseConnection;
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => connection,
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [new CamelCasePlugin()],
  });
}

describe('PageService.getDeletedSpacePages: the access walk, then content for the viewable rows', () => {
  /** Rows p0..p(n-1); the fake repo pages them like upstream's paginator (limit, a forward `cursor`, its own cursors). */
  function service(opts: { n?: number; accessible?: string[]; pdpDown?: boolean; pdpDownOnCall?: number; sizes?: number[] } = {}) {
    const calls: string[] = [];
    let gateCalls = 0;
    const items = rowsOf(opts.n ?? 3);
    const sizeOf = (id: string) => (opts.sizes ?? [])[Number(id.slice(1))] ?? 1;
    const s = {
      db: fakeDb(calls, (ids) => {
        const listed = items.filter((r) => ids.includes(r.id));
        return read(listed, listed.map((r) => sizeOf(r.id)), TRASH_CONTENT_BUDGET_BYTES);
      }),
      pageRepo: {
        getDeletedPagesInSpace: jest.fn(async (_space: string, p: { limit: number; cursor?: string }) => {
          calls.push('list');
          let from = 0;
          if (p.cursor) {
            try {
              from = items.findIndex((r) => r.id === decode(p.cursor!).id) + 1;
            } catch {
              from = 0; // an opaque test cursor: from the start
            }
          }
          const rest = items.slice(from);
          const rows = rest.slice(0, p.limit).map((r) => ({ ...r }));
          const hasNextPage = rest.length > p.limit;
          return page(rows, {
            limit: p.limit,
            hasNextPage,
            hasPrevPage: !!p.cursor,
            nextCursor: hasNextPage ? trashCursor(rows[rows.length - 1]) : null,
            prevCursor: p.cursor && rows.length ? trashCursor(rows[0]) : null,
          });
        }),
      },
      pagePermissionRepo: {
        filterAccessiblePageIds: jest.fn(async ({ pageIds }: { pageIds: string[] }) => {
          calls.push('gate');
          gateCalls += 1;
          if (opts.pdpDown || gateCalls === opts.pdpDownOnCall) throw authzUnavailable();
          return pageIds.filter((id) => (opts.accessible ?? pageIds).includes(id));
        }),
      },
    };
    const run = (pagination: Record<string, unknown> = { limit: 20 }) =>
      PageService.prototype.getDeletedSpacePages.call(s as never, 'space-1', 'user-1', pagination as never);
    return { s, calls, run };
  }
  const cursorsOf = (meta: { nextCursor: string | null; prevCursor: string | null }) =>
    [meta.nextCursor, meta.prevCursor].filter((c): c is string => !!c).map((c) => decode(c).id);

  it('lists, gates, then reads content for the viewable rows only; the gate is the only access call', async () => {
    const { s, calls, run } = service({ accessible: ['p0', 'p2'] });
    const out = await run();
    expect(calls).toEqual(['list', 'gate', 'content']);
    expect(out.items.map((r) => r.id)).toEqual(['p0', 'p2']);
    expect(out.items.map((r) => (r as unknown as { contentOmitted: boolean }).contentOmitted)).toEqual([false, false]);
    expect(out.items[0].content).toEqual({ type: 'doc', n: 0 });
    expect(s.pagePermissionRepo.filterAccessiblePageIds).toHaveBeenCalledTimes(1);
    expect(s.pagePermissionRepo.filterAccessiblePageIds).toHaveBeenCalledWith({ pageIds: ['p0', 'p1', 'p2'], userId: 'user-1', spaceId: 'space-1' });
  });

  it('a hidden row counts nothing toward the content budget', async () => {
    const { run } = service({ accessible: ['p0', 'p2'], sizes: [1, TRASH_CONTENT_BUDGET_BYTES, 1] });
    const out = await run();
    expect(out.items.map((r) => r.id)).toEqual(['p0', 'p2']);
    expect(out.items.every((r) => r.content !== null)).toBe(true);
    expect(out.meta.hasNextPage).toBe(false);
  });

  it('a denied row at the page edge or the peek appears in no cursor', async () => {
    // limit 1: p1 (denied) is the repo page's edge and the peek; the next viewable row is p2.
    const edge = await service({ n: 4, accessible: ['p0', 'p2'] }).run({ limit: 1 });
    expect(edge.items.map((r) => r.id)).toEqual(['p0']);
    expect(edge.meta.hasNextPage).toBe(true);
    expect(cursorsOf(edge.meta)).toEqual(['p0']);
    // Continuing from it: p2, then a denied tail (p3) is no next page.
    const next = await service({ n: 4, accessible: ['p0', 'p2'] }).run({ limit: 1, cursor: edge.meta.nextCursor });
    expect(next.items.map((r) => r.id)).toEqual(['p2']);
    expect(next.meta).toMatchObject({ hasNextPage: false, hasPrevPage: true, nextCursor: null });
    expect(cursorsOf(next.meta)).toEqual(['p2']);
    // limit 2: the repo's page would end on p1 and peek p2; the viewable page ends on p2 with no peek.
    const two = await service({ n: 4, accessible: ['p0', 'p2'] }).run({ limit: 2, cursor: 'C' });
    expect(two.items.map((r) => r.id)).toEqual(['p0', 'p2']);
    expect(two.meta.hasNextPage).toBe(false);
    expect(cursorsOf(two.meta)).toEqual(['p0']);
  });

  it('an empty page after a cursor keeps hasPrevPage, as the repo answers it', async () => {
    const { run } = service({ n: 2, accessible: ['p0'] });
    const out = await run({ limit: 1, cursor: trashCursor(rowsOf(1)[0]) });
    expect(out).toEqual({ items: [], meta: { limit: 1, hasNextPage: false, hasPrevPage: true, nextCursor: null, prevCursor: null } });
  });

  it('beforeCursor alone pages backward (flagged, not cut); with a cursor too it is a forward page (cut)', async () => {
    const sizes = [1, TRASH_CONTENT_BUDGET_BYTES, 1];
    const backward = await service({ sizes }).run({ limit: 20, beforeCursor: 'B' });
    expect(backward.items.map((r) => [r.id, (r as unknown as { contentOmitted: boolean }).contentOmitted])).toEqual([
      ['p0', false],
      ['p1', true],
      ['p2', true],
    ]);
    expect(backward.meta.hasNextPage).toBe(false);
    const both = await service({ sizes }).run({ limit: 20, cursor: 'C', beforeCursor: 'B' });
    expect(both.items.map((r) => r.id)).toEqual(['p0']);
    expect(both.meta.hasNextPage).toBe(true);
    expect(decode(both.meta.nextCursor!)).toEqual({ deletedAt: at(0).toISOString(), id: 'p0' });
  });

  it('a PDP that cannot answer is the retryable 503, never an empty or partial list, and no content is read', async () => {
    const { calls, run } = service({ pdpDown: true });
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(503);
    expect(calls).toEqual(['list', 'gate']);
  });

  it('a PDP failure on a later window, after a viewable row was collected, is still the 503 and no content is read', async () => {
    // limit 20 needs 21 viewable rows; window 1 yields only p0, so the walk asks the gate again and that call fails.
    const { calls, run } = service({ n: 300, accessible: ['p0'], pdpDownOnCall: 2 });
    const err = await run({ limit: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(503);
    expect(calls).toEqual(['list', 'gate', 'list', 'gate']);
  });

  it('hidden rows past the scan budget end the page: bounded windows, no next page, one warn naming user and space', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // Only p0 is viewable among more rows than the largest scan budget, so only the budget can end the walk.
      const n = 2100;
      const { s, calls, run } = service({ n, accessible: ['p0'] });
      const out = await run({ limit: 1 });
      const budget = scanBudget(2);
      const windows = budget / LABEL_SCAN.PAGE_WINDOW;
      expect(budget).toBeLessThan(n);
      expect(out.items.map((r) => r.id)).toEqual(['p0']);
      expect(out.meta).toMatchObject({ hasNextPage: false, nextCursor: null });
      expect(s.pageRepo.getDeletedPagesInSpace).toHaveBeenCalledTimes(windows);
      expect(s.pagePermissionRepo.filterAccessiblePageIds).toHaveBeenCalledTimes(windows);
      // Each window advanced: the last one gated the rows just before the budget ran out.
      const lastGated = s.pagePermissionRepo.filterAccessiblePageIds.mock.calls[windows - 1][0].pageIds;
      expect([lastGated[0], lastGated[lastGated.length - 1]]).toEqual([`p${budget - LABEL_SCAN.PAGE_WINDOW}`, `p${budget - 1}`]);
      expect(calls[calls.length - 1]).toBe('content');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining(`scan budget (${budget}, spent ${budget})`));
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('collected 1, userId=user-1, spaceId=space-1'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('trashCursor', () => {
  it("is the repo paginator's cursor for the row (deletedAt ISO, then id)", () => {
    const row = { id: 'p1', deletedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, 123)) };
    expect(decode(trashCursor(row))).toEqual({ deletedAt: '2026-01-01T00:00:00.123Z', id: 'p1' });
    expect(trashCursor({ ...row, deletedAt: row.deletedAt.toISOString() })).toBe(trashCursor(row));
  });
});
