import { User } from '@docmost/db/types/entity.types';
import { AuthzSubject, HttpAuthzClient } from '../http-authz.client';

/**
 * CCC authorization integration — NOT upstream Docmost code (#636 W6, #661, #618, #670).
 *
 * The PDP side of the remote page-removal routines: the all-or-nothing bulk decision (the settle fence is
 * `live-access/settle.ts`).
 */

/** The platform's `/authz/check-bulk` caps `checks` at @ArrayMaxSize(256); larger sets are decided in chunks. */
export const DECIDE_CHUNK = 256;

export type Decision = 'allowed' | 'denied' | 'unavailable';

/**
 * An affirmative `permission` on EVERY id for `subject`, in chunks of {@link DECIDE_CHUNK}: `allowed` only when every
 * answer is exactly `true`; `unavailable` when the PDP call failed or answered malformed (`tryCheckBulk` null); else
 * `denied`. Stops at the first chunk that is not allowed. An empty set is `allowed` (nothing to remove).
 */
export async function decideAll(
  authz: Pick<HttpAuthzClient, 'tryCheckBulk'>,
  subject: AuthzSubject,
  permission: string,
  resourceType: string,
  ids: readonly string[],
): Promise<Decision> {
  for (let i = 0; i < ids.length; i += DECIDE_CHUNK) {
    const batch = ids.slice(i, i + DECIDE_CHUNK);
    const results = await authz.tryCheckBulk(
      subject,
      batch.map((resourceId) => ({ permission, resourceType, resourceId })),
    );
    if (results === null) return 'unavailable';
    if (results.length !== batch.length || results.some((allowed) => allowed !== true)) return 'denied';
  }
  return 'allowed';
}

/** The human the request acts as (the fork's own user, by external ref — every user decision uses it). */
export function humanSubject(user: Pick<User, 'id'>): AuthzSubject {
  return { provider: 'docmost', externalId: user.id };
}

/**
 * A delegated service account (#670) acting for `user` (#1180): the platform resolves `subjectType: 'service'` to its
 * `service_account` subject, never a user, and decides it for the person (`onBehalfOf`), never beyond what the person
 * may do; the human leg is still decided first and on its own. An unknown id has no relations, so every check is denied.
 */
export function serviceSubject(principalId: string, user: Pick<User, 'id'>): AuthzSubject {
  return { principalId, subjectType: 'service', onBehalfOf: { provider: 'docmost', externalId: user.id } };
}
