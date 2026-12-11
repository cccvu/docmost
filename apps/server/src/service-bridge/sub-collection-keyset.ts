import { RawBuilder, sql } from 'kysely';
import type { SubCollectionPage } from './dto/sub-collection-page.dto';
import { timestamptz } from './iso-instant';

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * The keyset of the opt-in sub-collection pages (space members, page ACL grants, page attachments, group members).
 */

const SQL_ALIAS = /^[a-z_][a-z0-9_]*$/;

/**
 * The SQL fragments of an opt-in sub-collection page over a table's `(created_at, id)`, walked ascending. Paged: a
 * millisecond-truncated, id-tiebroken keyset bound (when `before` is set), the matching order and `limit + 1` (so
 * the caller can detect hasMore). Unpaged: every row, ordered `created_at, id`. `alias`, the caller's table alias
 * (a lower-case SQL identifier), qualifies the columns.
 */
export function subCollectionKeyset(
  page: SubCollectionPage | undefined,
  alias?: string,
): { cond: RawBuilder<unknown> | null; order: RawBuilder<unknown>; limit: RawBuilder<unknown> } {
  if (alias !== undefined && !SQL_ALIAS.test(alias)) throw new Error(`not a table alias: ${JSON.stringify(alias)}`);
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
