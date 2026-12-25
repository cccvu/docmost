import { CamelCasePlugin, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import { SETTLE_MARGIN_MS } from '../http-authz.client';
import { CREATE_SETTLE_MAX_MS, settleBestEffort } from './widening-settle';

/**
 * The best-effort settle after a widening write: confirmed only on a platform confirmation, pending (logged) on
 * anything else, undefined when switched off, never a throw, never longer than the create cap.
 */
const mk = (settleProjection: jest.Mock, settleMs = 3000, purpose?: 'widen') => {
  const spy = spyKysely(() => []);
  const logger = { warn: jest.fn() };
  const run = () =>
    settleBestEffort({ settleProjection } as never, spy.db, {
      settleMs,
      logToken: 'X_SETTLE_PENDING',
      logger,
      committed: 'the thing is created',
      purpose,
    });
  return { spy, logger, run };
};

describe('settleBestEffort', () => {
  it('confirmed: one settle to the max committed outbox position, outside any transaction, capped at 2 s', async () => {
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const t = mk(settleProjection);
    await expect(t.run()).resolves.toBe('confirmed');
    expect(CREATE_SETTLE_MAX_MS).toBe(2000);
    expect(settleProjection.mock.calls[0][1]).toBe(2000);
    expect(t.spy.calls.some((c) => /from authz_outbox/i.test(c.sql))).toBe(true);
    expect(t.spy.tx).toEqual([]);
    expect(t.logger.warn).not.toHaveBeenCalled();

    const short = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    await mk(short, 400).run();
    expect(short.mock.calls[0][1]).toBe(400);
  });

  it('sends the purpose only when given', async () => {
    const withPurpose = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    await mk(withPurpose, 3000, 'widen').run();
    expect(withPurpose.mock.calls[0]).toEqual([expect.any(String), 2000, 'widen']);
    const without = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    await mk(without).run();
    expect(without.mock.calls[0]).toHaveLength(2);
  });

  it('pending → pending and one line with the token, the reason and what was committed', async () => {
    const t = mk(jest.fn(async () => ({ status: 'pending', reason: 'timeout' })));
    await expect(t.run()).resolves.toBe('pending');
    expect(t.logger.warn).toHaveBeenCalledTimes(1);
    expect(String(t.logger.warn.mock.calls[0][0])).toMatch(
      /^X_SETTLE_PENDING reason=timeout position=\S+: the thing is created; /,
    );
  });

  it('a rejected settle or a failed outbox read → pending, never a throw', async () => {
    const t = mk(jest.fn(async () => Promise.reject(new Error('platform down'))));
    await expect(t.run()).resolves.toBe('pending');
    expect(String(t.logger.warn.mock.calls[0][0])).toMatch(/^X_SETTLE_PENDING reason=error: the thing is created;/);

    const settleProjection = jest.fn();
    const dbDown = { selectFrom: () => undefined, getExecutor: () => { throw new Error('db down'); } };
    const logger = { warn: jest.fn() };
    await expect(
      settleBestEffort({ settleProjection } as never, dbDown as never, {
        settleMs: 3000,
        logToken: 'X',
        logger,
        committed: 'c',
      }),
    ).resolves.toBe('pending');
    expect(settleProjection).not.toHaveBeenCalled();
  });

  it('a throwing logger still answers pending', async () => {
    const t = mk(jest.fn(async () => Promise.reject(new Error('down'))));
    t.logger.warn.mockImplementation(() => {
      throw new Error('logger down');
    });
    await expect(t.run()).resolves.toBe('pending');
  });

  it('switched off (settleMs 0) → undefined, nothing asked, nothing logged', async () => {
    const settleProjection = jest.fn();
    const t = mk(settleProjection, 0);
    await expect(t.run()).resolves.toBeUndefined();
    expect(settleProjection).not.toHaveBeenCalled();
    expect(t.spy.calls).toEqual([]);
    expect(t.logger.warn).not.toHaveBeenCalled();
  });
});

/** A Kysely whose outbox read answers only when the spec says so (or never). */
const gatedDb = () => {
  let release!: (rows: unknown[]) => void;
  let fail!: (e: Error) => void;
  const gate = new Promise<unknown[]>((res, rej) => ((release = res), (fail = rej)));
  const reads = { count: 0 };
  const connection = {
    async executeQuery() {
      reads.count += 1;
      return { rows: await gate };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not supported');
    },
  };
  const driver = {
    async init() {},
    async acquireConnection() {
      return connection;
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  };
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver as any,
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (d: Kysely<any>) => new PostgresIntrospector(d),
    },
    plugins: [new CamelCasePlugin()],
  });
  return { db: db as never, release, fail, reads };
};

