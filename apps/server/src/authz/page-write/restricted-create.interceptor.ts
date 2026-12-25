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
import { Observable, catchError, from, map, mergeMap, of, throwError } from 'rxjs';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { AuditEvent, AuditResource } from '../../common/events/audit-events';
import { getPageTitle } from '../../common/helpers';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { HttpAuthzClient } from '../http-authz.client';
import { purgeSettleWaitMs, SETTLE_MAX_MS } from '../live-access/settle';
import { aclAuditPayload } from '../page-restriction/acl-audit';
import { AUTHZ_PROPAGATION_HEADER } from '../live-access/authz-propagation-header';
import { settleBestEffort } from '../live-access/widening-settle';
import { armRelayDeadline, relayRemainingMs } from '../live-access/relay-budget';
import {
  bindCreateEffectsPort,
  PENDING_CREATE_PERMISSIONS,
  Propagation,
  RESTRICTED_CREATE_REASON,
  RestrictedCreate,
  CreateEffectsPort,
  settleOpenCreate,
  takeRestrictedCreate,
} from './create-under-parent';

/**
 * CCC authorization integration — NOT upstream Docmost code (ADR 0059 §1b: a page created under a restricted section
 * is created restricted).
 *
 * The after-commit half of that create (`create-under-parent.ts`), bound at boot as its `CreateEffectsPort`: the
 * settle (the remote purge's fence cap, read on a pool connection with no transaction open) and the one
 * `page.restricted` audit row. The audit sink is optional: the collaboration app has none and creates nothing.
 */

/**
 * The shortest platform wait a relay budget may cut a restricted create's settle to. That settle sends no purpose, so
 * the platform's pending answer to it is an alarm; below this the platform is not asked (`reason=budget` on the
 * fork's own `RESTRICTED_CREATE_PENDING` line instead).
 */
export const RESTRICTED_SETTLE_MIN_WAIT_MS = 1000;
@Injectable()
export class CreateEffects implements CreateEffectsPort, OnModuleInit {
  private readonly logger = new Logger('RestrictedCreate');
  private readonly settleMs = purgeSettleWaitMs();

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly authz: HttpAuthzClient,
    @Inject(AUTHZ_MODE) readonly mode: AuthzMode,
    @Optional() @Inject(AUDIT_SERVICE) private readonly auditSink?: IAuditService,
  ) {}

  onModuleInit(): void {
    bindCreateEffectsPort(this);
  }

  /** Never `undefined`: a create's 403 becomes its pending 200 only on `pending`. */
  async settle(remainingMs?: number): Promise<Propagation> {
    try {
      const r = await settleBestEffort(this.authz, this.db, {
        remainingMs,
        settleMs: this.settleMs,
        capMs: SETTLE_MAX_MS,
        minWaitMs: RESTRICTED_SETTLE_MIN_WAIT_MS,
        logToken: 'RESTRICTED_CREATE_PENDING',
        logger: this.logger,
        committed: 'the restricted page is created',
      });
      if (r) return r;
      this.logger.warn('RESTRICTED_CREATE_PENDING reason=settle-disabled: the restricted page is created');
    } catch (e) {
      this.logger.warn(`RESTRICTED_CREATE_PENDING reason=error: ${(e as Error)?.message ?? String(e)}`);
    }
    return 'pending';
  }

  settleOpen(remainingMs?: number): Promise<Propagation | undefined> {
    return settleBestEffort(this.authz, this.db, {
      remainingMs,
      settleMs: this.settleMs,
      logToken: 'PAGE_CREATE_SETTLE_PENDING',
      logger: this.logger,
      committed: 'the page is created',
      purpose: 'widen',
    });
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

/** The native route this answers for. */
export const RESTRICTED_CREATE_ROUTE = 'PageController.create';

/** What the native create answers for a page it created restricted while the PDP has not placed it yet. */
export function pendingCreateBody(created: RestrictedCreate): Record<string, unknown> {
  return { ...(created.row as Record<string, unknown>), permissions: { ...PENDING_CREATE_PERMISSIONS } };
}

/**
 * CCC authorization integration — NOT upstream Docmost code (ADR 0059 §1b: a create never answers 403 for a page it
 * committed).
 *
 * The native `PageController.create` (unedited) runs its view check after the commit; until the PDP places a page
 * created restricted, that check answers 403 for a page that exists, which would invite a duplicate retry. In remote
 * mode, on that route only, keyed on the CLS record only `insertUnderLockedParent` writes: a settled create gets
 * `Authz-Propagation`; a pending one whose view check answered 403 becomes 200 with `pendingCreateBody`, `pending`,
 * and the `page.created` audit row the handler skipped. Every other error passes through. This mirrors the tail of
 * `PageController.create` (view check → audit → `{ ...page, permissions }`), pinned by
 * `restricted-create.source-pin.spec.ts`. An APP_INTERCEPTOR runs OUTSIDE main.ts's response envelope, so that 200 is
 * wrapped here (the `RemotePurgeInterceptor` precedent).
 *
 * A successful create that restricted nothing settles best effort (`settleOpenCreate`) before the answer leaves, after
 * the handler's commit, so the creator's next request finds the page placed: `Authz-Propagation: confirmed|pending`,
 * none when the settle is switched off. In this interceptor because only the CLS record tells the two creates apart,
 * and `takeRestrictedCreate` consumes it. The request's relay budget is armed here (`armRelayDeadline`), before the
 * handler: the open settle gets what is left of it when it starts; the restricted settle, inside the handler, keeps
 * back the view check's reserve (`finishRestrictedCreate`). Without the header, each settle's own cap only.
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
    const http = context.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    armRelayDeadline(reply);
    const header = (value: Propagation) => {
      if (!reply.sent) reply.header(AUTHZ_PROPAGATION_HEADER, value);
    };
    return next.handle().pipe(
      mergeMap((body) => {
        const created = takeRestrictedCreate();
        if (created) {
          if (created.propagation) header(created.propagation);
          return of(body);
        }
        // No reserve: the handler's view check already ran.
        const settling = settleOpenCreate(relayRemainingMs());
        return from(settling.catch((): Propagation => 'pending')).pipe(
          map((propagation) => {
            if (propagation) header(propagation);
            return body;
          }),
        );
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
