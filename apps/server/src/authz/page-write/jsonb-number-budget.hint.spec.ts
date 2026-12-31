// The number budget's fast path: `mayHoldExponentNumber` must never miss an exponent-form number in a
// `JSON.stringify` output (a miss stores an over-budget value as written), and should not fire on ordinary ids.
import { Logger } from '@nestjs/common';
import {
  JSONB_EXPONENT_TEXT_MAX,
  exponentNumberText,
  isExponentForm,
  mayHoldExponentNumber,
  pgNumberText,
  storableJsonbText,
  stringifyWithoutExponentNumbers,
} from './jsonb-number-budget';
import { NUMBER_SWEEP } from './jsonb-number-budget.testkit';

/** A seeded generator, so a failure reproduces. */
const rng = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};
const hex = (r: () => number, n: number) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');
const uuidV4 = (r: () => number) =>
  `${hex(r, 8)}-${hex(r, 4)}-4${hex(r, 3)}-${'89ab'[Math.floor(r() * 4)]}${hex(r, 3)}-${hex(r, 12)}`;

/** The exact total, with no fast path: every number `JSON.stringify` writes, counted. */
const exactCount = (value: unknown): number => {
  let total = 0;
  JSON.stringify(value, (_k, v: unknown) => {
    if (typeof v === 'number') total += pgNumberText(v);
    return v;
  });
  return total;
};

describe('mayHoldExponentNumber: the anchored fast path', () => {
  it('never fires on 10,000 UUIDs, as values, keys, arrays or attributes (the unanchored hint did)', () => {
    const r = rng(1697);
    const ids = Array.from({ length: 10_000 }, () => uuidV4(r));
    const unanchored = /\de[+-]\d/;
    expect(ids.filter((id) => unanchored.test(id)).length).toBeGreaterThan(50); // the case this fixes is real
    expect(mayHoldExponentNumber(JSON.stringify(ids))).toBe(false);
    expect(mayHoldExponentNumber(JSON.stringify(Object.fromEntries(ids.map((id) => [id, id]))))).toBe(false);
    const doc = { type: 'doc', content: ids.map((id) => ({ type: 'mention', attrs: { id, entityId: id, n: 12.5 } })) };
    expect(mayHoldExponentNumber(JSON.stringify(doc))).toBe(false);
    expect(ids.filter((id) => mayHoldExponentNumber(JSON.stringify(id)))).toEqual([]);
  });

  it('fires for every exponent-form double of the sweep, at every position JSON.stringify puts a number', () => {
    const exp = NUMBER_SWEEP.filter(isExponentForm);
    expect(exp.length).toBeGreaterThan(2000);
    const positions = (n: number): unknown[] => [n, [n], [1, n], [[n]], { a: n }, { a: [n] }, { a: 1, b: n }, [{ a: [1, { b: n }] }]];
    const misses: string[] = [];
    for (const n of exp) for (const v of positions(n)) if (!mayHoldExponentNumber(JSON.stringify(v))) misses.push(JSON.stringify(v));
    expect(misses).toEqual([]);
  });

  it('does not fire on plain-notation numbers or exponent-like text that is not at a number position', () => {
    for (const v of [
      [1e20, 0.000001, 123.456, -1, 0],
      { s: '1e+21', t: 'x1e+21', u: 'a5e-4b' },
      ['9e-1x'],
    ]) {
      expect(mayHoldExponentNumber(JSON.stringify(v))).toBe(false);
    }
    expect(mayHoldExponentNumber(JSON.stringify({ s: 'a,1e+5' }))).toBe(true); // a string can fire it: only the exact pass runs
  });
});

describe('exponentNumberText and storableJsonbText equal the exact count over a generated corpus', () => {
  const r = rng(1493);
  const num = (): number => {
    const pick = r();
    if (pick < 0.2) return Math.round(r() * 1e6) / 100;
    if (pick < 0.25) return 0;
    const n = (1 + r() * 9) * 10 ** (Math.floor(r() * 640) - 323);
    const v = Number.isFinite(n) ? n : 1e308;
    return r() < 0.5 ? -v : v;
  };
  const str = (): string => [',1e+5', 'x1e+21', ':5e-324', '[1e308', uuidV4(r), 'plain', '"quoted",9e+9'][Math.floor(r() * 7)];
  const value = (depth: number): unknown => {
    const pick = r();
    if (depth > 5 || pick < 0.4) return [num, str, () => null, () => true, num][Math.floor(r() * 5)]();
    if (pick < 0.7) return Array.from({ length: Math.floor(r() * 6) }, () => value(depth + 1));
    return Object.fromEntries(Array.from({ length: Math.floor(r() * 6) }, (_, i) => [i % 2 ? str() : `k${i}`, value(depth + 1)]));
  };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('2,000 values (numbers first, nested, negative, in arrays, next to strings holding exponent text)', () => {
    const corpus: unknown[] = [1e21, -5e-324, [1e308], { a: -1e-7 }, '1e+21', [',1e+5', 1e21]];
    for (let i = 0; i < 2000; i++) corpus.push(value(0));
    corpus.push(Array(300).fill(1e308)); // over the budget
    let withNumbers = 0;
    for (const v of corpus) {
      const exact = exactCount(v);
      if (exact > 0) withNumbers++;
      expect({ v, n: exponentNumberText(v) }).toEqual({ v, n: exact });
      const text = JSON.stringify(v);
      expect(mayHoldExponentNumber(text) || exact === 0).toBe(true);
      expect(storableJsonbText(v)).toBe(exact > JSONB_EXPONENT_TEXT_MAX ? stringifyWithoutExponentNumbers(v) : text);
    }
    expect(withNumbers).toBeGreaterThan(500);
  });
});
