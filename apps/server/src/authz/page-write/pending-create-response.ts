import { AuditEvent, AuditLogPayload, AuditResource } from '../../common/events/audit-events';
import { getPageTitle } from '../../common/helpers';
import type { RestrictedCreate } from './create-under-parent';

/**
 * What a create answers as `permissions` for a page it created restricted while the PDP has not placed it: the
 * creator's writer grant was written with the page.
 */
export const PENDING_CREATE_PERMISSIONS: Readonly<{ canEdit: true; hasRestriction: true }> = Object.freeze({
  canEdit: true,
  hasRestriction: true,
});

/** What the native create answers for a page it created restricted while the PDP has not placed it yet. */
export function pendingCreateBody(created: RestrictedCreate): Record<string, unknown> {
  return { ...(created.row as Record<string, unknown>), permissions: { ...PENDING_CREATE_PERMISSIONS } };
}

/**
 * The `page.created` audit row, written exactly as upstream `PageController.create`'s audit argument
 * (`restricted-create.source-pin.spec.ts` compares the two literals).
 */
export function pageCreatedAudit(page: { id: string; spaceId: string; title?: string | null }): AuditLogPayload {
  return {
    event: AuditEvent.PAGE_CREATED,
    resourceType: AuditResource.PAGE,
    resourceId: page.id,
    spaceId: page.spaceId,
    changes: {
      after: {
        title: getPageTitle(page.title),
        spaceId: page.spaceId,
      },
    },
  };
}
