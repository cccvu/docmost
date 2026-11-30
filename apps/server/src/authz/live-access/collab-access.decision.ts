import { isUserDisabled } from '../../common/helpers';

/**
 * CCC authorization integration — NOT upstream Docmost code (#501).
 *
 * The collab access decision for an ALREADY-OPEN connection. Upstream decides access only once, in
 * `AuthenticationExtension.onAuthenticate`, when the socket connects; a narrowing change (restrict, member
 * removal or demotion, archive, group-grant removal) never reached a live editor. The revalidator re-runs THIS
 * function for every resident connection and closes the ones that lost access.
 *
 * It MIRRORS `onAuthenticate` step for step, pinned by `collab-access-parity.spec.ts` against the real
 * extension, so a connection is never closed for a reason the connect path would not also refuse (a
 * close → reconnect → close loop). The deliberate differences are all failures: on connect they fail closed, here
 * they are `unknown`, so a blip does not mass-evict every editor (the revalidator caps consecutive unknowns and then
 * closes):
 *   1. a PDP failure (on connect the repos turn an error into "no role" / "restricted, no access");
 *   2. the #524 lineage read;
 *   3. wiki-v2 #751: the session read (`sessionLive: null`; connect throws on a failed `isWsConnectionLive`). For an
 *      open connection `decideOpenCollabAccess` carves one case out of it: a WRITABLE connection the other facts
 *      make read-only is `read` (closed and reconnected) even when the session read failed, so an unknown session
 *      never delays what the permissions alone decide.
 *
 * wiki-v2 #751: the connect re-checks the collab token's session (`isWsConnectionLive` → `isSessionLive`, #537), so
 * this decision takes the same fact for the open connection. `sessionLive: false` (a signed-out, revoked, expired or
 * mismatched session row) is a deny, decided right after the user, so it closes the connection whatever else failed.
 * `null` (the read failed) is `unknown`, but only where every other fact would allow: a definite deny from another
 * fact still wins, since connect refuses those too.
 */
export type CollabAccess = 'deny' | 'read' | 'write' | 'unknown';

/** Space permissions from the PDP (null = the PDP call failed). */
export interface SpacePermissions {
  administer: boolean;
  edit: boolean;
  view: boolean;
}

/** Page permissions from the PDP (null = the PDP call failed). `locked` = the page or an ancestor is restricted. */
export interface PagePermissions {
  view: boolean;
  edit: boolean;
  locked: boolean;
}

export interface CollabAccessFacts {
  /** The re-read fork user; null/undefined = missing (deleted row). */
  user:
    | { deactivatedAt?: Date | null; deletedAt?: Date | null }
    | null
    | undefined;
  /** The re-read page; null/undefined = missing. */
  page: { deletedAt?: Date | null } | null | undefined;
  space: SpacePermissions | null;
  pagePerms: PagePermissions | null;
  /**
   * #524: for a page the PDP has not placed (no view, not locked), whether the fork's own lineage restricts it
   * (`lineageRestricted`). Read only in that case; null/undefined there = the read failed or was not made.
   */
  lineageRestricted?: boolean | null;
  /**
   * wiki-v2 #751: whether the connection's session is still live (`isSessionLive` over the sessionId the connection
   * carries). REQUIRED, so no caller can forget it: `false` = dead (deny), `null` = the read failed (unknown).
   */
  sessionLive: boolean | null;
}

export function decideCollabAccess(f: CollabAccessFacts): CollabAccess {
  // onAuthenticate: missing user, or isUserDisabled → Unauthorized.
  if (!f.user || isUserDisabled(f.user)) return 'deny';
  // onAuthenticate (#537, wiki-v2 #751): isWsConnectionLive's session half → refused as session_not_live.
  if (f.sessionLive === false) return 'deny';
  // onAuthenticate: page not found → NotFound.
  if (!f.page) return 'deny';
  if (!f.space || !f.pagePerms) return 'unknown';

  // onAuthenticate: findHighestUserSpaceRole over PdpSpaceMemberRepo.getUserSpaceRoles; no role → Unauthorized.
  // The SAME strict mapping (#542): no space view → no role; view without edit → reader (administer or not);
  // admin needs administer + edit + view.
  const role = f.space.view
    ? f.space.edit
      ? f.space.administer
        ? 'admin'
        : 'writer'
      : 'reader'
    : null;
  if (!role) return 'deny';

  // #524: "no view, not locked" is never evidence of "unrestricted". Since ADR 0027 Release B (#493) a trashed page
  // keeps its #space/#parent edges, so this is a page the PDP has not placed yet (new or re-parented, not projected)
  // or a subject without space view. Mirrors PdpPagePermissionRepo.canUserEditPage: only a lineage the fork walked to
  // its root with no restriction on it may fall back to the space role.
  let restricted = f.pagePerms.locked;
  if (!f.pagePerms.view && !f.pagePerms.locked) {
    if (f.lineageRestricted == null) return 'unknown';
    restricted = f.lineageRestricted;
  }

  let readOnly: boolean;
  if (restricted) {
    // Restricted page (or restricted ancestor): the PDP's page decision rules.
    if (!f.pagePerms.view) return 'deny';
    readOnly = !f.pagePerms.edit;
  } else {
    // Unrestricted: the space role rules.
    readOnly = role === 'reader';
  }
  // A trashed page is always read-only.
  if (f.page.deletedAt) readOnly = true;
  // wiki-v2 #751: a failed session read decides nothing (connect would refuse it; here it is the third deliberate
  // difference). Checked last so a definite deny above is never delayed by it.
  if (f.sessionLive === null) return 'unknown';
  return readOnly ? 'read' : 'write';
}

/**
 * wiki-v2 #751 (PR 972 review): the decision for one OPEN connection, the one the revalidator acts on. It is
 * `decideCollabAccess` except when the session read failed (`sessionLive: null` makes that `unknown`) on a WRITABLE
 * connection that the other facts, with a live session, make read-only: then it is `read`, exactly what a live
 * session would decide, so a failed session read never delays a permission narrowing (an edit revoked, a page
 * trashed). Every other unknown stays unknown, under the revalidator's cap and grace; a read-only connection is not
 * narrowed by it either way.
 */
export function decideOpenCollabAccess(
  f: CollabAccessFacts,
  conn: { readOnly: boolean },
): CollabAccess {
  const decision = decideCollabAccess(f);
  if (
    decision === 'unknown' &&
    f.sessionLive === null &&
    !conn.readOnly &&
    decideCollabAccess({ ...f, sessionLive: true }) === 'read'
  )
    return 'read';
  return decision;
}
