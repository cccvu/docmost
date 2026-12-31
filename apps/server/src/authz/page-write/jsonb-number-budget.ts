/**
 * CCC integration — NOT upstream Docmost code (#1493).
 *
 * Bound how much text the numbers in one stored jsonb value expand to. Postgres stores a jsonb number as `numeric` and
 * writes it back in full decimal: compact on the way in, expanded on every read. JSON numbers reach the database as
 * doubles, and a double that JavaScript writes with an exponent (|n| ≥ 1e21, or 0 < |n| < 1e-6) is read back in full:
 * `1e308` (5 characters) reads back as 309, `5e-324` as 326. A plain-notation double reads back byte-identical.
 *
 * The rule is a per-value budget: the Postgres text of the exponent-form numbers in one stored jsonb value totals at
 * most `JSONB_EXPONENT_TEXT_MAX` characters. Under it the value is stored exactly as written; over it, a write that has
 * a caller is refused before it applies (`content_too_complex`), and a write that has none stores every exponent-form
 * number of that value as `null` (`storableJsonbText`, the database driver's jsonb serializer). Honest content holds
 * JSON numbers only in node attributes, far below the budget.
 *
 * `JSONB_EXPONENT_PATH` and `JSONB_EXPONENT_TEXT_MAX` are the SQL twin of this rule (the legacy repair and the
 * read-only prod count): keep both string literals; an ops parity test reads them from this file.
 */
import { Logger } from '@nestjs/common';

/** The most characters the exponent-form numbers of one stored jsonb value may expand to. */
export const JSONB_EXPONENT_TEXT_MAX = 65536;

/**
 * Every exponent-form number of a jsonb value, as a jsonpath. `strict` matters: in lax mode `.**` reaches an array's
 * elements twice and the sum doubles.
 */
export const JSONB_EXPONENT_PATH =
  'strict $.** ? (@.type() == "number" && (@ >= 1e21 || @ <= -1e21 || (@ != 0 && @ > -0.000001 && @ < 0.000001)))';

/** SQL: the total Postgres text length of the exponent-form numbers in jsonb column `column`. */
export function jsonbExponentTextSql(column: string): string {
  return `(SELECT coalesce(sum(length(v::text)), 0) FROM jsonb_path_query(${column}, '${JSONB_EXPONENT_PATH}') AS v)`;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MINUS = 0x2d;
const DOT = 0x2e;
const ZERO = 0x30;
const isDigit = (c: number): boolean => c >= ZERO && c <= 0x39;
/** A character that may not follow a plain-decimal number in jsonb text (`e`, `E`, `+`, `-`, `.`). */
const notPlainAfter = (c: number): boolean => c === 0x65 || c === 0x45 || c === 0x2b || c === MINUS || c === DOT;

/**
 * The total length of the exponent-form numbers in `text`, jsonb's own text output (`content::text`): what
 * `jsonbExponentTextSql` sums, counted with no jsonpath and no parse, so at any depth. jsonb writes a number in plain
 * decimal with no leading zero, so a number is exponent-form when its integer part has at least 22 digits
 * (|n| ≥ 1e21), or it is `0.` and at least six zeros followed by a non-zero digit (0 < |n| < 1e-6); its whole token
 * counts, sign and trailing zeros included. Strings (keys too) are skipped, escapes included. One pass, linear in the
 * length. Text that is not jsonb output (an unterminated string, a number not in plain decimal) counts as Infinity, so
 * a caller comparing it with the budget fails closed.
 */
export function jsonbTextExponentLength(text: string): number {
  const n = text.length;
  let total = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      let from = i + 1;
      for (;;) {
        const q = text.indexOf('"', from);
        if (q < 0) return Infinity;
        let b = q - 1;
        while (b > i && text.charCodeAt(b) === BACKSLASH) b--;
        from = q + 1;
        if ((q - 1 - b) % 2 === 0) break; // an even run of backslashes: this quote closes the string
      }
      i = from;
    } else if (c === MINUS || isDigit(c)) {
      const start = i;
      if (c === MINUS) i++;
      const intStart = i;
      while (i < n && isDigit(text.charCodeAt(i))) i++;
      const intDigits = i - intStart;
      if (intDigits === 0) return Infinity;
      let fractionZeros = 0;
      let fractionNonZero = false;
      if (i < n && text.charCodeAt(i) === DOT) {
        i++;
        const fractionStart = i;
        while (i < n && text.charCodeAt(i) === ZERO) i++;
        fractionZeros = i - fractionStart;
        while (i < n && isDigit(text.charCodeAt(i))) {
          fractionNonZero = true;
          i++;
        }
        if (i === fractionStart) return Infinity;
      }
      if (i < n && notPlainAfter(text.charCodeAt(i))) return Infinity;
      const zeroInteger = intDigits === 1 && text.charCodeAt(intStart) === ZERO;
      if (intDigits >= 22 || (zeroInteger && fractionNonZero && fractionZeros >= 6)) total += i - start;
    } else {
      i++;
    }
  }
  return total;
}

