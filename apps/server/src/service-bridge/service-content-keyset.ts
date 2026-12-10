import { BadRequestException } from '@nestjs/common';
import { RawBuilder, sql } from 'kysely';
import type { SubCollectionPage } from './dto/sub-collection-page.dto';

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * Keyset and timestamp helpers shared by the service-bridge reads (content lists, space members, page ACL grants,
 * page attachments).
 */

/**
 * A strict-enough ISO-8601 instant guard for a value bound to `::timestamptz`: requires a full YYYY-MM-DD date
 * (time optional), so a `Date.parse`-lenient-but-Postgres-invalid value like bare `'2026'` is rejected (a 400)
 * instead of 500-ing at the cast. The platform always sends `Date.prototype.toISOString()` output, which passes.
 */
export function isIsoInstant(s: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s) &&
    !Number.isNaN(Date.parse(s))
  );
}

/** `value::timestamptz`, refusing (400, naming `field`) a value Postgres would fail to cast. */
export function timestamptz(field: string, value: string): RawBuilder<unknown> {
  if (typeof value !== 'string' || !isIsoInstant(value)) {
    throw new BadRequestException(`${field} must be an ISO-8601 timestamp`);
  }
  return sql`${value}::timestamptz`;
}

/**
 * The SQL fragments of an opt-in sub-collection page over a table's `(created_at, id)`, walked ascending. Paged: a
 * millisecond-truncated, id-tiebroken keyset bound (when `before` is set), the matching order and `limit + 1` (so
 * the caller can detect hasMore). Unpaged: every row, ordered `created_at, id`. `alias` qualifies the columns.
 */
export function subCollectionKeyset(
  page: SubCollectionPage | undefined,
  alias?: 'pp' | 'gu',
): { cond: RawBuilder<unknown> | null; order: RawBuilder<unknown>; limit: RawBuilder<unknown> } {
  const createdAt = sql.raw(alias ? `${alias}.created_at` : 'created_at');
  const id = sql.raw(alias ? `${alias}.id` : 'id');
  if (page?.limit === undefined) {
    return { cond: null, order: sql`order by ${createdAt} asc, ${id}::text asc`, limit: sql`` };
  }
  const cond = page.before
    ? sql`(date_trunc('milliseconds', ${createdAt}), ${id}::text) > (${timestamptz('beforeCreatedAt', page.before.createdAt)}, ${page.before.id}::text)`
    : null;
  return {
    cond,
    order: sql`order by date_trunc('milliseconds', ${createdAt}) asc, ${id}::text asc`,
    limit: sql`limit ${page.limit + 1}`,
  };
}
