import { parseRelayBudgetMs, RELAY_BUDGET_HEADER, RELAY_BUDGET_MAX_MS, remainingRelayBudgetMs } from './relay-budget';

/** The relay budget header: a strict parser (anything doubtful is "no budget"), and what is left of it. */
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

  it('remaining = budget − elapsed; spent may go to zero or below', () => {
    expect(remainingRelayBudgetMs('7000', 1234.5)).toBe(5765.5);
    expect(remainingRelayBudgetMs('3000', 3000)).toBe(0);
    expect(remainingRelayBudgetMs('3000', 3500)).toBe(-500);
  });

  it('no or an invalid header → undefined, whatever the elapsed time', () => {
    expect(remainingRelayBudgetMs(undefined, 10)).toBeUndefined();
    expect(remainingRelayBudgetMs('abc', 10)).toBeUndefined();
    expect(remainingRelayBudgetMs(['3000'], 10)).toBeUndefined();
  });

  it('a non-finite or negative elapsed time counts as 0', () => {
    for (const elapsed of [NaN, Infinity, -1]) expect(remainingRelayBudgetMs('3000', elapsed)).toBe(3000);
  });
});
