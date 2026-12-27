import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { Page, User } from '@docmost/db/types/entity.types';
import { CursorPaginationResult } from '@docmost/db/pagination/cursor-pagination';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { HttpAuthzClient } from '../http-authz.client';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { asEngineBusy, boundWaits, refusal } from '../../service-bridge/resource-version';
import { lockPageAcl } from '../page-restriction/acl-lock';
import { AgentAccessAuditAction, agentAccessAuditPayload } from '../page-restriction/acl-audit';
import { purgeSettleWaitMs } from '../live-access/settle';
import { settleBestEffort } from '../live-access/widening-settle';
import { deleteAgentOptIns, touchPageAccess } from './agent-access.sql';
import { DEFAULT_AGENT_OPTIN_PAGE, ListAgentOptInsDto } from './dto';

/** The 409 code `enable` answers while a space admin's veto stands (frozen contract, #1180). */
export const AGENT_ACCESS_VETOED_CODE = 'agent_access_vetoed';

/** `POST /api/pages/agent-access/info`, exactly (frozen contract, #1180). Only the caller's own state. */
export interface AgentAccessInfo {
  /** The page carries its own restriction and the caller can view it: they may opt in (unless vetoed). */
  applicable: boolean;
  optedIn: boolean;
  vetoed: boolean;
  /** The caller may set or clear the veto here (space admin, page restricted). */
  canManageVeto: boolean;
}

/** One person who opted in, as the admin list shows them: no e-mail. */
export interface AgentOptInView {
  userId: string;
  name: string;
  avatarUrl: string | null;
}

/** A widening write's settle verdict: `confirmed` or `pending` once applied, undefined when it changed nothing. */
export type Propagation = 'confirmed' | 'pending' | undefined;

const READ_UNAVAILABLE = 'authorization is unavailable; the agent access could not be read — retry';
const WRITE_UNAVAILABLE = 'authorization is unavailable; the agent access was not changed — retry';

const notRestricted = () => refusal(new BadRequestException('page is not restricted'), 'not_restricted');
const vetoed = () =>
  refusal(
    new ConflictException({
      code: AGENT_ACCESS_VETOED_CODE,
      message: 'AI agent access is turned off for this page by the person who manages its access.',
    }),
    AGENT_ACCESS_VETOED_CODE,
  );
/** Not found and cannot view answer the same 404 (no existence oracle). */
const pageNotFound = () => new NotFoundException('page not found');

/**
 * CCC authorization integration — NOT upstream Docmost code (#1180, ADR 0064).
 *
 * A person's per-page opt-in that lets their own AI agent (the MCP connector acting for them) reach a restricted
 * page they can view, and the page-level veto a space admin sets. The fork holds the state; the platform's page
 * projector reads it through `pages/state` (`agentOptInUserIds`) and is the only writer of `page#agent_optin`.
 *
 *  - enable: the session user, the page itself restricted and not vetoed (409 `agent_access_vetoed`), and their
 *    live PDP `page#view` (a direct, group or binding holder all qualify; no answer → 503). Stepped up (`agentAccess`).
 *  - disable: the session user's own row only, no PDP call (works during a PDP outage). A narrowing route [I109].
 *  - veto set / clear: `space#administer`, as every page ACL write. Set deletes the page's opt-ins in the same
 *    transaction (so clearing it re-widens nothing) and is a narrowing route; clear is stepped up.
 *  - info: the caller's own state only; "cannot view" and "not found" are the same 404. list: admins only, no e-mail.
 *
 * Every write is one transaction under the page's ACL lock (`lockPageAcl`, [I94]), and an applied one touches
 * `page_access.updated_at` (exactly one outbox row, the projector's refresh signal) and emits one ids-only audit row
 * after the commit. A no-op writes nothing. Opt-in and veto are not in the ACL `version` (`aclVersionOf`). All four
 * writes are browser-only (`BrowserSessionGuard` on the controllers). Remote mode only.
 */
