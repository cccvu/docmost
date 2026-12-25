import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { HttpAuthzClient } from '../http-authz.client';
import { purgeSettleWaitMs, SETTLE_MAX_MS } from '../live-access/settle';
import { aclAuditPayload } from '../page-restriction/acl-audit';
import { settleBestEffort } from '../live-access/widening-settle';
import {
  bindCreateEffectsPort,
  CreateEffectsPort,
  Propagation,
  RESTRICTED_CREATE_REASON,
  RestrictedCreate,
} from './create-under-parent';

/**
 * CCC authorization integration — NOT upstream Docmost code (ADR 0059 §1b: a page created under a restricted section
 * is created restricted).
 *
 * The after-commit effects of every remote page create (`create-under-parent.ts`), bound at boot as its
 * `CreateEffectsPort`: the restricted create's settle (the remote purge's fence cap) and its one `page.restricted`
 * audit row, and the open create's best-effort settle. Each settle reads on a pool connection with no transaction
 * open. The audit sink is optional: the collaboration app has none and creates nothing.
 */
@Injectable()
export class CreateEffects implements CreateEffectsPort, OnModuleInit {
  private readonly logger = new Logger('CreateEffects');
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

  /**
   * Never `undefined`: a create's 403 becomes its pending 200 only on `pending`. The full wait sends no purpose, so
   * the platform's pending answer to it alarms. A wait the relay budget cut short sends `widen`: a cut-short pending
   * refuses nothing (the create answers 200 pending), so ordinary relay lag neither alarms nor marks the relay
   * stalled. No time left: the platform is not asked (`reason=budget`).
   */
  async settleRestricted(remainingMs?: number): Promise<Propagation> {
    try {
      const r = await settleBestEffort(this.authz, this.db, {
        remainingMs,
        settleMs: this.settleMs,
        capMs: SETTLE_MAX_MS,
        purposeWhenCut: 'widen',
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
