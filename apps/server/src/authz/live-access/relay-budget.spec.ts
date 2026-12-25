import { ClsServiceManager } from 'nestjs-cls';
import { authzCallTimeoutMs } from '../http-authz.client';
import {
  armRelayDeadline,
  parseRelayBudgetMs,
  RELAY_BUDGET_HEADER,
  RELAY_BUDGET_MAX_MS,
  RELAY_DEADLINE_CLS_KEY,
  relayRemainingMs,
  VIEW_CHECK_LINEAGE_ALLOWANCE_MS,
  VIEW_CHECK_PDP_CALLS,
  viewCheckReserveMs,
} from './relay-budget';

/** The relay budget header: a strict parser (anything doubtful is "no budget"), the per-request deadline, the reserve. */
describe('relay budget', () => {
  it('the header name and the bound', () => {
    expect(RELAY_BUDGET_HEADER).toBe('x-ccc-relay-budget-ms');
    expect(RELAY_BUDGET_MAX_MS).toBe(60000);
  });

  it.each([
    ['1', 1],
    ['7000', 7000],
    ['60000', 60000],
  ])('valid %p → %p', (raw, ms) => {
    expect(parseRelayBudgetMs(raw)).toBe(ms);
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['zero', '0'],
    ['negative', '-5'],
    ['plus sign', '+5'],
    ['too large', '60001'],
    ['far too large', '999999'],
    ['float', '1.5'],
    ['exponent', '1e3'],
    ['hex', '0x10'],
    ['leading zero', '0100'],
    ['inner space', '10 0'],
    ['trailing text', '100ms'],
    ['an array (repeated header)', ['100', '200']],
    ['a number, not a header string', 100],
    ['null', null],
  ])('invalid: %s → undefined', (_name, raw) => {
    expect(parseRelayBudgetMs(raw)).toBeUndefined();
  });

  describe('the per-request deadline (armRelayDeadline / relayRemainingMs)', () => {
    const cls = () => ClsServiceManager.getClsService();
    const reply = (headers: Record<string, unknown>, elapsedTime?: unknown) => ({ request: { headers }, elapsedTime }) as never;
    let now: jest.SpyInstance;
    let clock = 10_000;
    beforeEach(() => {
      clock = 10_000;
      now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    });
    afterEach(() => now.mockRestore());

    it('deadline = now − reply.elapsedTime + budget; remaining = deadline − now − reserve', () =>
      cls().run(() => {
        armRelayDeadline(reply({ [RELAY_BUDGET_HEADER]: '7000' }, 1234.5));
        expect(cls().get(RELAY_DEADLINE_CLS_KEY)).toBe(10_000 - 1234.5 + 7000);
        expect(relayRemainingMs()).toBe(5765.5);
        clock += 1000;
        expect(relayRemainingMs()).toBe(4765.5);
        expect(relayRemainingMs(3250)).toBe(1515.5);
        clock += 10_000;
        expect(relayRemainingMs()).toBe(-5234.5); // spent: zero or below
      }));

    it.each([NaN, Infinity, -1, undefined, 'x'])('elapsedTime %p counts as 0 (the budget starts here)', (elapsed) =>
      cls().run(() => {
        armRelayDeadline(reply({ [RELAY_BUDGET_HEADER]: '3000' }, elapsed));
        expect(relayRemainingMs()).toBe(3000);
      }));

    it.each([
      ['absent', {}],
      ['invalid', { [RELAY_BUDGET_HEADER]: 'abc' }],
      ['repeated', { [RELAY_BUDGET_HEADER]: ['3000'] }],
      ['too large', { [RELAY_BUDGET_HEADER]: '60001' }],
    ])('%s header → nothing armed, remaining undefined', (_n, headers) =>
      cls().run(() => {
        armRelayDeadline(reply(headers, 10));
        expect(cls().get(RELAY_DEADLINE_CLS_KEY)).toBeUndefined();
        expect(relayRemainingMs()).toBeUndefined();
        expect(relayRemainingMs(3250)).toBeUndefined();
      }));

    it('no reply, or no request CLS → nothing armed and nothing thrown', () => {
      expect(() => armRelayDeadline(undefined)).not.toThrow();
      expect(() => armRelayDeadline(reply({ [RELAY_BUDGET_HEADER]: '3000' }, 0))).not.toThrow();
      expect(relayRemainingMs()).toBeUndefined();
      cls().run(() => {
        armRelayDeadline(undefined);
        expect(relayRemainingMs()).toBeUndefined();
      });
    });

    it('one request\'s deadline never reaches another', async () => {
      await Promise.all([
        cls().run(async () => {
          armRelayDeadline(reply({ [RELAY_BUDGET_HEADER]: '5000' }, 0));
          await new Promise((r) => setImmediate(r));
          expect(relayRemainingMs()).toBe(5000);
        }),
        cls().run(async () => {
          await new Promise((r) => setImmediate(r));
          expect(relayRemainingMs()).toBeUndefined();
        }),
      ]);
    });
  });

  describe('the view check reserve', () => {
    const ENV = process.env.PLATFORM_AUTHZ_TIMEOUT_MS;
    afterEach(() => {
      if (ENV === undefined) delete process.env.PLATFORM_AUTHZ_TIMEOUT_MS;
      else process.env.PLATFORM_AUTHZ_TIMEOUT_MS = ENV;
    });

    it('= VIEW_CHECK_PDP_CALLS × the PDP call timeout + the lineage allowance (3250 by default)', () => {
      delete process.env.PLATFORM_AUTHZ_TIMEOUT_MS;
      expect(VIEW_CHECK_PDP_CALLS).toBe(2);
      expect(VIEW_CHECK_LINEAGE_ALLOWANCE_MS).toBe(250);
      expect(authzCallTimeoutMs()).toBe(1500);
      expect(viewCheckReserveMs()).toBe(3250);
      process.env.PLATFORM_AUTHZ_TIMEOUT_MS = '700';
      expect(viewCheckReserveMs()).toBe(1650);
      process.env.PLATFORM_AUTHZ_TIMEOUT_MS = ''; // sanitized: the default, never 0
      expect(viewCheckReserveMs()).toBe(3250);
    });
  });
});