@Injectable()
export class PageAgentAccessService {
  private readonly logger = new Logger(PageAgentAccessService.name);
  private readonly settleMs = purgeSettleWaitMs();

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly pageRepo: PageRepo,
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
    private readonly authz: HttpAuthzClient,
    // Optional: the collaboration app reaches AuthzModule with no audit module (as PageRestrictionService).
    @Optional() @Inject(AUDIT_SERVICE) private readonly audit?: IAuditService,
  ) {}

  private subject(user: User) {
    return { provider: 'docmost', externalId: user.id } as const;
  }

  /** The page in the caller's workspace, else the 404 every "not yours to see" shares. */
  private async findPage(pageId: string, user: User): Promise<Page> {
    if (this.mode !== 'remote') throw new NotFoundException();
    const page = await this.pageRepo.findById(pageId);
    if (!page || page.workspaceId !== user.workspaceId) throw pageNotFound();
    return page;
  }

  /** `space#administer` on the page's space, as `PageRestrictionService.authorize` (404 / 403 / 503). */
  private async authorizeAdmin(pageId: string, user: User, unavailable: string): Promise<Page> {
    const page = await this.findPage(pageId, user);
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'administer', resourceType: 'space', resourceId: page.spaceId },
    ]);
    if (!res || res.length !== 1) throw new ServiceUnavailableException(unavailable);
    if (res[0] !== true) throw new ForbiddenException('only a space admin may manage AI agent access');
    return page;
  }

  /** One ACL transaction on `pageId`: bounded waits, then the ACL lock FIRST ([I94]); a timeout is 503 engine_busy. */
  private async aclTx<T>(pageId: string, fn: (trx: KyselyTransaction) => Promise<T>): Promise<T> {
    try {
      return await executeTx(this.db, async (trx) => {
        await boundWaits(trx);
        await lockPageAcl(trx, pageId);
        return fn(trx);
      });
    } catch (err) {
      const busy = asEngineBusy(err);
      if (busy) {
        this.logger.warn(`PAGE_AGENT_ACCESS_BUSY code=${(err as { code?: string }).code}: answered 503 engine_busy`);
        throw busy;
      }
      throw err;
    }
  }

  /** The page's own restriction row and its veto, read under the lock (plain reads: no xid). */
  private async restrictionOf(trx: KyselyTransaction, page: Page): Promise<{ accessId: string | null; vetoed: boolean }> {
    const row = await sql<{ accessId: string; vetoed: boolean }>`
      select pa.id as access_id, exists (select 1 from ccc_page_agent_veto v where v.page_access_id = pa.id) as vetoed
        from page_access pa where pa.page_id = ${page.id} and pa.workspace_id = ${page.workspaceId}
    `.execute(trx);
    const r = row.rows[0];
    return r ? { accessId: r.accessId, vetoed: r.vetoed === true } : { accessId: null, vetoed: false };
  }

  /** Enable: the PDP view check runs before the transaction, so it never holds the ACL lock across an HTTP call. */
  async enableAgentAccess(pageId: string, user: User): Promise<Propagation> {
    const page = await this.findPage(pageId, user);
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'view', resourceType: 'page', resourceId: page.id },
    ]);
    if (!res || res.length !== 1) throw new ServiceUnavailableException(WRITE_UNAVAILABLE);
    if (res[0] !== true) throw pageNotFound();
    const applied = await this.aclTx(page.id, async (trx) => {
      const { accessId, vetoed: isVetoed } = await this.restrictionOf(trx, page);
      if (!accessId) throw notRestricted();
      if (isVetoed) throw vetoed();
      const ins = await sql`
        insert into ccc_page_agent_optin (page_access_id, user_id) values (${accessId}, ${user.id})
        on conflict do nothing
      `.execute(trx);
      if (Number(ins.numAffectedRows ?? 0) === 0) return false;
      await touchPageAccess(trx, accessId);
      return true;
    });
    if (!applied) return undefined;
    this.emitAudit('enable', page);
    return this.settleWidening('the AI agent opt-in is saved');
  }

  /**
   * Disable: the caller's own row, found through the page's restriction in their workspace. No PDP call and no
   * existence oracle: a page that does not exist, is not restricted or has no opt-in of theirs is the same no-op.
   */
  async disableAgentAccess(pageId: string, user: User): Promise<void> {
    if (this.mode !== 'remote') throw new NotFoundException();
    const removed = await this.aclTx(pageId, async (trx) => {
      const row = await sql<{ accessId: string; spaceId: string }>`
        select pa.id as access_id, p.space_id
          from page_access pa join pages p on p.id = pa.page_id
         where pa.page_id = ${pageId} and pa.workspace_id = ${user.workspaceId}
           and exists (select 1 from ccc_page_agent_optin o where o.page_access_id = pa.id and o.user_id = ${user.id})
      `.execute(trx);
      const hit = row.rows[0];
      if (!hit) return null;
      if ((await deleteAgentOptIns(trx, hit.accessId, [user.id])) === 0) return null;
      await touchPageAccess(trx, hit.accessId);
      return { id: pageId, spaceId: hit.spaceId };
    });
    if (removed) this.emitAudit('disable', removed);
  }

  /** Veto set: refuses every opt-in on the page, and deletes the existing ones in the same transaction. */
  async setAgentVeto(pageId: string, user: User): Promise<void> {
    const page = await this.authorizeAdmin(pageId, user, WRITE_UNAVAILABLE);
    const result = await this.aclTx(page.id, async (trx) => {
      const { accessId, vetoed: isVetoed } = await this.restrictionOf(trx, page);
      if (!accessId) throw notRestricted();
      const removed = await sql`delete from ccc_page_agent_optin where page_access_id = ${accessId}`.execute(trx);
      const optInsRemoved = Number(removed.numAffectedRows ?? 0);
      if (!isVetoed) {
        await sql`insert into ccc_page_agent_veto (page_access_id, set_by_id) values (${accessId}, ${user.id})`.execute(trx);
      }
      if (isVetoed && optInsRemoved === 0) return null;
      await touchPageAccess(trx, accessId);
      return { optInsRemoved };
    });
    if (result) this.emitAudit('veto_set', page, result.optInsRemoved);
  }

  /** Veto clear: people may opt in again; no opt-in comes back by itself. A page without a veto is a no-op. */
  async clearAgentVeto(pageId: string, user: User): Promise<Propagation> {
    const page = await this.authorizeAdmin(pageId, user, WRITE_UNAVAILABLE);
    const applied = await this.aclTx(page.id, async (trx) => {
      const { accessId, vetoed: isVetoed } = await this.restrictionOf(trx, page);
      if (!accessId || !isVetoed) return false;
      await sql`delete from ccc_page_agent_veto where page_access_id = ${accessId}`.execute(trx);
      await touchPageAccess(trx, accessId);
      return true;
    });
    if (!applied) return undefined;
    this.emitAudit('veto_clear', page);
    return this.settleWidening('the AI agent veto is cleared');
  }

  /** The caller's own state, exactly {@link AgentAccessInfo}. One strict PDP read; no answer → 503. */
  async info(pageId: string, user: User): Promise<AgentAccessInfo> {
    const page = await this.findPage(pageId, user);
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'view', resourceType: 'page', resourceId: page.id },
      { permission: 'administer', resourceType: 'space', resourceId: page.spaceId },
    ]);
    if (!res || res.length !== 2) throw new ServiceUnavailableException(READ_UNAVAILABLE);
    const [canView, isAdmin] = res;
    if (canView !== true && isAdmin !== true) throw pageNotFound();
    const row = await sql<{ restricted: boolean; vetoed: boolean; optedIn: boolean }>`
      select true as restricted,
             exists (select 1 from ccc_page_agent_veto v where v.page_access_id = pa.id) as vetoed,
             exists (select 1 from ccc_page_agent_optin o where o.page_access_id = pa.id and o.user_id = ${user.id}) as opted_in
        from page_access pa where pa.page_id = ${page.id} and pa.workspace_id = ${page.workspaceId}
    `.execute(this.db);
    const r = row.rows[0];
    const restricted = r?.restricted === true;
    return {
      applicable: restricted && canView === true,
      optedIn: restricted && r.optedIn === true,
      vetoed: restricted && r.vetoed === true,
      canManageVeto: restricted && isAdmin === true,
    };
  }

  /** Admins only: who opted in on this page, keyset-paged by user id. Deleted accounts are left out. */
  async listOptIns(dto: ListAgentOptInsDto, user: User): Promise<CursorPaginationResult<AgentOptInView>> {
    const limit = dto.limit ?? DEFAULT_AGENT_OPTIN_PAGE;
    if (dto.cursor !== undefined && decodeOptInCursor(dto.cursor) === null) throw new BadRequestException('invalid cursor');
    const page = await this.authorizeAdmin(dto.pageId, user, READ_UNAVAILABLE);
    const after = dto.cursor === undefined ? null : decodeOptInCursor(dto.cursor);
    const res = await sql<AgentOptInView>`
      select u.id as user_id, u.name, u.avatar_url
        from page_access pa
        join ccc_page_agent_optin o on o.page_access_id = pa.id
        join users u on u.id = o.user_id
       where pa.page_id = ${page.id} and pa.workspace_id = ${page.workspaceId} and u.deleted_at is null
         ${after === null ? sql`` : sql`and u.id > ${after}::uuid`}
       order by u.id
       limit ${limit + 1}
    `.execute(this.db);
    const rows = res.rows.slice(0, limit);
    const hasNextPage = res.rows.length > limit;
    const hasPrevPage = after !== null;
    return {
      items: rows.map((r): AgentOptInView => ({ userId: r.userId, name: r.name ?? '', avatarUrl: r.avatarUrl ?? null })),
      meta: {
        limit,
        hasNextPage,
        hasPrevPage,
        nextCursor: hasNextPage && rows.length > 0 ? encodeOptInCursor(rows[rows.length - 1].userId) : null,
        prevCursor: hasPrevPage && rows.length > 0 ? encodeOptInCursor(rows[0].userId) : null,
      },
    };
  }

  /** The best-effort `widen` settle after enable and clear: whether the PDP enforces the new opt-in yet. */
  private settleWidening(committed: string): Promise<Propagation> {
    return settleBestEffort(this.authz, this.db, {
      settleMs: this.settleMs,
      logToken: 'PAGE_AGENT_ACCESS_SETTLE_PENDING',
      logger: this.logger,
      committed,
      purpose: 'widen',
    });
  }

  /** Hand one row to the sink after the commit, fire-and-forget: a sink that throws is logged, never surfaced. */
  private emitAudit(action: AgentAccessAuditAction, page: Pick<Page, 'id' | 'spaceId'>, optInsRemoved?: number): void {
    if (!this.audit) return;
    const row = agentAccessAuditPayload(action, page, optInsRemoved);
    try {
      void Promise.resolve(this.audit.log(row)).catch((err) => this.auditFailed(action, err));
    } catch (err) {
      this.auditFailed(action, err);
    }
  }

  private auditFailed(action: AgentAccessAuditAction, err: unknown): void {
    this.logger.warn(`PAGE_AGENT_ACCESS_AUDIT_FAILED action=${action}: ${(err as Error)?.message ?? String(err)}`);
  }
}

/** The keyset cursor, in Docmost's own encoding (base64url of `userId=<uuid>`). */
function encodeOptInCursor(userId: string): string {
  return Buffer.from(new URLSearchParams({ userId }).toString(), 'utf8').toString('base64url');
}

/** A cursor `listOptIns` issued, else null. */
function decodeOptInCursor(cursor: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return null;
  const entries = [...new URLSearchParams(Buffer.from(cursor, 'base64url').toString('utf8')).entries()];
  if (entries.length !== 1 || entries[0][0] !== 'userId') return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entries[0][1]) ? entries[0][1] : null;
}
