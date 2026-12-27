import { AuditEvent, AuditEventType, AuditLogPayload, AuditResource } from '../../common/events/audit-events';
import { Page } from '@docmost/db/types/entity.types';
import { AclChange, AclEffect, AclGrant } from './acl-state';
import { MAX_PAGE_GRANTEES } from './dto';

/**
 * CCC authorization integration — NOT upstream Docmost code (#503).
 *
 * The domain-audit row for one APPLIED page-ACL write (restrict / unrestrict / add / remove / update). Pure: the
 * service builds it from the committed write's `effect` and hands it to `AUDIT_SERVICE` after the commit. Plus one
 * row for a write REFUSED as self-dealing (#673, `aclRefusalAuditPayload` below).
 *
 *   - An applied write uses upstream's event names only (no edit to `audit-events.ts`); there is no "permission
 *     updated" event, so a role change is `page.permission_added` with `metadata.operation: 'role_changed'` — the
 *     same vocabulary as the platform's `/v1` `admin_change` rows. Count ACL changes by `source` / `event_category`
 *     too: a `/v1` change writes both rows. The one CCC-only name is the refusal's `page.acl_write_refused`: upstream
 *     has no denied-write event, and adding one to `audit-events.ts` would be an upstream edit.
 *   - `metadata.surface: 'engine'` marks this as the ENGINE's record of the write. A `/v1` or MCP change reaches here
 *     through the platform relay as the relayed human, with no service account or on-behalf-of: the platform's own
 *     `admin_change` row (`source: 'platform'`) is the authoritative agent attribution, this row is not. The fork
 *     cannot tell a relayed request from a native one, and no client-settable marker is added (it could be forged).
 *   - Ids and roles only. Never the page title, a name or an email: a restricted page's title is itself confidential.
 *   - Each grantee list is capped at `MAX_PAGE_GRANTEES`; a capped list's full length is in `metadata.truncated`.
 *     Only unrestrict's `removed` (the `page_access` delete cascades every grant) is unbounded in practice.
 */
export type AclAuditAction = 'restrict' | 'unrestrict' | 'add' | 'remove' | 'update';

export const ACL_AUDIT_EVENT: Readonly<Record<AclAuditAction, { event: AuditEventType; operation: string }>> =
  Object.freeze({
    restrict: { event: AuditEvent.PAGE_RESTRICTED, operation: 'restricted' },
    unrestrict: { event: AuditEvent.PAGE_RESTRICTION_REMOVED, operation: 'unrestricted' },
    add: { event: AuditEvent.PAGE_PERMISSION_ADDED, operation: 'granted' },
    update: { event: AuditEvent.PAGE_PERMISSION_ADDED, operation: 'role_changed' },
    remove: { event: AuditEvent.PAGE_PERMISSION_REMOVED, operation: 'revoked' },
  });

/** Upper bound on each grantee list in a row (the native write's own per-list batch cap). */
export const ACL_AUDIT_LIST_CAP = MAX_PAGE_GRANTEES;

/** `{ userId }` or `{ groupId }` — the null side is dropped, so a reader never sees `userId: null`. */
const subjectOf = (g: { userId: string | null; groupId: string | null }) =>
  g.userId ? { userId: g.userId } : { groupId: g.groupId as string };

const grantEntry = (g: AclGrant) => ({ ...subjectOf(g), role: g.role });
const changeEntry = (c: AclChange) => ({ ...subjectOf(c), fromRole: c.fromRole, toRole: c.toRole });

/**
 * `reason` (optional) names why the write happened when it was not an explicit ACL request, as `metadata.reason`
 * (#1172: `created_in_restricted_section`, the restriction a create under a restricted parent writes).
 */
export function aclAuditPayload(
  action: AclAuditAction,
  page: Pick<Page, 'id' | 'spaceId'>,
  effect: AclEffect,
  reason?: string,
): AuditLogPayload {
  const { event, operation } = ACL_AUDIT_EVENT[action];
  const truncated: Record<string, number> = {};
  const capped = <T, R>(name: string, list: T[], map: (x: T) => R): R[] => {
    if (list.length > ACL_AUDIT_LIST_CAP) truncated[name] = list.length;
    return list.slice(0, ACL_AUDIT_LIST_CAP).map(map);
  };
  const metadata: Record<string, unknown> = {
    surface: 'engine',
    operation,
    added: capped('added', effect.added, grantEntry),
    changed: capped('changed', effect.changed, changeEntry),
    removed: capped('removed', effect.removed, grantEntry),
  };
  // Restrict only: the role the actor kept (A2); `null` (kept nothing) is a fact worth recording.
  if ('retainedRole' in effect) metadata.retainedRole = effect.retainedRole ?? null;
  if (Object.keys(truncated).length > 0) metadata.truncated = truncated;
  if (reason) metadata.reason = reason;
  return {
    event,
    resourceType: AuditResource.PAGE,
    resourceId: page.id,
    spaceId: page.spaceId,
    changes: { before: { restricted: effect.restrictedBefore }, after: { restricted: effect.restrictedAfter } },
    metadata,
  };
}

/**
 * #673: a refused page-ACL write that is a self-dealing attempt — a grant or re-role naming the actor or their group
 * (A1, `self_grant`), lifting a restriction from a page the actor cannot edit (A3, `actor_cannot_edit`), or granting
 * more than the actor holds on the page (INV-4 / A4, `grant_exceeds_actor`, #797). Those are the refusals worth a
 * reviewer's attention: an admin reaching for content they cannot see. INV-6's group refusal is a policy answer to a
 * request shape (the picker offers groups), not a reach for content, so it stays unaudited like the state conflicts.
 * Every other refusal (the page is not restricted, a sub-page would be exposed, a stale version, no such grant) is a
 * state conflict and stays unaudited, as an applied no-op does.
 */