/** SQL: true when jsonb column `column` is over the budget. `@?` stops at the first match, so a clean row is cheap. */
export function jsonbOverBudgetSql(column: string): string {
  return `(${column} @? '${JSONB_EXPONENT_PATH}' AND ${jsonbExponentTextSql(column)} > ${JSONB_EXPONENT_TEXT_MAX})`;
}

/** True when JavaScript writes the number `n` with an exponent: finite, nonzero, and |n| ≥ 1e21 or |n| < 1e-6. */
export function isExponentForm(n: number): boolean {
  if (!Number.isFinite(n) || n === 0) return false;
  const a = Math.abs(n);
  return a >= 1e21 || a < 1e-6;
}

const EXPONENT_FORM = /^(-?)\d(?:\.(\d+))?e([+-])(\d+)$/;

/**
 * The exact length of the text Postgres writes for the double `n` once stored in jsonb; 0 for a number JavaScript
 * writes in plain notation (it reads back byte-identical). `d.ddd e+N` → N+1 digits; `d.ddd e-N` with k mantissa
 * digits → `0.` + N-1 zeros + k digits; plus 1 for a sign.
 */
export function pgNumberText(n: number): number {
  if (!isExponentForm(n)) return 0;
  const m = EXPONENT_FORM.exec(String(n));
  if (!m) return 0; // unreachable: every exponent-form double matches
  const sign = m[1] ? 1 : 0;
  const exponent = Number(m[4]);
  if (m[3] === '+') return exponent + 1 + sign;
  const mantissaDigits = 1 + (m[2]?.length ?? 0);
  return exponent + mantissaDigits + 1 + sign;
}

/**
 * Every exponent-form number in a `JSON.stringify` output (no indent) starts the text or follows `[`, `:` or `,`, and
 * reads `-?d(.ddd)?e±d`. A string can match too (`",1e+5"`), which only costs the exact pass below; a UUID or other hex
 * id cannot, since its digits follow a quote, a hex digit or `-`. No match means no exponent-form number.
 */
const EXPONENT_HINT = /(?:^|[[:,])-?\d(?:\.\d+)?e[+-]\d/;

/**
 * True when `text`, the output of `JSON.stringify` with no indent, may hold an exponent-form number; false proves it
 * holds none. Indented or other JSON text can hide one from it.
 */
export function mayHoldExponentNumber(text: string): boolean {
  return EXPONENT_HINT.test(text);
}

function countExponentText(value: unknown): number {
  let total = 0;
  JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'number') total += pgNumberText(v);
    return v;
  });
  return total;
}

/**
 * The total Postgres text length of the exponent-form numbers in what `JSON.stringify(value)` writes (so after every
 * `toJSON`), which is what a jsonb column receives. A boxed `Number` is not counted: nothing stores one.
 */
export function exponentNumberText(value: unknown): number {
  const text = JSON.stringify(value);
  if (text === undefined || !mayHoldExponentNumber(text)) return 0;
  return countExponentText(value);
}

/** True when `value` would be over the budget once stored in jsonb. */
export function isOverJsonbNumberBudget(value: unknown): boolean {
  return exponentNumberText(value) > JSONB_EXPONENT_TEXT_MAX;
}

/** `JSON.stringify(value)` with every exponent-form number written as `null`, whatever the total. */
export function stringifyWithoutExponentNumbers(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'number' && isExponentForm(v) ? null : v));
}

const logger = new Logger('JsonbNumberBudget');

/**
 * The text the database driver sends for a jsonb parameter: exactly `JSON.stringify(value)` under the budget (BigInt
 * still throws, `undefined` stays `undefined`); over it, the same with every exponent-form number written as `null`,
 * and one warning that carries only the count.
 */
export function storableJsonbText(value: unknown): string | undefined {
  const text = JSON.stringify(value);
  if (text === undefined || !mayHoldExponentNumber(text)) return text;
  const chars = countExponentText(value);
  if (chars <= JSONB_EXPONENT_TEXT_MAX) return text;
  logger.warn(`JSONB_EXPONENT_NUMBERS_NULLED chars=${chars}`);
  return stringifyWithoutExponentNumbers(value);
}

const JSONB_OID = 3802;

/**
 * postgres.js `types` entry that replaces the jsonb parameter serializer. `from` is empty so no result parser is
 * registered (jsonb results keep the driver's default parse); `parse` exists only for the driver's type signature.
 */
export const STORABLE_JSONB_TYPES = {
  cccJsonb: {
    to: JSONB_OID,
    from: [] as number[],
    serialize: storableJsonbText,
    parse: (raw: string): unknown => JSON.parse(raw),
  },
};
