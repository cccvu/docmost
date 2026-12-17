import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NestInterceptor,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { InjectKysely } from 'nestjs-kysely';
import { Observable, catchError, map, of, throwError } from 'rxjs';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { AuditEvent, AuditResource } from '../../common/events/audit-events';
import { getPageTitle } from '../../common/helpers';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { HttpAuthzClient } from '../http-authz.client';
import { purgeSettleWaitMs, settle } from '../page-delete/page-delete-decision';
import { aclAuditPayload } from '../page-restriction/acl-audit';
import {
  bindRestrictedCreatePort,
  Propagation,
  RESTRICTED_CREATE_REASON,
  RestrictedCreate,
  RestrictedCreatePort,
  takeRestrictedCreate,
} from './create-under-parent';

/**
 * CCC authorization integration — NOT upstream Docmost code (#625, #1172).
 *
 * The after-commit half of a create under a restricted section (`create-under-parent.ts`), bound at boot as its
 * `RestrictedCreatePort`: the settle (the same fence and bound as the remote purge's, `settle` in
 * `page-delete-decision.ts`, read on a pool connection with no transaction open) and the one `page.restricted` audit
 * row, creator as writer, `metadata.reason: 'created_in_restricted_section'`. The audit sink is optional: the
 * collaboration app reaches AuthzModule without an audit module, and creates nothing there.
 */
@Injectable()
export class RestrictedCreateEffects implements RestrictedCreatePort, OnModuleInit {
  private readonly logger = new Logger('RestrictedCreate');
  private readonly settleMs = purgeSettleWaitMs();

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly authz: HttpAuthzClient,
    @Inject(AUTHZ_MODE) readonly mode: AuthzMode,
    @Optional() @Inject(AUDIT_SERVICE) private readonly auditSink?: IAuditService,
  ) {}

  onModuleInit(): void {
    bindRestrictedCreatePort(this);
  }

  async settle(): Promise<Propagation> {
    try {
      const r = await settle(this.authz, this.db, this.settleMs);
      if (r.ok) return 'confirmed';
      this.logger.warn(`RESTRICTED_CREATE_PENDING reason=${r.reason ?? '-'} position=${r.position ?? '-'}`);
    } catch (e) {
      this.logger.warn(`RESTRICTED_CREATE_PENDING reason=settle-failed: ${(e as Error)?.message ?? String(e)}`);
    }
    return 'pending';
  }

  audit(created: RestrictedCreate): void {
    if (!this.auditSink) return;
    const writer = { userId: created.creatorId, groupId: null, role: 'writer' };
    const row = aclAuditPayload(
      'restrict',
      { id: created.pageId, spaceId: created.spaceId },
      { restrictedBefore: false, restrictedAfter: true, added: [writer], changed: [], removed: [], retainedRole: 'writer' },
      RESTRICTED_CREATE_REASON,
    );
    try {
      void Promise.resolve(this.auditSink.log(row)).catch((err) => this.auditFailed(created, err));
    } catch (err) {
      this.auditFailed(created, err);
    }
  }

  private auditFailed(created: RestrictedCreate, err: unknown): void {
    this.logger.warn(`RESTRICTED_CREATE_AUDIT_FAILED page=${created.pageId}: ${(err as Error)?.message ?? String(err)}`);
  }
}

/**
 * The narrowing routes' header (`AUTHZ_PROPAGATION_HEADER` in `live-access/narrowing-settle.interceptor.ts`, pinned
 * equal by the spec). Not imported: that module pulls the live-session revalidator's gateway graph into every importer.
 */
export const AUTHZ_PROPAGATION_HEADER = 'Authz-Propagation';

/** The native route this answers for. */
export const RESTRICTED_CREATE_ROUTE = 'PageController.create';

/** What the native create answers for a page it created restricted while the PDP has not placed it yet. */
export function pendingCreateBody(created: RestrictedCreate): Record<string, unknown> {
  return { ...(created.row as Record<string, unknown>), permissions: { canEdit: true, hasRestriction: true } };
}

/**
 * CCC authorization integration — NOT upstream Docmost code (#625, #1172).
 *
 * The native `PageController.create` (unedited) answers only after `validateCanViewWithPermissions`; a page created
 * restricted is invisible to the PDP until projected (the fork's #524 lineage read may only narrow), so that check
 * answers 403 for a COMMITTED page, inviting a duplicate retry. In remote mode, on that route only: a confirmed settle
 * passes through with `Authz-Propagation`; an unconfirmed one whose view check answered 403 becomes 200 with the
 * committed row, `permissions { canEdit: true, hasRestriction: true }` (the creator's writer grant written with it),
 * `Authz-Propagation: pending`, and the `page.created` audit row the handler did not reach. Keyed on the CLS record
 * only `insertUnderLockedParent` writes; every other error passes through. An APP_INTERCEPTOR runs OUTSIDE main.ts's
 * response envelope, so that 200 is wrapped here (the `RemotePurgeInterceptor` precedent).
 */
@Injectable()
export class RestrictedCreateInterceptor implements NestInterceptor {
  private readonly logger = new Logger('RestrictedCreate');
  private readonly envelope: TransformHttpResponseInterceptor<unknown>;

  constructor(
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
    reflector: Reflector,
    @Optional() @Inject(AUDIT_SERVICE) private readonly auditSink?: IAuditService,
  ) {
    this.envelope = new TransformHttpResponseInterceptor(reflector);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (this.mode !== 'remote' || context.getType() !== 'http') return next.handle();
    if (`${context.getClass().name}.${context.getHandler().name}` !== RESTRICTED_CREATE_ROUTE) return next.handle();
    const reply = context.switchToHttp().getResponse<FastifyReply>();
    const header = (value: Propagation) => {
      if (!reply.sent) reply.header(AUTHZ_PROPAGATION_HEADER, value);
    };
    return next.handle().pipe(
      map((body) => {
        const created = takeRestrictedCreate();
        if (created?.propagation) header(created.propagation);
        return body;
      }),
      catchError((err) => {
        const created = takeRestrictedCreate();
        if (!created || created.propagation !== 'pending' || !(err instanceof ForbiddenException)) {
          return throwError(() => err);
        }
        this.logger.warn(
          `RESTRICTED_CREATE_ANSWERED_PENDING page=${created.pageId}: the view check refused a page this request ` +
            'committed before the PDP placed it; answered 200 with Authz-Propagation: pending',
        );
        this.auditCreated(created);
        header('pending');
        return this.envelope.intercept(context, { handle: () => of(pendingCreateBody(created)) });
      }),
    );
  }

  /** The handler's own `page.created` row (same payload), which its 403 skipped. */
  private auditCreated(created: RestrictedCreate): void {
    const row = created.row as { title?: string | null };
    try {
      void Promise.resolve(
        this.auditSink?.log({
          event: AuditEvent.PAGE_CREATED,
          resourceType: AuditResource.PAGE,
          resourceId: created.pageId,
          spaceId: created.spaceId,
          changes: { after: { title: getPageTitle(row.title), spaceId: created.spaceId } },
        }),
      ).catch(() => undefined);
    } catch {
      // A broken sink never changes the answer: the page is committed.
    }
  }
}