describe('settleBestEffort with a response budget (remainingMs)', () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] }));
  afterEach(() => jest.useRealTimers());

  const opts = (remainingMs: number | undefined, logger = { warn: jest.fn() }, settleMs = 3000) => ({
    settleMs,
    logToken: 'X_SETTLE_PENDING',
    logger,
    committed: 'the thing is created',
    purpose: 'widen' as const,
    remainingMs,
  });
  const watch = <T>(p: Promise<T>) => {
    const s: { done: boolean; value?: T } = { done: false };
    void p.then((value) => Object.assign(s, { done: true, value }));
    return s;
  };
  const hanging = () => jest.fn((..._a: unknown[]) => new Promise<never>(() => undefined));

  it('asks the platform to wait min(cap, remaining − margin), whole ms', async () => {
    expect(SETTLE_MARGIN_MS).toBe(1500);
    for (const [remaining, sent] of [
      [10_000, 2000],
      [3500, 2000],
      [3000, 1500],
      [1501.9, 1],
      [2200.7, 700],
    ] as const) {
      const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      const spy = spyKysely(() => []);
      await expect(settleBestEffort({ settleProjection } as never, spy.db, opts(remaining))).resolves.toBe('confirmed');
      expect(settleProjection.mock.calls[0]).toEqual([expect.any(String), sent, 'widen']);
    }
    const short = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    await settleBestEffort({ settleProjection: short } as never, spyKysely(() => []).db, opts(10_000, undefined, 400));
    expect(short.mock.calls[0][1]).toBe(400); // the configured wait still caps it
  });

  it.each([1500, 1500.9, 0, -200])('remaining %p (no room past the margin) → pending/budget, no outbox read, no call', async (remaining) => {
    const settleProjection = jest.fn();
    const spy = spyKysely(() => []);
    const logger = { warn: jest.fn() };
    await expect(settleBestEffort({ settleProjection } as never, spy.db, opts(remaining, logger))).resolves.toBe('pending');
    expect(settleProjection).not.toHaveBeenCalled();
    expect(spy.calls).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toMatch(/^X_SETTLE_PENDING reason=budget remainingMs=\d+: the thing is created; /);
    expect(String(logger.warn.mock.calls[0][0])).toContain('(nothing was asked)');
  });

  it('capMs replaces the default cap; the configured wait and the budget still bound it', async () => {
    for (const [remaining, settleMs, capMs, sent] of [
      [10_000, 3000, 3000, 3000],
      [10_000, 400, 3000, 400],
      [10_000, 3000, undefined, 2000],
      [4000, 3000, 3000, 2500],
    ] as const) {
      const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      await settleBestEffort({ settleProjection } as never, spyKysely(() => []).db, { ...opts(remaining, undefined, settleMs), capMs });
      expect(settleProjection.mock.calls[0][1]).toBe(sent);
    }
    const noBudget = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    await settleBestEffort({ settleProjection: noBudget } as never, spyKysely(() => []).db, { ...opts(undefined), capMs: 3000 });
    expect(noBudget.mock.calls[0][1]).toBe(3000);
  });

  describe('purposeWhenCut (the restricted create: no purpose on its full wait)', () => {
    const cut = (remainingMs: number | undefined, extra: Record<string, unknown> = {}) => ({
      ...opts(remainingMs),
      purpose: undefined,
      capMs: 3000,
      purposeWhenCut: 'widen' as const,
      ...extra,
    });

    it('a wait the budget left whole sends no purpose; one it cut sends purposeWhenCut', async () => {
      for (const [remaining, call] of [
        [undefined, [expect.any(String), 3000]],
        [10_000, [expect.any(String), 3000]],
        [4500, [expect.any(String), 3000]],
        [4499, [expect.any(String), 2999, 'widen']],
        [2499, [expect.any(String), 999, 'widen']],
        [1501, [expect.any(String), 1, 'widen']],
      ] as const) {
        const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
        await expect(settleBestEffort({ settleProjection } as never, spyKysely(() => []).db, cut(remaining))).resolves.toBe('confirmed');
        expect(settleProjection.mock.calls).toEqual([call]);
      }
    });

    it('measured against the configured wait when it is under the cap', async () => {
      const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      await settleBestEffort({ settleProjection } as never, spyKysely(() => []).db, cut(2200, { settleMs: 500 }));
      expect(settleProjection.mock.calls).toEqual([[expect.any(String), 500]]);
      const short = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      await settleBestEffort({ settleProjection: short } as never, spyKysely(() => []).db, cut(1900, { settleMs: 500 }));
      expect(short.mock.calls).toEqual([[expect.any(String), 400, 'widen']]);
    });

    it('a cut the outbox read caused counts too', async () => {
      const g = gatedDb();
      const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      const p = settleBestEffort({ settleProjection } as never, g.db, cut(5000));
      await jest.advanceTimersByTimeAsync(1000); // 4000 left: a 2500 ms wait past the margin
      g.release([]);
      await expect(p).resolves.toBe('confirmed');
      expect(settleProjection.mock.calls).toEqual([[expect.any(String), 2500, 'widen']]);
    });

    it('an explicit purpose wins; without purposeWhenCut a cut wait sends none', async () => {
      const own = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      await settleBestEffort({ settleProjection: own } as never, spyKysely(() => []).db, cut(2499, { purpose: 'widen', purposeWhenCut: undefined }));
      expect(own.mock.calls).toEqual([[expect.any(String), 999, 'widen']]);
      const none = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
      await settleBestEffort({ settleProjection: none } as never, spyKysely(() => []).db, cut(2499, { purposeWhenCut: undefined }));
      expect(none.mock.calls).toEqual([[expect.any(String), 999]]);
    });

    it('no time past the margin: nothing read or asked, pending/budget, as for every settle', async () => {
      const settleProjection = jest.fn();
      const spy = spyKysely(() => []);
      const logger = { warn: jest.fn() };
      await expect(settleBestEffort({ settleProjection } as never, spy.db, { ...cut(1500), logger })).resolves.toBe('pending');
      expect(settleProjection).not.toHaveBeenCalled();
      expect(spy.calls).toEqual([]);
      expect(String(logger.warn.mock.calls[0][0])).toMatch(/^X_SETTLE_PENDING reason=budget remainingMs=1500: /);
    });
  });

  it('switched off (settleMs 0) with a budget → undefined, nothing asked or logged', async () => {
    const settleProjection = jest.fn();
    const spy = spyKysely(() => []);
    const logger = { warn: jest.fn() };
    await expect(settleBestEffort({ settleProjection } as never, spy.db, opts(500, logger, 0))).resolves.toBeUndefined();
    expect(spy.calls).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a hanging platform → pending/budget at exactly remainingMs, one line, nothing logged later', async () => {
    const settleProjection = hanging();
    const logger = { warn: jest.fn() };
    const s = watch(settleBestEffort({ settleProjection } as never, spyKysely(() => []).db, opts(3000, logger)));
    await jest.advanceTimersByTimeAsync(2999);
    expect(settleProjection).toHaveBeenCalledTimes(1);
    expect(s.done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(s).toEqual({ done: true, value: 'pending' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toMatch(
      /^X_SETTLE_PENDING reason=budget remainingMs=0 budgetMs=3000: the thing is created; the settle used the whole budget/,
    );
    expect(String(logger.warn.mock.calls[0][0])).not.toContain('nothing was asked');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0); // the race timer is cleared
  });

  it('a platform answer that lands after the deadline is neither returned nor logged', async () => {
    let answer!: (v: unknown) => void;
    const settleProjection = jest.fn((..._a: unknown[]) => new Promise((r) => (answer = r)));
    const logger = { warn: jest.fn() };
    const p = settleBestEffort({ settleProjection } as never, spyKysely(() => []).db, opts(2500, logger));
    await jest.advanceTimersByTimeAsync(2500);
    await expect(p).resolves.toBe('pending');
    answer({ status: 'pending', reason: 'timeout' });
    await jest.advanceTimersByTimeAsync(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toMatch(/reason=budget/);
  });

  it('a hanging outbox read → pending/budget at exactly remainingMs; when it finishes later, no platform call', async () => {
    const g = gatedDb();
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const logger = { warn: jest.fn() };
    const s = watch(settleBestEffort({ settleProjection } as never, g.db, opts(4000, logger)));
    await jest.advanceTimersByTimeAsync(3999);
    expect(g.reads.count).toBe(1);
    expect(s.done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(s).toEqual({ done: true, value: 'pending' });
    g.release([]);
    await jest.advanceTimersByTimeAsync(0);
    await new Promise((r) => setImmediate(r));
    expect(settleProjection).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('a read that finishes past the deadline but before the timer callback still makes no call', async () => {
    const g = gatedDb();
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const p = settleBestEffort({ settleProjection } as never, g.db, opts(3000));
    // The monotonic clock moves past the deadline without the timer having run (a blocked event loop).
    const realNow = performance.now.bind(performance);
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => realNow() + 5000);
    try {
      g.release([]);
      await new Promise((r) => setImmediate(r));
      expect(settleProjection).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
    await jest.advanceTimersByTimeAsync(3000);
    await expect(p).resolves.toBe('pending');
  });

  it('a read that leaves less than the margin before the deadline makes no call either', async () => {
    const g = gatedDb();
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const p = settleBestEffort({ settleProjection } as never, g.db, opts(3000));
    await jest.advanceTimersByTimeAsync(1600); // 1400 ms left: under the 1500 ms margin
    g.release([]);
    await jest.advanceTimersByTimeAsync(0);
    await new Promise((r) => setImmediate(r));
    expect(settleProjection).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1400);
    await expect(p).resolves.toBe('pending');
  });

  it('a read that finishes in time asks only for the time left (minus the margin)', async () => {
    const g = gatedDb();
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const p = settleBestEffort({ settleProjection } as never, g.db, opts(3000));
    await jest.advanceTimersByTimeAsync(1000);
    g.release([]);
    await expect(p).resolves.toBe('confirmed');
    expect(settleProjection.mock.calls[0]).toEqual([expect.any(String), 500, 'widen']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a read that rejects after losing raises no unhandled rejection and logs nothing more', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const g = gatedDb();
      const logger = { warn: jest.fn() };
      const p = settleBestEffort({ settleProjection: jest.fn() } as never, g.db, opts(2000, logger));
      await jest.advanceTimersByTimeAsync(2000);
      await expect(p).resolves.toBe('pending');
      g.fail(new Error('db down late'));
      await jest.advanceTimersByTimeAsync(0);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a read that fails within the budget answers pending/error, as without a budget', async () => {
    const g = gatedDb();
    const logger = { warn: jest.fn() };
    const p = settleBestEffort({ settleProjection: jest.fn() } as never, g.db, opts(3000, logger));
    g.fail(new Error('db down'));
    await expect(p).resolves.toBe('pending');
    expect(String(logger.warn.mock.calls[0][0])).toMatch(/^X_SETTLE_PENDING reason=error: /);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('no remainingMs: no race timer, the platform asked for the plain cap, a hanging read just waits', async () => {
    const g = gatedDb();
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const s = watch(settleBestEffort({ settleProjection } as never, g.db, opts(undefined)));
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(s.done).toBe(false);
    g.release([]);
    await jest.advanceTimersByTimeAsync(0);
    await new Promise((r) => setImmediate(r));
    expect(s).toEqual({ done: true, value: 'confirmed' });
    expect(settleProjection.mock.calls[0]).toEqual([expect.any(String), 2000, 'widen']);
  });
});
