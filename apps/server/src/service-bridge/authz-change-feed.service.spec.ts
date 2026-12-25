import { AuthzChangeFeedService, FeedClosingError, StaleCursorError } from './authz-change-feed.service';
import { BadRequestException } from '@nestjs/common';
import { spyKysely, SpyQuery } from './kysely-spy.testkit';
import { envInt } from '../authz/env/env-int';

/**
 * The change-feed read/stale/cursor logic (Group D R2, #171). The durable outbox is the source of truth and
 * delivery is COMMIT-SAFE: the read is gated by `xact_id < pg_snapshot_xmin` and ordered/cursored by the
 * opaque `(xact_id, id)` token, so a lower bigserial that commits late can never be skipped (the real-PG
 * two-connection proof is in authz-outbox-commit-safety.pg.spec.ts). These offline specs pin the cursor
 * mechanics: opaque cursor round-trip, advance-past-skipped rows, the gc-watermark stale 409, and that the
 * event `seq` stays diagnostic (never the cursor).
 */
function feed(respond: (q: SpyQuery) => unknown[]) {
  const spy = spyKysely(respond);
  const svc = new AuthzChangeFeedService(spy.db, {} as any, 'remote' as any);
  return { svc, spy };
}

/** Route the four read queries getChanges issues to canned rows. Keys are snake_case (the CamelCasePlugin
 *  camelCases them on the way out, exactly as a real Postgres result would). */
const responder =
  (opts: {
    head?: { xact_id: string; id: string } | null;
    stale?: boolean;
    oldestAgeMs?: number | null;
    rows?: unknown[];
  }) =>
  (q: SpyQuery): unknown[] => {
    if (q.sql.includes('authz_outbox_gc')) return [{ stale: opts.stale ?? false }];
    if (q.sql.includes('age_ms')) return [{ age_ms: opts.oldestAgeMs ?? null }];
    if (q.sql.includes('order by xact_id desc')) return opts.head ? [opts.head] : [];
    if (q.sql.includes('from authz_outbox')) return opts.rows ?? [];
    return [];
  };

// The feed reads `payload::text as payload_json` (a STRING), so the spy answers `payload_json` as a string
// (the spy's CamelCasePlugin maps the column NAME to payloadJson and never touches the keys inside a string).
// This mirrors production: the driver parses a jsonb column to an object and the plugin would camelCase its
// nested keys, which is exactly why the feed never reads the jsonb column directly (#181).
const memberRow = (id: number, xactId: string) => ({
  id,
  op: 'INSERT',
  table_name: 'space_members',
  payload_json: JSON.stringify({ space_id: 's1', user_id: 'u1', group_id: null, role: 'reader' }),
  xact_id: xactId,
});

