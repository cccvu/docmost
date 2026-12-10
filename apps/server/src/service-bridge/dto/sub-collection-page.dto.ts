import { BadRequestException } from '@nestjs/common';
import { isIsoInstant } from '../service-content-keyset';

// Re-exported for importers outside the content reads (the search candidate filters).
export { isIsoInstant };

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * Opt-in keyset paging for the sub-collection reads (space members, page ACL grants, page attachments, group
 * members): a client opts into paging by sending `limit` (+ optionally a `before` cursor); without `limit` the read
 * is unpaged (returns all). The bound is `{ createdAt, id }` walked ascending (`subCollectionKeyset`).
 */
export const SUB_COLLECTION_MAX_LIMIT = 200;

export interface SubCollectionPage {
  limit?: number;
  before?: { createdAt: string; id: string };
}

/**
 * Parse the `{ limit, beforeCreatedAt, beforeId }` query triple into a SubCollectionPage. Undefined `limit`
 * → unpaged (return all). A malformed limit, a half-supplied cursor, a cursor without a limit, or a
 * non-parseable timestamp is a 400 (never a 500 at the SQL cast).
 */
export function parseSubCollectionQuery(
  rawLimit?: string,
  beforeCreatedAt?: string,
  beforeId?: string,
): SubCollectionPage {
  const page: SubCollectionPage = {};
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > SUB_COLLECTION_MAX_LIMIT) {
      throw new BadRequestException(`limit must be an integer in [1, ${SUB_COLLECTION_MAX_LIMIT}]`);
    }
    page.limit = n;
  }
  const hasCreatedAt = beforeCreatedAt !== undefined && beforeCreatedAt !== '';
  const hasId = beforeId !== undefined && beforeId !== '';
  if (hasCreatedAt !== hasId) {
    throw new BadRequestException('beforeCreatedAt and beforeId must be supplied together');
  }
  if (hasCreatedAt && hasId) {
    if (page.limit === undefined) {
      throw new BadRequestException('a cursor (beforeCreatedAt/beforeId) requires limit');
    }
    if (!isIsoInstant(beforeCreatedAt as string)) {
      throw new BadRequestException('beforeCreatedAt must be an ISO-8601 timestamp');
    }
    page.before = { createdAt: beforeCreatedAt as string, id: beforeId as string };
  }
  return page;
}
