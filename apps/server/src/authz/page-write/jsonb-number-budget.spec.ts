// #1493: the jsonb number budget. Postgres writes a stored jsonb number back in full decimal, so an exponent-form
// double (|n| ≥ 1e21 or 0 < |n| < 1e-6) expands on every read. These pin the length rule, the counter and the driver's
// jsonb serializer; jsonb-number-budget.pg.spec.ts pins the same lengths against real Postgres.
import { Logger } from '@nestjs/common';
import {
  JSONB_EXPONENT_TEXT_MAX,
  STORABLE_JSONB_TYPES,
  exponentNumberText,
  isExponentForm,
  isOverJsonbNumberBudget,
  pgNumberText,
  storableJsonbText,
  stringifyWithoutExponentNumbers,
} from './jsonb-number-budget';
import { NUMBER_SWEEP, neighbours } from './jsonb-number-budget.testkit';

describe('pgNumberText (#1493)', () => {
  it.each([
    [1e21, 22],
    [-1e21, 23],
    [1.5e21, 22],
    [6.02e23, 24],
    [1e308, 309],
    [-1e308, 310],
    [Number.MAX_VALUE, 309],
    [1e-7, 9], // 0.0000001
    [1.5e-7, 10], // 0.00000015
    [-1.5e-7, 11],
    [5e-324, 326],
    [Number.MIN_VALUE, 326],
    [neighbours(1e-6)[0], 24], // 9.999999999999999e-7: 0. + 6 zeros + 16 digits
  ])('%p reads back as %i characters', (n, len) => {
    expect(pgNumberText(n)).toBe(len);
  });

  it.each([0, -0, 1, -1, 1e20, 999999999999999900000, 1e-6, 0.000001, 123.456, NaN, Infinity, -Infinity])(
    'a plain-notation or non-finite number counts 0 (%p)',
    (n) => {
      expect(pgNumberText(n)).toBe(0);
    },
  );
});

describe('isExponentForm (#1493)', () => {
  it('is exactly "JavaScript writes it with an exponent", over the whole sweep', () => {
    expect(NUMBER_SWEEP.length).toBeGreaterThan(6000);
    const wrong = NUMBER_SWEEP.filter((n) => isExponentForm(n) !== String(n).includes('e'));
    expect(wrong).toEqual([]);
  });

  it('flips exactly at 1e21 and 1e-6', () => {
    const [below21, above21] = neighbours(1e21);
    expect([isExponentForm(below21), isExponentForm(1e21), isExponentForm(above21)]).toEqual([false, true, true]);
    const [below6, above6] = neighbours(1e-6);
    expect([isExponentForm(below6), isExponentForm(1e-6), isExponentForm(above6)]).toEqual([true, false, false]);
  });

  it.each([0, -0, NaN, Infinity, -Infinity])('%p is not exponent form', (n) => {
    expect(isExponentForm(n)).toBe(false);
  });

  it('pgNumberText is non-zero exactly for exponent-form numbers', () => {
    expect(NUMBER_SWEEP.filter((n) => (pgNumberText(n) > 0) !== isExponentForm(n))).toEqual([]);
  });
});

describe('exponentNumberText (#1493)', () => {
  it('counts nested numbers and what toJSON returns, as JSON.stringify writes it', () => {
    const value = {
      a: [1e21, { b: -1e-7, c: [[1e308]] }],
      d: { toJSON: () => [1e300] },
      e: 42,
    };
    expect(exponentNumberText(value)).toBe(22 + 10 + 309 + 301);
  });

  it('does not count a string that holds "1e+21" (the fast path matches it, the exact pass counts 0)', () => {
    expect(exponentNumberText({ s: '1e+21', t: 'data:image/png;base64,AA9e+1AA7e-9' })).toBe(0);
    expect(exponentNumberText(['1e+21', 1e21])).toBe(22);
  });

  it('counts nothing for plain numbers, undefined, a function, or what JSON.stringify drops', () => {
    expect(exponentNumberText({ a: 1, b: 1e20, c: 0.000001 })).toBe(0);
    expect(exponentNumberText(undefined)).toBe(0);
    expect(exponentNumberText({ f: () => 1e300, u: undefined })).toBe(0);
    expect(exponentNumberText([NaN, Infinity])).toBe(0);
  });

  it('isOverJsonbNumberBudget: the budget is inclusive', () => {
    // 212 × 1e308 (309 each) + 1e27 (28) = 65536 exactly
    const atBudget = [...new Array(212).fill(1e308), 1e27];
    expect(exponentNumberText(atBudget)).toBe(JSONB_EXPONENT_TEXT_MAX);
    expect(isOverJsonbNumberBudget(atBudget)).toBe(false);
    expect(isOverJsonbNumberBudget([...new Array(212).fill(1e308), 1e28])).toBe(true);
  });
});

describe('storableJsonbText: the driver’s jsonb serializer (#1493)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it.each([
    ['a page with legitimate scientific numbers', { type: 'doc', attrs: { n: 6.02e23, m: 1e-7, w: 120.5 } }],
    ['strings that look like exponents', { s: '1e+21', img: 'data:image/png;base64,QU9e+1AA7e-9' }],
    ['exactly at the budget', [...new Array(212).fill(1e308), 1e27]],
    ['a primitive', 1.5e300],
    ['null', null],
    ['a Date (toJSON)', { at: new Date(0) }],
  ])('under the budget it is JSON.stringify, byte for byte: %s', (_n, value) => {
    expect(storableJsonbText(value)).toBe(JSON.stringify(value));
    expect(warn).not.toHaveBeenCalled();
  });

  it('undefined stays undefined', () => {
    expect(storableJsonbText(undefined)).toBeUndefined();
  });

  it('over the budget only the exponent-form numbers become null; strings and plain numbers are kept', () => {
    const value = { a: new Array(300).fill(1e308), keep: [1.5, 120, '1e+21', 6.02e23], nested: { tiny: 5e-324 } };
    const out = JSON.parse(storableJsonbText(value) as string);
    expect(out).toEqual({ a: new Array(300).fill(null), keep: [1.5, 120, '1e+21', null], nested: { tiny: null } });
    expect(storableJsonbText(value)).toBe(stringifyWithoutExponentNumbers(value));
  });

  it('over the budget it warns once with the count only, never the content', () => {
    const value = { secret: 'do-not-log', a: [...new Array(212).fill(1e308), 1e28] };
    storableJsonbText(value);
    expect(warn).toHaveBeenCalledTimes(1);
    const [line] = warn.mock.calls[0];
    expect(line).toBe(`JSONB_EXPONENT_NUMBERS_NULLED chars=${JSONB_EXPONENT_TEXT_MAX + 1}`);
  });

  it('a BigInt still throws, as JSON.stringify does (under the budget and over it)', () => {
    expect(() => storableJsonbText({ a: 1n })).toThrow(TypeError);
    expect(() => storableJsonbText({ a: 1n, b: new Array(300).fill(1e308) })).toThrow(TypeError);
  });

  it('is registered as a parameter serializer only: jsonb (3802) out, no result parser', () => {
    expect(STORABLE_JSONB_TYPES.cccJsonb.to).toBe(3802);
    expect(STORABLE_JSONB_TYPES.cccJsonb.from).toEqual([]);
    expect(STORABLE_JSONB_TYPES.cccJsonb.serialize).toBe(storableJsonbText);
  });
});