describe('AuthzChangeFeedService (R2 commit-safe cursor)', () => {
  it('reads the outbox payload as TEXT so no result-key plugin can rewrite its keys (incident #181)', async () => {
    // In production postgres.js parses jsonb to an OBJECT and the app Kysely's CamelCasePlugin camelCases the
    // NESTED keys (workspace_id -> workspaceId), which silently defeated the snake_case mapper for every live
    // event (the reconcile path masked it). Reading `payload::text` is the mechanism that makes the key case
    // independent of the driver and of any plugin; this pins it at the SQL level.
    const seen: string[] = [];
    const { svc } = feed((q) => {
      seen.push(q.sql);
      return responder({ head: { xact_id: '50', id: '7' }, rows: [memberRow(6, '50')] })(q);
    });
    await svc.getChanges('0.0', 0, 500);
    const read = seen.find((q) => q.includes('from authz_outbox') && q.includes('order by xact_id asc'));
    expect(read).toBeDefined();
    expect(read).toMatch(/payload::text as payload_json/);
  });

  it('head() returns the SAFE frontier as an opaque (xact_id.id) cursor', async () => {
    const { svc } = feed(responder({ head: { xact_id: '100', id: '5' } }));
    expect(await svc.head()).toBe('100.5');
  });

  it('head() is the zero cursor when nothing is settled/pending', async () => {
    const { svc } = feed(responder({ head: null }));
    expect(await svc.head()).toBe('0.0');
  });

  it('throws StaleCursorError when the cursor is below the gc high-water mark', async () => {
    const { svc } = feed(responder({ head: { xact_id: '100', id: '5' }, stale: true }));
    await expect(svc.getChanges('3.1', 0, 500)).rejects.toBeInstanceOf(StaleCursorError);
  });

  it('the stale error carries the current safe frontier as head', async () => {
    const { svc } = feed(responder({ head: { xact_id: '100', id: '5' }, stale: true }));
    await svc.getChanges('3.1', 0, 500).catch((e) => {
      expect(e).toBeInstanceOf(StaleCursorError);
      expect((e as StaleCursorError).head).toBe('100.5');
    });
  });

  it('does NOT throw when the cursor has passed the gc high-water mark', async () => {
    const { svc } = feed(responder({ head: { xact_id: '100', id: '5' }, stale: false, rows: [] }));
    await expect(svc.getChanges('99.9', 0, 500)).resolves.toBeDefined();
  });

  it('rejects a malformed cursor with 400', async () => {
    const { svc } = feed(responder({ head: null }));
    await expect(svc.getChanges('not-a-cursor', 0, 500)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('maps rows to events and advances nextCursor PAST skipped (null-mapping) rows', async () => {
    const rows = [
      memberRow(6, '50'),
      { id: 7, op: 'INSERT', table_name: 'users', payload: JSON.stringify({ id: 'u9' }), xact_id: '50' }, // unknown table -> skip
    ];
    const { svc } = feed(responder({ head: { xact_id: '50', id: '7' }, rows, oldestAgeMs: null }));
    const res = await svc.getChanges('49.0', 0, 500);
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({ type: 'SpaceMemberChanged', seq: 6 });
    expect(res.nextCursor).toBe('50.7'); // advanced past the skipped id 7, in (xact_id, id) space
  });

  it('wiki-v2 #1051: each event carries its own position, in the nextCursor format, strictly increasing within a reply', async () => {
    // The relay checkpoints at an event's position (a segment's last event), so a position must be exactly the cursor
    // that event's row would leave `nextCursor` at, and later events must have later positions. A skipped row between
    // two events gets no event and no position, yet `nextCursor` still advances past it.
    const rows = [
      memberRow(6, '50'),
      { id: 7, op: 'INSERT', table_name: 'users', payload_json: JSON.stringify({ id: 'u9' }), xact_id: '50' }, // skipped
      memberRow(8, '50'),
      memberRow(3, '51'), // a later transaction with a LOWER id: ordered by (xact_id, id), never by id
      memberRow(12, '100'), // xid8 values compare as integers, never as strings ("100" < "51" as text)
    ];
    const { svc } = feed(responder({ head: { xact_id: '100', id: '12' }, rows, oldestAgeMs: null }));
    const res = await svc.getChanges('49.0', 0, 500);
    expect(res.events.map((e) => e.position)).toEqual(['50.6', '50.8', '51.3', '100.12']);
    expect(res.events.map((e) => e.seq)).toEqual([6, 8, 3, 12]); // seq stays the diagnostic row id
    expect(res.nextCursor).toBe('100.12'); // the last event's position: the same format, the same value
    const asPair = (p: string) => p.split('.').map((n) => BigInt(n));
    for (let i = 1; i < res.events.length; i++) {
      const [ax, ai] = asPair(res.events[i - 1].position);
      const [bx, bi] = asPair(res.events[i].position);
      expect(bx > ax || (bx === ax && bi > ai)).toBe(true);
    }
    for (const e of res.events) expect(e.position).toMatch(/^\d+\.\d+$/);
  });

  it('wiki-v2 #1051: a reply whose last row is skipped still ends at nextCursor past the last event position', async () => {
    const rows = [
      memberRow(6, '50'),
      { id: 9, op: 'INSERT', table_name: 'users', payload_json: JSON.stringify({ id: 'u9' }), xact_id: '52' }, // skipped
    ];
    const { svc } = feed(responder({ head: { xact_id: '52', id: '9' }, rows, oldestAgeMs: null }));
    const res = await svc.getChanges('49.0', 0, 500);
    expect(res.events.map((e) => e.position)).toEqual(['50.6']);
    expect(res.nextCursor).toBe('52.9');
  });

  it('warns AUTHZ_CHANGE_EVENT_DROPPED when a KNOWN authz table row does not map (defect detector, incident #181) and stays silent for unknown tables', async () => {
    // #181: a null mapping must never be silent (a key-shape mismatch drops every live event). A row from a table
    // the mapper KNOWS that still maps to null is a mapper/payload defect and must leave a greppable marker; rows
    // from tables the mapper ignores stay a silent skip.
    const rows = [
      memberRow(6, '50'),
      { id: 7, op: 'INSERT', table_name: 'space_members', payload_json: JSON.stringify({ user_id: 'u1', role: 'reader' }), xact_id: '50' }, // known table, no space_id -> null
      { id: 8, op: 'INSERT', table_name: 'users', payload_json: JSON.stringify({ id: 'u9' }), xact_id: '50' }, // unknown table -> silent skip
    ];
    const { svc } = feed(responder({ head: { xact_id: '50', id: '8' }, rows, oldestAgeMs: null }));
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    const res = await svc.getChanges('49.0', 0, 500);
    expect(res.events).toHaveLength(1);
    expect(res.nextCursor).toBe('50.8'); // the cursor still advances past the dropped row (the reconciler is the backstop)
    expect(res.dropped).toBe(1); // reported, so the platform dead-letters the range (a settle then stays pending, #501)
    const dropped = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('AUTHZ_CHANGE_EVENT_DROPPED'));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain('space_members');
    expect(dropped[0]).toContain('id=7');
    expect(dropped[0]).not.toContain('users');
  });

  it('lists at most 20 rows in one AUTHZ_CHANGE_EVENT_DROPPED line and counts them all', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      op: 'INSERT',
      table_name: 'space_members',
      payload_json: JSON.stringify({ user_id: 'u1', role: 'reader' }), // no space_id -> null
      xact_id: '50',
    }));
    const { svc } = feed(responder({ head: { xact_id: '50', id: '25' }, rows, oldestAgeMs: null }));
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    const res = await svc.getChanges('49.0', 0, 500);
    expect(res.dropped).toBe(25); // the reply is not sampled, only the log line
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('count=25 ');
    expect(line.match(/:id=\d+:/g)).toHaveLength(20);
  });

  it('surfaces oldestPendingAgeMs from the feed (fork-provided, no platform DB query)', async () => {
    const { svc } = feed(responder({ head: { xact_id: '50', id: '7' }, rows: [memberRow(6, '50')], oldestAgeMs: 4200 }));
    const res = await svc.getChanges('49.0', 0, 500);
    expect(res.oldestPendingAgeMs).toBe(4200);
  });

  it('returns empty (cursor unchanged) after a long-poll timeout with no rows', async () => {
    const { svc } = feed(responder({ head: { xact_id: '10', id: '5' }, rows: [], oldestAgeMs: null }));
    const res = await svc.getChanges('10.5', 5, 500); // wait 5ms, nothing arrives
    expect(res.events).toEqual([]);
    expect(res.nextCursor).toBe('10.5');
    expect(res.oldestPendingAgeMs).toBeNull();
  });

  it('long-poll returns promptly on a NOTIFY wake (not only on timeout)', async () => {
    let rows: unknown[] = [];
    const spy = spyKysely((q: SpyQuery) => {
      if (q.sql.includes('authz_outbox_gc')) return [{ stale: false }];
      if (q.sql.includes('age_ms')) return [{ age_ms: null }];
      if (q.sql.includes('order by xact_id desc')) return [{ xact_id: '50', id: '6' }];
      if (q.sql.includes('from authz_outbox')) return rows;
      return [];
    });
    const svc = new AuthzChangeFeedService(spy.db, {} as any, 'remote' as any);
    const p = svc.getChanges('49.0', 10_000, 500); // 10s wait; must NOT actually wait that long
    for (let i = 0; i < 200 && (svc as any).waiters.size === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    rows = [memberRow(6, '50')];
    (svc as unknown as { wakeAll(): void }).wakeAll();
    const res = await p;
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({ type: 'SpaceMemberChanged', seq: 6 });
    expect(res.nextCursor).toBe('50.6');
  });
});

