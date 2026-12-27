import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  NotFoundException,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { IsBoolean, IsOptional } from 'class-validator';
import { InjectKysely } from 'nestjs-kysely';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { SpaceCaslAction, SpaceCaslSubject } from '../../core/casl/interfaces/space-ability.type';
import { CreatePageDto } from '../../core/page/dto/create-page.dto';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { OpSemaphore } from '../page-write/op-semaphore';
import { toEngineBusy } from '../page-write/conditional-page-ops.controller';
import {
  finishRestrictedCreate,
  Propagation,
  settleOpenCreate,
  settleRestrictedCreate,
  takeRestrictedCreate,
} from '../page-write/create-under-parent';
import { pageCreatedAudit, PENDING_CREATE_PERMISSIONS, viewCheckUndecided } from '../page-write/create-response';
import { AUTHZ_PROPAGATION_HEADER } from '../live-access/authz-propagation-header';
import { armRelayDeadline, relayRemainingMs, viewCheckReserveMs } from '../live-access/relay-budget';
import {
  boundLedgerTx,
  IdempotencyLedgerService,
  idempotencyKeyReused,
  userPrincipal,
} from './idempotency-ledger.service';
import { IsIdempotencyKey, IsIdempotencyNamespace, IsRequestFingerprint } from './idempotency-dto';

/**
 * A replayed page still where its create put it — live, in the requested space, directly under the requested parent,
 * made by this caller — so the preamble's edit check on that parent is the authority the first answer rested on.
 */
function isUnmovedCreate(
  page: { creatorId?: string | null; spaceId: string; parentPageId?: string | null; deletedAt?: Date | null },
  dto: CreatePageDto,
  userId: string,
): boolean {
  return (
    page.creatorId === userId &&
    !page.deletedAt &&
    page.spaceId === dto.spaceId &&
    !!dto.parentPageId &&
    page.parentPageId === dto.parentPageId
  );
}

/** Keyed creates in flight per fork process, and how long a request waits for a slot before a retryable 503. */
export const IDEMPOTENT_CREATE_MAX_CONCURRENT = 2;
export const IDEMPOTENT_CREATE_SLOT_WAIT_MS = 2000;

/**
 * EXTENDS the native `CreatePageDto` (the fork's ValidationPipe strips an undeclared property silently, so a
 * hand-copied field set would drift from the native route at the next bump) plus the three keyed-create fields and
 * one transport option.
 */
export class IdempotentCreatePageDto extends CreatePageDto {
  @IsIdempotencyKey() idempotencyKey: string;
  @IsIdempotencyNamespace() idempotencyNamespace: string;
  @IsRequestFingerprint() fingerprint: string;
  /**
   * `false`: the caller never reads the new page right after the create, so an open create (or its replay) skips the
   * best-effort settle and answers no `Authz-Propagation` (the relay budget header is then irrelevant). Absent or
   * `true`: it settles. A restricted create always settles, whatever this says. The relay budget header shortens a
   * FRESH create's settle (open or restricted), keeping back the view check's reserve; a replay's settle is never
   * budgeted. Not part of the ledger fingerprint, which the caller computes over its public request.
   */
  @IsOptional() @IsBoolean() awaitPropagation?: boolean;
}

