import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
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
