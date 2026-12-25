import { Logger } from '@nestjs/common';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import * as wideningSettle from '../live-access/widening-settle';
import { CreateEffects } from './create-effects';
import { bindCreateEffectsPort, RestrictedCreate, settleOpenCreate, settleRestrictedCreate } from './create-under-parent';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The after-commit effects of a remote page create, bound as `create-under-parent.ts`'s port: the restricted settle
 * (no purpose on its full wait, `widen` on a wait the relay budget cut, nothing asked with no time left), the open
 * settle, and the restricted create's audit row.
 */

const ROW = { id: 'page-new', title: 'Child', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1' };
const created = (propagation?: 'confirmed' | 'pending'): RestrictedCreate => ({
  pageId: ROW.id,
  spaceId: ROW.spaceId,
  workspaceId: ROW.workspaceId,
  creatorId: ROW.creatorId,
  row: ROW,
  propagation,
});

describe('CreateEffects — the port bound for create-under-parent', () => {
  const ENV = process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;
  afterEach(() => {
    bindCreateEffectsPort(undefined);
    jest.restoreAllMocks();
    if (ENV === undefined) delete process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS;
    else process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = ENV;
  });

  const effects = (settle: () => Promise<unknown>, audit?: { log: jest.Mock }) => {
    // `maxCommittedPosition` reads the outbox: an empty one (the zero cursor) is enough here.
    const db = spyKysely(() => []).db;
    const e = new CreateEffects(db as never, { settleProjection: jest.fn(settle) } as never, 'remote', audit as never);
    (e as unknown as { logger: { warn: jest.Mock } }).logger = { warn: jest.fn() };
    return e;
  };
  const warnLines = (e: CreateEffects) =>
    (e as unknown as { logger: { warn: jest.Mock } }).logger.warn.mock.calls.map((c) => String(c[0]));
  /** A restricted settle under `remaining` against a platform that confirms; what it answered and asked. */
  const restricted = async (remaining: number | undefined) => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const e = new CreateEffects(spyKysely(() => []).db as never, { settleProjection } as never, 'remote');
    const verdict = await e.settleRestricted(remaining);
    return { verdict, calls: settleProjection.mock.calls };
  };

  it('binds itself at init: settleRestrictedCreate and settleOpenCreate go through it', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
    const settleProjection = jest.fn(async (..._a: unknown[]) => ({ status: 'confirmed' }));
    const e = new CreateEffects(spyKysely(() => []).db as never, { settleProjection } as never, 'remote');
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(await settleRestrictedCreate()).toBe('pending'); // unbound: nothing can confirm
      expect(await settleOpenCreate()).toBeUndefined(); // unbound: no header, and an error line
      expect(error.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/^OPEN_CREATE_UNWIRED: /));
      expect(settleProjection).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
    e.onModuleInit();
    expect(await settleRestrictedCreate()).toBe('confirmed');
    expect(settleProjection.mock.calls[0]).toHaveLength(2); // the restricted settle: a plain fence, no purpose
    expect(await settleOpenCreate()).toBe('confirmed');
    expect(settleProjection.mock.calls[1]).toEqual([expect.any(String), 2000, 'widen']);
    expect(await settleOpenCreate(2500)).toBe('confirmed'); // a budget reaches the instance too
    // 2500 − the 1500 margin, less the (real-clock) time the outbox read took; the slack is for a loaded runner.
    expect(settleProjection.mock.calls[2]).toEqual([expect.any(String), expect.any(Number), 'widen']);
    expect(settleProjection.mock.calls[2][1]).toBeGreaterThanOrEqual(700);
    expect(settleProjection.mock.calls[2][1]).toBeLessThanOrEqual(1000);
  });

  it('settleRestricted: confirmed only on a platform confirmation; pending on a pending verdict', async () => {
    expect(await effects(async () => ({ status: 'confirmed' })).settleRestricted()).toBe('confirmed');
    expect(await effects(async () => ({ status: 'pending', reason: 'settle-timeout' })).settleRestricted()).toBe('pending');
  });

  it('settleRestricted: a failed platform call → pending and exactly one reason=error line (never throws)', async () => {
    const e = effects(async () => {
      throw new Error('network');
    });
    expect(await e.settleRestricted()).toBe('pending');
    expect(warnLines(e)).toEqual([expect.stringMatching(/^RESTRICTED_CREATE_PENDING reason=error: the restricted page is created; .*network/)]);
  });

  it('settleRestricted: a settle helper that throws anyway → pending, its own one reason=error line', async () => {
    jest.spyOn(wideningSettle, 'settleBestEffort').mockRejectedValue(new Error('helper broke'));
    const e = effects(async () => ({ status: 'confirmed' }));
    expect(await e.settleRestricted(10_000)).toBe('pending');
    expect(warnLines(e)).toEqual(['RESTRICTED_CREATE_PENDING reason=error: helper broke']);
  });

  it.each([undefined, 10_000, 4600])(
    'settleRestricted, an uncut wait (budget %p): the fence cap of 3 s, NO purpose (its pending alarms)',
    async (remaining) => {
      const r = await restricted(remaining);
      expect(r.verdict).toBe('confirmed');
      expect(r.calls).toEqual([[expect.any(String), 3000]]);
    },
  );

  it.each([
    [4000, 2500],
    [2499, 999],
    [1600, 100],
  ])('settleRestricted, a wait the budget %p cut (to ~%p ms): purpose widen, so relay lag neither alarms nor stalls', async (remaining, sent) => {
    const r = await restricted(remaining);
    expect(r.verdict).toBe('confirmed');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toEqual([expect.any(String), expect.any(Number), 'widen']);
    expect(r.calls[0][1]).toBeLessThanOrEqual(sent);
    expect(r.calls[0][1]).toBeGreaterThan(sent - 100);
  });

  it.each([1500, 1500.9, 0, -50])(
    'settleRestricted, a budget of %p (no time past the margin) → pending at once, nothing read or asked, its own reason=budget line',
    async (remaining) => {
      process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
      const settleProjection = jest.fn();
      const spy = spyKysely(() => []);
      const e = new CreateEffects(spy.db as never, { settleProjection } as never, 'remote');
      const warn = jest.fn();
      (e as unknown as { logger: { warn: jest.Mock } }).logger = { warn };
      await expect(e.settleRestricted(remaining)).resolves.toBe('pending');
      expect(settleProjection).not.toHaveBeenCalled();
      expect(spy.calls).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/^RESTRICTED_CREATE_PENDING reason=budget remainingMs=\d+: the restricted page is created; /);
    },
  );

  it('settleRestricted switched off → pending (never undefined), one settle-disabled line, budget or not', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '0';
    for (const remaining of [undefined, 10_000]) {
      const settleProjection = jest.fn();
      const e = new CreateEffects(spyKysely(() => []).db as never, { settleProjection } as never, 'remote');
      const warn = jest.fn();
      (e as unknown as { logger: { warn: jest.Mock } }).logger = { warn };
      await expect(e.settleRestricted(remaining)).resolves.toBe('pending');
      expect(settleProjection).not.toHaveBeenCalled();
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^RESTRICTED_CREATE_PENDING reason=settle-disabled\b/)]);
    }
  });

  it('settleOpen: best effort, capped at 2 s, purpose widen; disabled → undefined; never throws', async () => {
    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '3000';
    const settleProjection = jest.fn(async () => ({ status: 'confirmed' }));
    const db = spyKysely(() => []).db;
    const e = new CreateEffects(db as never, { settleProjection } as never, 'remote');
    expect(await e.settleOpen()).toBe('confirmed');
    expect(settleProjection.mock.calls[0]).toEqual([expect.any(String), 2000, 'widen']);

    expect(await effects(async () => ({ status: 'pending', reason: 'timeout' })).settleOpen()).toBe('pending');
    const failing = effects(async () => {
      throw new Error('network');
    });
    expect(await failing.settleOpen()).toBe('pending');
    expect(warnLines(failing)[0]).toMatch(/^PAGE_CREATE_SETTLE_PENDING reason=error\b/);

    process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS = '0';
    const off = jest.fn();
    expect(await new CreateEffects(db as never, { settleProjection: off } as never, 'remote').settleOpen()).toBeUndefined();
    expect(off).not.toHaveBeenCalled();
  });

  it('audit: ONE page.restricted row, creator as writer, metadata.reason created_in_restricted_section', () => {
    const audit = { log: jest.fn() };
    effects(async () => ({ status: 'confirmed' }), audit).audit(created('confirmed'));
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log.mock.calls[0][0]).toEqual({
      event: 'page.restricted',
      resourceType: 'page',
      resourceId: ROW.id,
      spaceId: ROW.spaceId,
      changes: { before: { restricted: false }, after: { restricted: true } },
      metadata: {
        surface: 'engine',
        operation: 'restricted',
        added: [{ userId: ROW.creatorId, role: 'writer' }],
        changed: [],
        removed: [],
        retainedRole: 'writer',
        reason: 'created_in_restricted_section',
      },
    });
  });

  it('audit: no sink (the collaboration app) or a broken one never throws', async () => {
    expect(() => effects(async () => ({ status: 'confirmed' })).audit(created())).not.toThrow();
    const throwing = { log: jest.fn(() => { throw new Error('sync'); }) };
    expect(() => effects(async () => ({ status: 'confirmed' }), throwing).audit(created())).not.toThrow();
    const rejecting = { log: jest.fn(async () => { throw new Error('async'); }) };
    expect(() => effects(async () => ({ status: 'confirmed' }), rejecting).audit(created())).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });
});