describe('AuthzChangeFeedService long-poll wakeups (#501)', () => {
  /** A responder that can run a hook while the FIRST gated read is being answered, and whose withheld probe
   *  answers from `state.withheld` (the probe is routed BEFORE the generic outbox branch). */
  function harness(state: { rows: unknown[]; withheld: boolean; onFirstRead?: () => void }) {
    let reads = 0;
    const spy = spyKysely((q: SpyQuery) => {
      if (q.sql.includes('authz_outbox_gc')) return [{ stale: false }];
      if (q.sql.includes('age_ms')) return [{ age_ms: null }];
      if (q.sql.includes('as withheld')) return [{ withheld: state.withheld }];
      if (q.sql.includes('order by xact_id desc')) return [{ xact_id: '50', id: '6' }];
      if (q.sql.includes('from authz_outbox')) {
        reads++;
        if (reads === 1) {
          const rows = state.rows;
          state.onFirstRead?.();
          return rows; // the snapshot the first read saw
        }
        return state.rows;
      }
      return [];
    });
    return new AuthzChangeFeedService(spy.db, {} as any, 'remote' as any);
  }

  it('a NOTIFY that lands DURING the first read is not lost: the call re-reads instead of parking for the full wait', async () => {
    // The row commits (and its NOTIFY fires) after the first read took its snapshot, before any waiter is
    // registered. Without the wake counter the call slept the whole wait.
    const state: { rows: unknown[]; withheld: boolean; onFirstRead?: () => void } = { rows: [], withheld: false };
    const svc = harness(state);
    state.onFirstRead = () => {
      state.rows = [memberRow(6, '50')];
      (svc as unknown as { wakeAll(): void }).wakeAll(); // no waiter registered yet
    };
    const t0 = Date.now();
    const res = await svc.getChanges('49.0', 10_000, 500);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(res.events).toHaveLength(1);
    expect(res.nextCursor).toBe('50.6');
  });

  it('re-polls on a short interval while committed rows are withheld by the xmin gate (no NOTIFY when the blocker ends)', async () => {
    const state: { rows: unknown[]; withheld: boolean; onFirstRead?: () => void } = { rows: [], withheld: true };
    const svc = harness(state);
    // The blocking transaction ends ~300ms in: the row becomes servable, and NO wake is sent.
    setTimeout(() => {
      state.rows = [memberRow(6, '50')];
      state.withheld = false;
    }, 300).unref?.();
    const t0 = Date.now();
    const res = await svc.getChanges('49.0', 10_000, 500);
    expect(Date.now() - t0).toBeLessThan(2_000); // not the 10s wait
    expect(res.events).toHaveLength(1);
  });

  it('with nothing withheld it still parks for the whole wait (no busy polling at idle)', async () => {
    const state: { rows: unknown[]; withheld: boolean; onFirstRead?: () => void } = { rows: [], withheld: false };
    const svc = harness(state);
    const probes: number[] = [];
    const orig = (svc as any).hasRowsAfter.bind(svc);
    (svc as any).hasRowsAfter = async (c: unknown) => {
      probes.push(Date.now());
      return orig(c);
    };
    const res = await svc.getChanges('49.0', 300, 500);
    expect(res.events).toEqual([]);
    expect(probes).toHaveLength(1); // one probe, then one park until the deadline
  });

  it('wiki-v2 #736: the wait is on the monotonic clock: a wall-clock step back never holds the poll past its wait', async () => {
    const state: { rows: unknown[]; withheld: boolean; onFirstRead?: () => void } = { rows: [], withheld: false };
    const svc = harness(state);
    const realNow = Date.now.bind(Date);
    let calls = 0;
    // NTP steps the wall clock back an hour right after the deadline is taken (every later read sees the step).
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() - (calls++ > 0 ? 3_600_000 : 0));
    try {
      const t0 = performance.now();
      const res = await Promise.race([
        svc.getChanges('49.0', 300, 500),
        new Promise<'held'>((r) => setTimeout(() => r('held'), 3_000).unref?.()),
      ]);
      expect(res).not.toBe('held'); // on the wall clock: parked for the hour the step added
      expect(performance.now() - t0).toBeLessThan(2_000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('AuthzChangeFeedService shutdown (#810)', () => {
  // The platform re-polls at once on its keep-alive connection. A poll that parked after onModuleDestroy kept that
  // connection busy for the full wait, again and again, so the HTTP server never closed and docmost waited for the
  // SIGKILL (live: exit 137 after the 90 s grace, the in-flight request always GET /api/service/authz/changes).
  function withheldFeed() {
    const spy = spyKysely((q: SpyQuery) => {
      if (q.sql.includes('authz_outbox_gc')) return [{ stale: false }];
      if (q.sql.includes('age_ms')) return [{ age_ms: null }];
      if (q.sql.includes('as withheld')) return [{ withheld: true }]; // rows committed but held by the xmin gate
      if (q.sql.includes('order by xact_id desc')) return [{ xact_id: '50', id: '6' }];
      return [];
    });
    const svc = new AuthzChangeFeedService(spy.db, {} as any, 'remote' as any);
    return { svc, spy };
  }

  it('a poll parked when the destroy runs returns at once and never parks again', async () => {
    const { svc } = withheldFeed();
    expect(svc.closing).toBe(false);
    const t0 = Date.now();
    const p = svc.getChanges('49.0', 10_000, 500);
    await new Promise((r) => setTimeout(r, 50)); // parked on the withheld re-poll
    await svc.onModuleDestroy();
    expect(svc.closing).toBe(true);
    const res = await p;
    // Without the flag the woken poll keeps re-polling the withheld rows until its 10 s deadline.
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(res.events).toEqual([]);
  });

  it('a poll that arrives after the destroy is refused before any read', async () => {
    const { svc, spy } = withheldFeed();
    await svc.onModuleDestroy();
    const before = spy.calls.length;
    await expect(svc.getChanges('49.0', 300, 500)).rejects.toBeInstanceOf(FeedClosingError);
    expect(spy.calls.length).toBe(before);
  });
});

/** The same env reading as the service (module-load constant, default 7). */
const RETENTION_DAYS = envInt('AUTHZ_OUTBOX_RETENTION_DAYS', 7);

/** Route the sweep's queries: the retention DELETE (returning the reclaimed tuples), the mark UPDATE, and the
 *  post-sweep mark read. `mark: null` models a missing gc singleton row. */
const gcResponder =
  (opts: { deleted?: { xact_id: string; id: string }[]; mark?: { xact_id: string; id: string } | null }) =>
  (q: SpyQuery): unknown[] => {
    const text = q.sql.trim();
    if (text.startsWith('delete from authz_outbox')) return opts.deleted ?? [];
    if (text.startsWith('update authz_outbox_gc')) return [];
    if (text.startsWith('select') && text.includes('authz_outbox_gc')) {
      if (opts.mark === null) return [];
      return [opts.mark ?? { xact_id: '0', id: '0' }];
    }
    return [];
  };

describe('AuthzChangeFeedService gc() sweep observability (AUTHZ_OUTBOX_GC_SWEEP)', () => {
  const sweep = async (respond: (q: SpyQuery) => unknown[]) => {
    const { svc, spy } = feed(respond);
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await (svc as unknown as { gc(): Promise<void> }).gc();
    const lines = log.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('AUTHZ_OUTBOX_GC_SWEEP'));
    return { lines, log, warn, spy };
  };

  it('logs AUTHZ_OUTBOX_GC_SWEEP on a no-op sweep (nothing reclaimed) with the current mark', async () => {
    // Every hourly sweep leaves exactly one greppable line, even when it removed nothing, so an operator can
    // tell "the sweep ran and found nothing" from "the sweep never ran" (the S2 observability gap).
    const { lines, warn } = await sweep(gcResponder({ deleted: [], mark: { xact_id: '40', id: '2' } }));
    expect(lines).toEqual([`AUTHZ_OUTBOX_GC_SWEEP removed=0 mark=40.2 retentionDays=${RETENTION_DAYS}`]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports mark=none on a no-op sweep when nothing has ever been reclaimed (the zero mark)', async () => {
    const { lines } = await sweep(gcResponder({ deleted: [], mark: { xact_id: '0', id: '0' } }));
    expect(lines).toEqual([`AUTHZ_OUTBOX_GC_SWEEP removed=0 mark=none retentionDays=${RETENTION_DAYS}`]);
  });

  it('logs AUTHZ_OUTBOX_GC_SWEEP on a reclaiming sweep with the count and the mark after the sweep', async () => {
    // Two reclaimed tuples; the mark read back after the sweep is the max tuple (the existing detail line stays).
    const deleted = [
      { xact_id: '50', id: '3' },
      { xact_id: '51', id: '2' },
    ];
    const { lines, log } = await sweep(gcResponder({ deleted, mark: { xact_id: '51', id: '2' } }));
    expect(lines).toEqual([`AUTHZ_OUTBOX_GC_SWEEP removed=2 mark=51.2 retentionDays=${RETENTION_DAYS}`]);
    const detail = log.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('retention sweep removed 2 rows'));
    expect(detail).toHaveLength(1);
  });
  it.each([
    ['30', 30],
    ['', 7],
    ['6e4', 7], // parseInt would read 6
    ['14d', 7],
    ['0', 7],
  ])('AUTHZ_OUTBOX_RETENTION_DAYS=%j sweeps rows older than %i days', async (raw, days) => {
    const saved = process.env.AUTHZ_OUTBOX_RETENTION_DAYS;
    process.env.AUTHZ_OUTBOX_RETENTION_DAYS = raw;
    let Feed!: typeof AuthzChangeFeedService;
    const warns: string[] = [];
    jest.isolateModules(() => {
      // The loaded copy has its own `@nestjs/common`: capture env-int's warn there.
      jest
        .spyOn(jest.requireActual('@nestjs/common').Logger.prototype, 'warn')
        .mockImplementation((m: unknown) => void warns.push(String(m)));
      Feed = jest.requireActual('./authz-change-feed.service').AuthzChangeFeedService;
    });
    expect(warns).toEqual(days === 7 && raw !== '' ? ['ENV_INT_REJECTED name=AUTHZ_OUTBOX_RETENTION_DAYS fallback=7'] : []);
    if (saved === undefined) delete process.env.AUTHZ_OUTBOX_RETENTION_DAYS;
    else process.env.AUTHZ_OUTBOX_RETENTION_DAYS = saved;
    const spy = spyKysely(gcResponder({ deleted: [] }));
    const svc = new Feed(spy.db, {} as any, 'remote' as any);
    jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    await (svc as unknown as { gc(): Promise<void> }).gc();
    expect(spy.calls.find((q) => q.sql.trim().startsWith('delete from authz_outbox'))?.sql).toContain(
      `interval '${days} days'`,
    );
  });
});