/**
 * CCC authorization integration — NOT upstream Docmost code (#616).
 *
 * `POST /api/pages/idempotent-create` — the native `POST /api/pages/create`, keyed so that a retry after a relay
 * failure that followed the commit returns the page it already created instead of creating a duplicate. The
 * platform's Redis claim cannot know the outcome in that window; the ledger row (`IdempotencyLedgerService`)
 * commits in the SAME transaction as the page:
 *
 *   native preamble (REPLICATED, pinned by conditional-page-ops.tripwire.spec.ts) → parse the content → slot (≤2 per
 *   process, ≤2s wait) → BEGIN → SET LOCAL lock/statement timeouts → reserve the key
 *     fresh    → PageService.create(…, trx) → complete(slot, page.id) → COMMIT → view check → PAGE_CREATED audit
 *     replay   → read the page it created → COMMIT → view check (no create, no audit, no watcher, no event)
 *     mismatch → 409 `idempotency_key_reused`, nothing written
 *
 * - The native preamble runs on a replay too: returning the page requires the same authority a fresh create would
 *   (a replay after the caller lost the parent/space is refused like the create, never answered from the ledger).
 * - The content is parsed BEFORE the transaction (an HTML/Markdown import can take a while and must not hold a
 *   pooled connection or row lock), then handed to `PageService.create` as canonical JSON, which it only re-validates.
 * - `PageService.create` reads the parent and the next position through its own `this.db` (a second pooled
 *   connection, outside our snapshot). That matches the native route's reads; the per-process slot cap bounds the
 *   extra connections.
 * - The view check and the audit run after the commit, exactly as the native route orders them (the PDP's #524 lineage
 *   read needs the committed page). The replayed page is the page's CURRENT state, re-authorized for this caller.
 * - A create under a restricted section (#625/#1172, `create-under-parent.ts`) restricts the new page in this same
 *   transaction. After the commit, outside it, the create settles the PDP and writes its one `page.restricted` audit
 *   row, then answers `Authz-Propagation`; when the settle is not confirmed it skips the view check (which could only
 *   refuse a page the PDP has not placed) and answers the committed row with `permissions { canEdit: true,
 *   hasRestriction: true }` (the creator's writer grant written with it) and `pending`, never a 403 for a page that
 *   exists. A replay of a restricted page settles too (no audit), so the view check — and the platform's own replay
 *   check after it — read the projected page; a replay is still refused when that check refuses. One exception, the
 *   replay of the caller's OWN restricted create while the settle is still pending: when the page is unmoved
 *   (`isUnmovedCreate`) and its restriction is still the one that create wrote (`replayAcl`: the caller restricted it
 *   and holds their own writer grant), it answers as the first time did (`pending`, no view check), never a 403 for a
 *   page that exists. Anything else changed since is view-checked.
 * - A FRESH create whose view check the PDP could not answer (a 503 after the commit) answers the committed row with
 *   those same pending permissions and `pending`, and is audited; a replay's 503 passes through.
 * - An open create (and the replay of an open page) settles best effort at the same point (`settleOpenCreate`), so
 *   the caller's next request finds the page placed; it answers `Authz-Propagation: confirmed|pending` (none when the
 *   settle is switched off, or when the caller sent `awaitPropagation: false`) and changes nothing else.
 * - The relay budget (`armRelayDeadline`, armed first) bounds a fresh create's settle, open or restricted, so that the
 *   view check after it still fits (`viewCheckReserveMs`); a restricted settle it cuts short is `pending`, answered as
 *   above, never a 403. A replay settles unbudgeted: a replay cut short would be view-checked before the PDP placed
 *   the page.
 *
 * A NORMAL relayed route under `JwtAuthGuard` as the caller's own (shadow) user, like `conditional-update`; 404 unless
 * `AUTHZ_MODE=remote` (the ledger exists only there). Keeps the upstream `{ data, success }` envelope; the body is the
 * native create's plus `replayed`. Busy SQLSTATEs and a full slot → 503 `engine_busy`.
 */