export const AUDITED_ACL_REFUSALS: ReadonlySet<string> = new Set(['self_grant', 'actor_cannot_edit', 'grant_exceeds_actor']);

/** Not an upstream `AuditEvent`: the platform ingest accepts any event name (see the module note above). */
export const ACL_WRITE_REFUSED_EVENT = 'page.acl_write_refused';

/**
 * The one row a refused write emits, or `undefined` when `reason` is not one `AUDITED_ACL_REFUSALS` names. Ids only:
 * never the page title (a restricted page's title is itself confidential) and never the grantees the actor named.
 */
export function aclRefusalAuditPayload(
  action: AclAuditAction,
  page: Pick<Page, 'id' | 'spaceId'>,
  reason: string,
): AuditLogPayload | undefined {
  if (!AUDITED_ACL_REFUSALS.has(reason)) return undefined;
  return {
    event: ACL_WRITE_REFUSED_EVENT as string as AuditEventType,
    resourceType: AuditResource.PAGE,
    resourceId: page.id,
    spaceId: page.spaceId,
    metadata: { surface: 'engine', outcome: 'denied', action, reason },
  };
}

/** Not an upstream `AuditEvent` (#797): a grant that passed INV-4 ONLY through the workspace-admin disjunct. */
export const ACL_ADMIN_OVERRIDE_EVENT = 'page.acl_admin_override_grant';

/** The log token emitted with every {@link ACL_ADMIN_OVERRIDE_EVENT} row (an alarm-worthy signal, #797 / P4). */
export const ACL_ADMIN_OVERRIDE_LOG_TOKEN = 'PAGE_ACL_ADMIN_OVERRIDE';

/**
 * #797 INV-4: the extra row an APPLIED grant (add, or an update that raises a role) emits when it passed the ceiling only
 * because the actor is a workspace admin — they could not view (reader) or edit (writer) the restricted page themselves.
 * Emitted next to the write's ordinary row, so every workspace-admin reach into restricted content is visible on its
 * own. Ids and roles only, like every row here; the grantees are the write's `added` + `changed` (capped).
 */
export function aclAdminOverridePayload(
  action: 'add' | 'update',
  page: Pick<Page, 'id' | 'spaceId'>,
  effect: AclEffect,
  role: string,
  pageAccessUnconfirmed: boolean,
): AuditLogPayload {
  const grantees = [
    ...effect.added.map(grantEntry),
    ...effect.changed.map((c) => ({ ...subjectOf(c), role: c.toRole })),
  ];
  const metadata: Record<string, unknown> = {
    surface: 'engine',
    outcome: 'allowed',
    basis: 'admin_cascade',
    action,
    role,
    grantees: grantees.slice(0, ACL_AUDIT_LIST_CAP),
  };
  if (grantees.length > ACL_AUDIT_LIST_CAP) metadata.truncated = { grantees: grantees.length };
  if (pageAccessUnconfirmed) metadata.pageAccess = 'unconfirmed';
  return {
    event: ACL_ADMIN_OVERRIDE_EVENT as string as AuditEventType,
    resourceType: AuditResource.PAGE,
    resourceId: page.id,
    spaceId: page.spaceId,
    metadata,
  };
}

/** #1180: a person let their own AI agent reach a restricted page. Not upstream `AuditEvent`s, as above. */
export const AGENT_ACCESS_ENABLED_EVENT = 'page.agent_access_enabled';
/** #1180: a person withdrew their own AI agent from a restricted page. */
export const AGENT_ACCESS_DISABLED_EVENT = 'page.agent_access_disabled';
/** #1180: a space admin refused people's own AI agents on a restricted page; its opt-ins were deleted. */
export const AGENT_VETO_SET_EVENT = 'page.agent_veto_set';
/** #1180: a space admin allowed people to opt their AI agents in again (no opt-in comes back by itself). */
export const AGENT_VETO_CLEARED_EVENT = 'page.agent_veto_cleared';

export type AgentAccessAuditAction = 'enable' | 'disable' | 'veto_set' | 'veto_clear';

const AGENT_ACCESS_EVENT: Readonly<Record<AgentAccessAuditAction, string>> = Object.freeze({
  enable: AGENT_ACCESS_ENABLED_EVENT,
  disable: AGENT_ACCESS_DISABLED_EVENT,
  veto_set: AGENT_VETO_SET_EVENT,
  veto_clear: AGENT_VETO_CLEARED_EVENT,
});

/**
 * #1180: the one row an APPLIED agent access write emits. Ids only, like every row here; the actor is the session
 * user the sink records. `optInsRemoved` (veto set only) is a count, never the people.
 */
export function agentAccessAuditPayload(
  action: AgentAccessAuditAction,
  page: Pick<Page, 'id' | 'spaceId'>,
  optInsRemoved?: number,
): AuditLogPayload {
  const metadata: Record<string, unknown> = { surface: 'engine', operation: action };
  if (optInsRemoved !== undefined) metadata.optInsRemoved = optInsRemoved;
  return {
    event: AGENT_ACCESS_EVENT[action] as string as AuditEventType,
    resourceType: AuditResource.PAGE,
    resourceId: page.id,
    spaceId: page.spaceId,
    metadata,
  };
}
