import { ForbiddenException } from '@nestjs/common';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import { authzCallTimeoutMs, HttpAuthzClient } from '../http-authz.client';
import { PdpPagePermissionRepo } from '../pdp-page-permission.repo';
import { PdpSpaceMemberRepo } from '../pdp-space-member.repo';
import { VIEW_CHECK_PDP_CALLS, viewCheckReserveMs } from './relay-budget';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * `viewCheckReserveMs()` is derived from the create's view check (`validateCanViewWithPermissions`): this pins it to
 * the real check over the real PDP repos and the real client, with only `fetch` faked. Exactly
 * `VIEW_CHECK_PDP_CALLS` platform calls, one after the other, each bounded by `authzCallTimeoutMs()`. If the check
 * gains a call (or runs one in parallel), the reserve is wrong and this goes red.
 */
const USER = { id: 'u1' } as never;
const PAGE = { id: 'p1', spaceId: 's1' } as never;
const SPACE_CHECKS = ['administer', 'edit', 'view'];

type Pending = { url: string; permissions: string[]; answer: (results: boolean[]) => void; signal: AbortSignal };

function harness() {
  const pending: Pending[] = [];
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(((url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { checks: Array<{ permission: string }> };
    return new Promise((resolve, reject) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      pending.push({
        url,
        permissions: body.checks.map((c) => c.permission),
        signal,
        answer: (results) => resolve({ ok: true, status: 200, json: async () => ({ results }) } as Response),
      });
    });
  }) as typeof fetch);
  const authz = new HttpAuthzClient();
  (authz as unknown as { logger: { error: jest.Mock } }).logger = { error: jest.fn() } as never;
  const lineage = spyKysely(() => []);
  const spaceMembers = new PdpSpaceMemberRepo({} as never, {} as never, {} as never, {} as never, authz);
  const pagePermissions = new PdpPagePermissionRepo(lineage.db as never, {} as never, {} as never, authz);
  (pagePermissions as unknown as { logger: { warn: jest.Mock; error: jest.Mock } }).logger = {
    warn: jest.fn(),
    error: jest.fn(),
  };
  const access = new PageAccessService(pagePermissions, new SpaceAbilityFactory(spaceMembers), {} as never);
  return { pending, fetchSpy, lineage, access };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('the view check reserve, pinned to the real view check', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it(`a placed page: ${VIEW_CHECK_PDP_CALLS} check-bulk calls, the second only after the first answered`, async () => {
    const h = harness();
    const done = h.access.validateCanViewWithPermissions(PAGE, USER);
    await flush();
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0].permissions).toEqual(SPACE_CHECKS);
    h.pending[0].answer([false, true, true]);
    await flush();
    expect(h.pending).toHaveLength(2);
    expect(h.pending[1].permissions).toEqual(['view', 'edit', 'locked']);
    h.pending[1].answer([true, true, false]);
    await expect(done).resolves.toEqual({ canEdit: true, hasRestriction: false });
    expect(h.pending.map((p) => new URL(p.url).pathname)).toEqual(Array(VIEW_CHECK_PDP_CALLS).fill('/authz/check-bulk'));
    expect(h.lineage.calls).toEqual([]);
  });

  it(`a page the PDP has not placed: still ${VIEW_CHECK_PDP_CALLS} calls, then the lineage read (the allowance)`, async () => {
    const h = harness();
    const done = h.access.validateCanViewWithPermissions(PAGE, USER);
    await flush();
    h.pending[0].answer([false, true, true]);
    await flush();
    h.pending[1].answer([false, false, false]); // no view, not locked: the fork's own lineage decides
    await expect(done).rejects.toBeInstanceOf(ForbiddenException); // no row: the walk cannot begin, denied
    expect(h.pending).toHaveLength(VIEW_CHECK_PDP_CALLS);
    expect(h.lineage.calls.length).toBeGreaterThan(0);
  });

  it('each call is bounded by authzCallTimeoutMs(): a slow first answer and a hung second end within the PDP part of the reserve', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const h = harness();
    const timeout = authzCallTimeoutMs();
    let settled = false;
    const done = h.access.validateCanViewWithPermissions(PAGE, USER).finally(() => (settled = true));
    done.catch(() => undefined);
    await flush();
    await jest.advanceTimersByTimeAsync(timeout - 1);
    h.pending[0].answer([false, true, true]);
    await flush();
    expect(h.pending).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(timeout - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.pending[1].signal.aborted).toBe(true);
    await expect(done).rejects.toThrow(); // the unknown answer (503), well inside the reserve
    expect(VIEW_CHECK_PDP_CALLS * timeout).toBeLessThan(viewCheckReserveMs());
  });
});
