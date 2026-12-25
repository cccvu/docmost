import type { IncomingMessage } from 'node:http';
import { ServiceUnavailableException } from '@nestjs/common';
import { CLS_REQ, ClsServiceManager } from 'nestjs-cls';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { ACTING_SERVICE_HEADER, parseActingService } from '../page-delete/acting-service';

/**
 * CCC authorization integration — NOT upstream Docmost code. Called from `ExportService.turnPageMentionsToLinks`
 * (seam §196) and so from the page export and the page version export.
 *
 * An export turns each page mention into a link that carries the mentioned page's CURRENT title and slug, for the
 * mentioned pages the exporting user may view. When the platform relays the export for a service account acting on
 * behalf of that user (`x-ccc-acting-service`, `../page-delete/acting-service.ts`), the mentioned pages must ALSO be
 * viewable by that service account: the set is the user's answer intersected with the service account's. A mention
 * outside it keeps the label stored in the page (part of the page's own content), exactly as for the user alone.
 *
 * The header only ever narrows, as on the page removal routes: absent → the user alone (unchanged); malformed → 400
 * `acting_service_invalid`; a PDP that cannot answer for the service account → 503, never "visible". Read only where
 * the remote-mode repo is bound (it alone can ask about a service account); native mode ignores the header.
 *
 * Proof for the caller: once the mention resolution of a response was decided under the service account (including
 * a page with no page mentions, where there was nothing to resolve), the response carries
 * `x-ccc-acting-service-applied: <service account id>` (set by the `onSend` hook `PageExportModule` installs). An engine
 * that predates this rule sends no echo, so a caller that requires it refuses rather than streams.
 */
export const ACTING_SERVICE_APPLIED_HEADER = 'x-ccc-acting-service-applied';

/** Where the decided service account is recorded on the raw request, for the response hook. */
export const ACTING_SERVICE_APPLIED = Symbol.for('ccc.actingServiceApplied');

interface ServiceLeg {
  filterAccessiblePageIdsForService(pageIds: string[], principalId: string): Promise<string[]>;
}

function hasServiceLeg(repo: PagePermissionRepo): repo is PagePermissionRepo & ServiceLeg {
  return typeof (repo as Partial<ServiceLeg> | null)?.filterAccessiblePageIdsForService === 'function';
}

/** The raw request in scope (nestjs-cls keeps it), or undefined outside a request. */
function requestInScope(): (IncomingMessage & { [ACTING_SERVICE_APPLIED]?: string }) | undefined {
  try {
    return ClsServiceManager.getClsService()?.get<IncomingMessage | undefined>(CLS_REQ) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The page ids among `pageIds` whose current title and slug the export may show: the user's view, intersected with
 * the acting service account's when the request names one (see above). An empty `pageIds` asks nothing and still
 * records the echo for an acting service account (nothing to resolve).
 */
export async function filterMentionTargets(
  repo: PagePermissionRepo,
  opts: { pageIds: string[]; userId: string },
): Promise<string[]> {
  const req = hasServiceLeg(repo) ? requestInScope() : undefined;
  const actingServiceId = req ? parseActingService(req.headers?.[ACTING_SERVICE_HEADER]) : undefined;
  if (opts.pageIds.length === 0) {
    if (req && actingServiceId !== undefined) req[ACTING_SERVICE_APPLIED] = actingServiceId;
    return [];
  }
  // Two bulk PDP calls per exported page with mentions (the user's, then the service account's over what the user may
  // see), each covering all of that page's mentions, never one per mention. A subtree export calls this once per page
  // from upstream's build loop: 2N calls, bounded by the export's page cap and build deadline (wiki-v2 #1368).
  const userIds = await repo.filterAccessiblePageIds(opts);
  if (!req || actingServiceId === undefined) return userIds;
  const both = await (repo as PagePermissionRepo & ServiceLeg).filterAccessiblePageIdsForService(userIds, actingServiceId);
  if (!Array.isArray(both)) throw new ServiceUnavailableException('the service account check gave no answer');
  const allowed = new Set(both);
  req[ACTING_SERVICE_APPLIED] = actingServiceId;
  return userIds.filter((id) => allowed.has(id));
}
