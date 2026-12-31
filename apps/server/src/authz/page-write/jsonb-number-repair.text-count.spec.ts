// `jsonbTextExponentLength`: the exponent-form number text of a stored jsonb value, counted from jsonb's own text output
// with no jsonpath and no parse. jsonb-number-repair.text-count.pg.spec.ts holds it equal to `jsonbExponentTextSql` on
// real Postgres; these pin the rule, the string handling, depth and linearity without a database.
import { JSONB_EXPONENT_TEXT_MAX, isExponentForm, pgNumberText } from './jsonb-number-budget';
import { NUMBER_SWEEP } from './jsonb-number-budget.testkit';
import { jsonbTextExponentLength } from './jsonb-number-repair';

/** The plain decimal Postgres stores for JavaScript's text of `n` (what `numeric` keeps of `1.5e-7`: `0.00000015`). */
const plainDecimal = (n: number): string => {
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-])(\d+)$/.exec(String(n));
  if (!m) return String(n);
  const digits = m[2] + (m[3] ?? '');
  const e = Number(m[5]);
  if (m[4] === '+') return m[1] + digits + '0'.repeat(e + 1 - digits.length);
  return `${m[1]}0.${'0'.repeat(e - 1)}${digits}`;
};

describe('jsonbTextExponentLength', () => {
  it.each([
    ['1000000000000000000000', 22], // 1e21: 22 integer digits
    ['-1000000000000000000000', 23],
    ['1000000000000000000000.50', 25], // the whole token, trailing zero included
    ['999999999999999999999', 0], // 21 digits
    ['999999999999999999999.999999', 0],
    ['0.0000001', 9], // 1e-7: six leading fraction zeros
    ['-0.00000010', 11],
    ['0.000000999', 11],
    ['0.000001', 0], // 1e-6 itself
    ['0.0000010000', 0],
    ['0.00000000', 0], // zero, whatever its scale
    ['0', 0],
    ['-0.5', 0],
    ['1.0000001', 0],
    ['12.0000000001', 0],
    ['1' + '0'.repeat(400), 401],
  ])('a root scalar %s counts %i', (text, len) => {
    expect(jsonbTextExponentLength(text)).toBe(len);
  });

  it('sums every number of a nested value and skips keys and strings, escapes included', () => {
    const big = '1' + '0'.repeat(21);
    const text =
      `{"a": [${big}, {"b": -0.0000001}], "${big}": 1, "s": "${big} 0.0000001", ` +
      `"esc": "x\\"${big}\\\\", "t": ${big}, "q": "\\\\\\"", "n": [true, false, null, 12.5]}`;
    expect(jsonbTextExponentLength(text)).toBe(22 + 10 + 22);
    expect(jsonbTextExponentLength('"a\\\\"')).toBe(0); // a string ending in an escaped backslash closes
    expect(jsonbTextExponentLength(`["\\\\", ${big}]`)).toBe(22);
    expect(jsonbTextExponentLength(`["\\"", ${big}]`)).toBe(22);
  });

  it('equals pgNumberText for every double of the sweep, written as Postgres stores it', () => {
    const wrong = NUMBER_SWEEP.filter((n) => Number.isFinite(n)).filter((n) => {
      const text = plainDecimal(n);
      return jsonbTextExponentLength(text) !== pgNumberText(n) || jsonbTextExponentLength(`[${text}]`) !== pgNumberText(n);
    });
    expect(wrong).toEqual([]);
    expect(NUMBER_SWEEP.filter(isExponentForm).length).toBeGreaterThan(2000);
  });

  it('counts at any depth (no recursion), where the jsonpath and JSON.stringify give up', () => {
    const nest = (depth: number, inner: string) => '['.repeat(depth) + inner + ']'.repeat(depth);
    const big = '1' + '0'.repeat(308);
    expect(jsonbTextExponentLength(nest(200_000, `${big}, "${big}", 0.0000001`))).toBe(309 + 9);
    expect(jsonbTextExponentLength(nest(200_000, '"1e308", 1, 0.000001'))).toBe(0);
    const over = nest(20_000, Array(213).fill(big).join(', '));
    expect(jsonbTextExponentLength(over)).toBeGreaterThan(JSONB_EXPONENT_TEXT_MAX);
  });

  it.each([
    ['1e21'],
    ['1E+5'],
    ['1.'],
    ['-'],
    ['1.2.3'],
    ['[1-2]'],
    ['"unterminated'],
    ['["a\\"]'],
  ])('text that is not jsonb output (%s) counts as Infinity, so the caller fails closed', (text) => {
    expect(jsonbTextExponentLength(text)).toBe(Infinity);
  });

  it('is linear: character reads and searches stay within a small multiple of the length on adversarial text', () => {
    const count = (s: string) => {
      let ops = 0;
      const counted = {
        length: s.length,
        charCodeAt: (i: number) => (ops++, s.charCodeAt(i)),
        indexOf: (needle: string, from?: number) => (ops++, s.indexOf(needle, from)),
      } as unknown as string;
      return { result: jsonbTextExponentLength(counted), ops, n: s.length };
    };
    const n = 200_000;
    const cases = [
      `["${'\\\\'.repeat(n / 2)}"]`, // one long run of escaped backslashes
      `["${'\\"'.repeat(n / 2)}"]`, // escaped quotes, each found and rejected
      `[${Array(n / 8).fill('"\\\\"').join(',')}]`, // many short strings ending in an escaped backslash
      `[${'1'.repeat(n)}]`,
      `[${Array(n / 4).fill('0.0').join(',')}]`,
      '['.repeat(n) + ']'.repeat(n),
    ];
    for (const s of cases) {
      const { result, ops, n: len } = count(s);
      expect(Number.isFinite(result)).toBe(true);
      expect({ len, ops: ops <= 3 * len + 10 }).toEqual({ len, ops: true });
    }
  });
});
