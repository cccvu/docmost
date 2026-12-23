import { BadRequestException } from '@nestjs/common';
import { RawBuilder, sql } from 'kysely';

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * The guard for a timestamp the service-bridge reads bind to `::timestamptz`.
 */

const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * An ISO-8601 instant Postgres will cast: a full YYYY-MM-DD date (time optional) that is a real calendar date, so a
 * `Date.parse`-lenient value like bare `'2026'` or a rolled-over `'2026-02-30'` is a 400. Unchecked, it would bind to
 * a different instant: postgres.js serializes a `::timestamptz` parameter through `new Date(x)`, so `'2026'` becomes
 * 2026-01-01 and `'2026-02-30'` becomes March 2. The platform's `iso-instant.validator.ts` applies the same rule; it
 * always sends `toISOString()` output.
 */
export function isIsoInstant(s: string): boolean {
  const m = typeof s === 'string' ? ISO_INSTANT_RE.exec(s) : null;
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Year 0000 matches the pattern but Postgres has no year zero.
  if (year < 1) return false;
  // Date.parse rolls an out-of-range day or month over (2026-02-30 is March 2); Postgres refuses it.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  // An out-of-range time of day (25:00).
  return !Number.isNaN(Date.parse(s));
}

/** `value::timestamptz`, refusing (400, naming `field`) a value Postgres would fail to cast. */
export function timestamptz(field: string, value: string): RawBuilder<unknown> {
  if (typeof value !== 'string' || !isIsoInstant(value)) {
    throw new BadRequestException(`${field} must be an ISO-8601 timestamp`);
  }
  return sql`${value}::timestamptz`;
}
