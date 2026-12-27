import { ServiceUnavailableException } from '@nestjs/common';
import { AuditEvent, AuditLogPayload, AuditResource } from '../../common/events/audit-events';
import { getPageTitle } from '../../common/helpers';

/**
 * What a create answers as `permissions` for a page it committed but the PDP has not decided yet: created restricted
 * before the PDP placed it (the creator's writer grant was written with the page), or its view check undecided.
 * `hasRestriction: true` is the cautious value while the answer is unknown.
 */
export const PENDING_CREATE_PERMISSIONS: Readonly<{ canEdit: true; hasRestriction: true }> = Object.freeze({
  canEdit: true,
  hasRestriction: true,
});

/** What a create answers for a page it committed while the PDP has not decided it yet: the committed row, pending. */
export function pendingCreateBody(created: { row: unknown }): Record<string, unknown> {
  return { ...(created.row as Record<string, unknown>), permissions: { ...PENDING_CREATE_PERMISSIONS } };
}

/**
 * A view check that runs after the create committed and that the PDP could not answer (any 503): the page exists, so
 * this is never the "refused, nothing changed" 503; the create answers pending instead.
 */
export function viewCheckUndecided(err: unknown): boolean {
  return err instanceof ServiceUnavailableException;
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