@UseGuards(RemoteOnlyGuard, JwtAuthGuard)
@Controller('pages')
export class IdempotentPageCreateController {
  private readonly logger = new Logger(IdempotentPageCreateController.name);
  private readonly slots = new OpSemaphore(IDEMPOTENT_CREATE_MAX_CONCURRENT, IDEMPOTENT_CREATE_SLOT_WAIT_MS);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly pageRepo: PageRepo,
    private readonly pageService: PageService,
    private readonly pageAccessService: PageAccessService,
    private readonly spaceAbility: SpaceAbilityFactory,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
    private readonly ledger: IdempotencyLedgerService,
  ) {}

  /** Replicates `PageController.create`, keyed. */
  @HttpCode(HttpStatus.OK)
  @Post('idempotent-create')
  async create(
    @Body() dto: IdempotentCreatePageDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    armRelayDeadline(reply);
    // Transport fields never reach PageService.create.
    const { idempotencyKey, idempotencyNamespace, fingerprint, awaitPropagation, ...createPageDto } = dto;
    const settleOpen = (remainingMs?: number): Promise<Propagation | undefined> =>
      awaitPropagation === false ? Promise.resolve(undefined) : settleOpenCreate(remainingMs);

    if (createPageDto.parentPageId) {
      // Creating under a parent page - check edit permission on parent
      const parentPage = await this.pageRepo.findById(createPageDto.parentPageId);
      if (!parentPage || parentPage.deletedAt || parentPage.spaceId !== createPageDto.spaceId) {
        throw new NotFoundException('Parent page not found');
      }
      await this.pageAccessService.validateCanEdit(parentPage, user);
    } else {
      // Creating at root level - require space-level permission
      const ability = await this.spaceAbility.createForUser(user, createPageDto.spaceId);
      if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
        throw new ForbiddenException();
      }
    }

    const toCreate = await this.parsedBeforeTx(createPageDto);

    const { page, replayed } = await this.guarded(async (trx) => {
      const reservation = await this.ledger.reserve(trx, {
        workspaceId: workspace.id,
        principal: userPrincipal(user.id),
        namespace: idempotencyNamespace,
        op: 'page.create',
        key: idempotencyKey,
        fingerprint,
      });
      if (reservation.outcome === 'mismatch') throw idempotencyKeyReused();
      if (reservation.outcome === 'replay') {
        const existing = await this.pageRepo.findById(reservation.resourceId, { trx });
        if (!existing || existing.workspaceId !== workspace.id) {
          throw new NotFoundException({
            message: 'the page created under this idempotency key no longer exists',
            code: 'idempotency_resource_gone',
          });
        }
        return { page: existing, replayed: true };
      }
      const created = await this.pageService.create(user.id, workspace.id, toCreate, trx);
      await this.ledger.complete(trx, reservation.slot, created.id);
      return { page: created, replayed: false };
    });

    // #625/#1172: after the commit, never inside the transaction (an awaited fence holding an xid stalls the relay).
    const restricted = replayed ? undefined : takeRestrictedCreate(page.id);
    let propagation: Propagation | undefined;
    let ownPendingReplay = false;
    if (restricted) {
      propagation = await finishRestrictedCreate(restricted);
    } else if (replayed) {
      const acl = await this.replayAcl(page.id, user.id);
      if (acl) {
        propagation = await settleRestrictedCreate();
        ownPendingReplay =
          propagation === 'pending' && acl.ownRestrictedCreate && isUnmovedCreate(page, createPageDto, user.id);
      } else {
        propagation = await settleOpen();
      }
    } else {
      propagation = await settleOpen(relayRemainingMs(viewCheckReserveMs()));
    }
    if (propagation && reply && !reply.sent) reply.header(AUTHZ_PROPAGATION_HEADER, propagation);

    let permissions: { canEdit: boolean; hasRestriction: boolean };
    if ((restricted && propagation === 'pending') || ownPendingReplay) {
      permissions = { ...PENDING_CREATE_PERMISSIONS };
    } else {
      try {
        const { canEdit, hasRestriction } = await this.pageAccessService.validateCanViewWithPermissions(page, user);
        permissions = { canEdit, hasRestriction };
      } catch (err) {
        // A fresh create committed, so a view check the PDP could not answer is answered pending, never the "nothing
        // changed" 503. A replay changed nothing: its 503 stands (answering it would disclose the page's state).
        if (replayed || !viewCheckUndecided(err)) throw err;
        this.logger.warn(
          `CREATE_VIEW_UNDECIDED_ANSWERED_PENDING route=keyed pageId=${page.id}: the PDP could not answer the view ` +
            'check of a page this request committed; answered with Authz-Propagation: pending',
        );
        permissions = { ...PENDING_CREATE_PERMISSIONS };
        if (reply && !reply.sent) reply.header(AUTHZ_PROPAGATION_HEADER, 'pending');
      }
    }

    if (replayed) {
      this.logger.log(`IDEMPOTENT_CREATE_REPLAYED page=${page.id}: returned the page this key created; nothing re-run`);
    } else {
      this.auditService.log(pageCreatedAudit(page));
    }

    // #716: no echo. The native create converts the new page back to the request's `format` on the event loop (~1 s
    // a MiB, a DOM per call), and the only caller (the platform) reads the page back instead. The content answered is
    // the canonical JSON that was stored, whatever `format` the request was written in.
    return { ...page, permissions, replayed };
  }

  /**
   * The replayed page's own restriction now (read on the pool, after the commit), or `undefined` when it has none.
   * `ownRestrictedCreate`: the restriction is still the one this caller's restricted create wrote — they restricted it
   * and still hold their own writer grant on it.
   */
  private async replayAcl(pageId: string, userId: string): Promise<{ ownRestrictedCreate: boolean } | undefined> {
    const row = await this.db
      .selectFrom('pageAccess as pa')
      .select((eb) => [
        'pa.creatorId',
        eb
          .exists(
            eb
              .selectFrom('pagePermissions as pp')
              .select('pp.id')
              .whereRef('pp.pageAccessId', '=', 'pa.id')
              .where('pp.userId', '=', userId)
              .where('pp.role', '=', 'writer'),
          )
          .as('ownWriter'),
      ])
      .where('pa.pageId', '=', pageId)
      .executeTakeFirst();
    if (!row) return undefined;
    return { ownRestrictedCreate: row.creatorId === userId && !!row.ownWriter };
  }

  /**
   * The content parsed to canonical JSON before any transaction, under the SAME condition `PageService.create` parses
   * it (`content && format`, tripwire-pinned): `create` then only re-validates JSON, and stores exactly what the
   * native route would. Anything else passes through untouched (an empty content creates a page without content, as
   * native).
   */
  private async parsedBeforeTx(dto: CreatePageDto): Promise<CreatePageDto> {
    if (!(dto?.content && dto?.format)) return dto;
    const content = await this.pageService.parseProsemirrorContent(dto.content, dto.format);
    return { ...dto, content, format: 'json' };
  }

  /**
   * One slot, one bounded transaction; busy SQLSTATEs and a full slot become a retryable 503. Every other error passes
   * through unchanged and the transaction rolls back — so a failed create leaves neither a page nor a ledger row.
   */
  private async guarded<T>(fn: (trx: KyselyTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.slots.run(() =>
        executeTx(this.db, async (trx) => {
          await boundLedgerTx(trx);
          return fn(trx);
        }),
      );
    } catch (err) {
      const busy = toEngineBusy(err);
      if (busy) {
        this.logger.warn(
          `IDEMPOTENT_CREATE_BUSY code=${(err as { code?: string }).code ?? (err as Error).name}: answered 503 engine_busy`,
        );
        throw busy;
      }
      throw err;
    }
  }
}
