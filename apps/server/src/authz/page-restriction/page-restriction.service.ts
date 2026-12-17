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
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { InsertablePagePermission, Page, User } from '@docmost/db/types/entity.types';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../../core/casl/interfaces/space-ability.type';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { HttpAuthzClient } from '../http-authz.client';
import { WsService } from '../../ws/ws.service';
import {
  AddPagePermissionDto,
  DEFAULT_GRANT_PAGE,
  ListPageGrantsDto,
  PageGrantRole,
  RemovePagePermissionDto,
  RestrictionPreviewDto,
  UpdatePagePermissionDto,
} from './dto';
import { ancestorLineageRestricted, firstUnrestrictedChild } from './restriction-predicates';
import {
  CursorPaginationResult,
  emptyCursorPaginationResult,
} from '@docmost/db/pagination/cursor-pagination';
import {
  asEngineBusy,
  assertExpectedVersion,
  boundWaits,
  engineBusy,
  PreviewOutcome,
  PreviewRollback,
  refusal,
  refusalCodeOf,
} from '../../service-bridge/resource-version';
import { AclEffect, AclState, aclVersionOf, diffAcl, isNoop, noEffect, readAclState } from './acl-state';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { AuditLogPayload } from '../../common/events/audit-events';
import {
  ACL_ADMIN_OVERRIDE_LOG_TOKEN,
  AclAuditAction,
  aclAdminOverridePayload,
  aclAuditPayload,
  aclRefusalAuditPayload,
} from './acl-audit';
import {
  ceilingPermission,
  ceilingUnconfirmed,
  CeilingDecision,
  grantExceedsActor,
  groupGrantNotAllowed,
  listRestrictedPagesWithGroupGrants,
  localRoleOf,
  RestrictedGroupGrantPage,
  roleCovers,
  roleRank,
} from './grant-ceiling';
import { purgeSettleWaitMs, settle } from '../page-delete/page-delete-decision';
import { CYCLE_LOCK_CLASS } from '../../service-bridge/page-cycle-guard.installer';
import { UserRole } from '../../common/helpers/types/permission';
import { afterNarrowingSettle } from '../live-access/after-narrowing-settle';

/** A1 (#486): the 403 body carries a machine-readable `code`, the same one rule M uses on the bridge. */
const selfGrant = () =>
  refusal(
    new ForbiddenException({
      code: 'self_grant',
      message:
        'you cannot grant yourself, or a group you belong to, access to a page; another administrator must do this',
    }),
    'self_grant',
  );

/**
 * #616: the first half of the per-page ACL lock `pg_advisory_xact_lock(PAGE_ACL_LOCK_CLASS, hashtext(pageId))` — the
 * same two-int4 key form as the #485/#545 guards' per-workspace `(CYCLE_LOCK_CLASS = 485485, hashtext(ws))`, in a
 * class of its own (the single-bigint install locks live in a separate key space). Two pages whose ids collide in
 * `hashtext` only serialize; a transaction never takes two of these, so a collision cannot deadlock.
 */
export const PAGE_ACL_LOCK_CLASS = 616616;

/** #1172: the Access tab's restriction summary (`POST /api/pages/permission-info`). */
export interface PageRestrictionInfo {
  /** The page carries a `page_access` row of its own. */
  hasDirectRestriction: boolean;
  /** An ancestor is restricted, or the lineage walk could not finish (fails closed). Never names the ancestor. */
  hasInheritedRestriction: boolean;
  /** The caller's own page access (one strict PDP read); `canManage` is what `authorize` just proved. */
  userAccess: { canView: boolean; canEdit: boolean; canManage: true };
  /** A direct child (trashed included) has no restriction of its own: restrict answers 409 `hides_subpages`. */
  hasUnrestrictedSubpages: boolean;
}

/** #1172: one grant as the Access tab lists it — no e-mail address, no group member count. */
export type PageGrantView =
  | { id: string; name: string; avatarUrl: string | null; type: 'user'; role: string; createdAt: Date }
  | { id: string; name: string; isDefault: boolean; type: 'group'; role: string; createdAt: Date };

/** `expectedVersion` for an ACL write: the page ACL version (`GET …/permissions` `version`), or `"*"`. */
export interface AclWriteOptions {
  expectedVersion?: string;
}

/** What an ACL write answers: the ACL's version AFTER the write (the next write's `expectedVersion`) and its effect. */
export interface AclWriteResult {
  version: string;
  effect: AclEffect;
}

/** What a preview answers. `version` is the CURRENT version (nothing was written). */
export interface AclPreviewResult {
  outcome: PreviewOutcome;
  code?: string;
  version: string;
  effect: AclEffect;
}

interface RunOptions {
  expectedVersion?: string;
  preview?: boolean;
  /** Set by `authorize` once the page is loaded and the actor passed the gate: what a refusal-audit row names. */
  page?: Page;
}

/**
 * #797 INV-4: what the ceiling learns BEFORE the ACL lock — never page-level facts (those are decided under the lock).
 * Remote: the human's `space#view` (page access needs it) and `workspace#admin_cascade`; native: the actor passed
 * `authorize` (space admin ⊇ view), and the admin disjunct is upstream's workspace owner/admin role.
 */
interface CeilingInputs {
  spaceView: boolean;
  admin: boolean;
}

interface AclRun {
  outcome: 'applied' | 'noop';
  version: string;
  versionBefore: string;
  effect: AclEffect;
  page: Page;
  /** Set by a restrict that wrote: the space whose socket.io restriction cache is dropped after the commit. */
  invalidateSpace?: string;
  /** #797: set by a grant (add, or an update that raises) once INV-4 passed — `settle` audits an admin override. */
  ceiling?: CeilingDecision;
}

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The page-restriction WRITE feature (Docmost gates this behind EE and does not vendor the server
 * half here). It only writes Docmost's own `page_access` / `page_permissions` tables via the existing
 * repo methods; the platform's DB-trigger outbox then projects the change to SpiceDB (`#restricted` /
 * `#viewer` / `#editor`) — so NO SpiceDB/policy logic lives here. Managing restrictions is gated on
 * space-admin: the PDP's `space#administer` in remote mode (#542), `Manage` on space Settings in native mode.
 *
 * Self-dealing (#486, #673) — restriction management must never become a way to reach content the actor could not
 * already see, on ANY path (a raw native `/api/pages/*` call and the platform relay both land here), in either mode:
 *   - A1: a grant or re-role that names the actor, or a group the actor is in, is refused (403 `self_grant`);
 *     revoking your own grant stays allowed.
 *   - A2: restrict keeps only the access the actor already had — the auto-grant role is decided from a STRICT
 *     PDP read before anything is written (remote mode; native keeps upstream's writer self-grant).
 *   - A3: EVERY unrestrict is refused unless the actor can edit the page (403 `actor_cannot_edit`) and no direct
 *     sub-page is unrestricted (409 `exposes_subpages`: it would be exposed). Decided here, server-side, never by a
 *     client flag: `requireActorCoverage` is accepted and ignored (dto.ts). There is no admin bypass — a space
 *     admin is not a page editor; otherwise any space admin, even a view-less one, could declassify a page they
 *     cannot see to the whole space (#673).
 * No restrict or unrestrict leaves a page visible to nobody (#1172). A page's own restriction replaces its ancestors'
 * (grants are page-local), so a page without one under a restricted lineage has no grant that can open it:
 *   - restrict is refused (409 `hides_subpages`) while a direct sub-page, trashed included, has no restriction of its
 *     own — restrict bottom-up;
 *   - unrestrict is refused (409 `hides_page`) while an ancestor is restricted or the lineage walk is incomplete —
 *     lift top-down.
 * Both are decided in the write's transaction under its lock, by `restriction-predicates.ts`, which the Access tab's
 * read (`restrictionInfo`) and A3's `exposes_subpages` share.
 * Recovering a page nobody can manage is a two-identity re-grant, never a one-admin lift: a space or workspace
 * admin grants writer to a DIFFERENT admin (A1 refuses a self-grant), who lifts or edits it under A3; the binding is
 * removed afterwards, and every step is audited (ADR 0025, #673/#504 amendment).
 * The PDP is only ever asked space administer/view/edit, workspace admin_cascade and page view/edit here — never
 * `locked` (issue 499).
 *
 * Versioned writes (#616): each of the five writes is ONE transaction under a per-page ACL lock (`aclTx`), with every
 * repo write passed that transaction, so a write lands whole or not at all — outbox rows included, since the capture
 * trigger writes them in the same transaction. Inside it the ACL is re-read, its version compared with the caller's
 * optional `expectedVersion` (412 `precondition_failed`, nothing changed), and the write re-validated against what
 * the lock now protects (still restricted, grant still there, A3's children). The PDP reads (A2, A3, INV-4's inputs)
 * and the A1 group probe stay BEFORE the lock. The one exception is INV-4's page-level read (#797), which must follow
 * a settle fence read under the lock; it runs only when the actor's own rows do not decide, while the transaction
 * holds no xid (see `decideCeiling`). Each write answers the ACL's new `version` and its `effect`; `preview` runs the
 * same code and rolls it back.
 *
 * Audit (#503): each APPLIED write emits exactly one domain-audit row (`acl-audit.ts`: upstream event names, ids and
 * roles only, `metadata.surface: 'engine'`) after its transaction commits. A write REFUSED as self-dealing
 * (`self_grant`, `actor_cannot_edit`; #673; `grant_exceeds_actor`, #797) emits exactly one `page.acl_write_refused`
 * row instead (ids only), and still answers its 403. A no-op, any other refusal, a busy or failed transaction and a
 * preview emit nothing; a broken audit sink never fails a committed write and never changes a refusal.
 *
 * Grant ceilings (#797, ADR 0025), on every path that lands here (the native route and the platform relay, which calls
 * the same route as the relayed human — the fork cannot tell them apart, so nothing here depends on which it is), real
 * or preview:
 *   - INV-4 (A4): a grant never exceeds the acting human. Granting reader needs their own page `view`, granting writer
 *     (add, or an update that RAISES reader → writer) needs page `edit` — or the workspace-admin disjunct
 *     (`workspace#admin_cascade`; native: upstream's owner/admin role). Refused: 403 `grant_exceeds_actor`, audited
 *     `page.acl_write_refused`. A grant that passes ONLY through the admin disjunct is applied and audited a second
 *     time as `page.acl_admin_override_grant` (log token `PAGE_ACL_ADMIN_OVERRIDE`). Lowering and removal stay open.
 *     See `decideCeiling` for how it is decided (local rows under the lock first; the PDP after a settle fence).
 *   - INV-6: a restricted page takes per-user grants only: a group on an add, or a group raise, is 400
 *     `group_grant_not_allowed_on_restricted_page` (the default group included — INV-5). Existing group grants are
 *     grandfathered: they keep resolving (and count as the actor's own access above), and can be lowered or removed.
 */
@Injectable()
export class PageRestrictionService {
  private readonly logger = new Logger(PageRestrictionService.name);
  /** #797: the settle wait for INV-4's page-level PDP read — the same knob and cap as the remote purge's fence. */
  private readonly settleMs = purgeSettleWaitMs();

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly pageRepo: PageRepo,
    private readonly pagePermissionRepo: PagePermissionRepo,
    private readonly spaceAbility: SpaceAbilityFactory,
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
    private readonly authz: HttpAuthzClient,
    // #501: `settle` drops the socket.io plane's "does this space have ANY restriction" cache entry (see there).
    // Optional because the collaboration app (CollabAppModule) reaches this module through DatabaseModule →
    // AuthzModule but mounts no WsModule, so a required token would break collab boot; the web app's @Global
    // WsModule always provides it (page-restriction.module.spec.ts compiles the module without it).
    @Optional() private readonly wsService?: WsService,
    // #503: the domain-audit sink. Optional because the collaboration app (CollabAppModule) reaches this module
    // through DatabaseModule → AuthzModule but mounts no audit module, so a required token would break collab boot.
    // The web app's @Global PlatformAuditModule always provides it (page-restriction.module.spec.ts pins both).
    @Optional() @Inject(AUDIT_SERVICE) private readonly audit?: IAuditService,
  ) {}

  private subject(user: User) {
    return { provider: 'docmost', externalId: user.id } as const;
  }

  /** A1: refuse a grant whose grantees include the actor (any case) or a group the actor belongs to. */
  private async refuseSelfGrant(user: User, userIds: string[], groupIds: string[]): Promise<void> {
    const me = user.id.toLowerCase();
    if (userIds.some((id) => id.toLowerCase() === me)) throw selfGrant();
    if (groupIds.length === 0) return;
    const mine = await this.db
      .selectFrom('groupUsers')
      .select('groupId')
      .where('userId', '=', user.id)
      .where('groupId', 'in', groupIds)
      .executeTakeFirst();
    if (mine) throw selfGrant();
  }

  /**
   * A2: the role the actor keeps on a page they are about to restrict — exactly the access they have now.
   * The page has no `page_access` row yet (restrict returns early otherwise), and an unrestricted page cannot
   * hold grants, so inside an unrestricted section the actor's page access IS their space access: space
   * view+edit → writer, view only → reader, neither → none. Under a restricted ancestor nobody but that
   * section's own grantees can see the page, so the actor keeps nothing. `hasRestrictedAncestor` reads the
   * local tables (read-only upstream repo use), so a freshly created page has no projection lag. A PDP error
   * refuses the restrict (503) before anything is written.
   */
  private async retainedRole(page: Page, user: User): Promise<PageGrantRole | null> {
    if (this.mode !== 'remote') return 'writer'; // native standalone: upstream behaviour, unchanged
    if (await this.pagePermissionRepo.hasRestrictedAncestor(page.id)) return null;
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'view', resourceType: 'space', resourceId: page.spaceId },
      { permission: 'edit', resourceType: 'space', resourceId: page.spaceId },
    ]);
    if (!res) {
      throw new ServiceUnavailableException('authorization is unavailable; the page was not restricted — retry');
    }
    const [view, edit] = res;
    return view ? (edit ? 'writer' : 'reader') : null;
  }

  /**
   * A3 (a): may the actor edit the page right now? Remote: a STRICT PDP `page#edit` (no answer → 503, never a
   * guess). Native (no PDP): upstream's own rule — the actor already passed `authorize` (space admin ⊇ space
   * edit), so it reduces to the page-level grant when the page or an ancestor is restricted.
   */
  private async actorCanEdit(page: Page, user: User): Promise<boolean> {
    if (this.mode !== 'remote') {
      const r = await this.pagePermissionRepo.canUserEditPage(user.id, page.id);
      return !r.hasAnyRestriction || r.canEdit;
    }
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'edit', resourceType: 'page', resourceId: page.id },
    ]);
    if (!res) {
      throw new ServiceUnavailableException('authorization is unavailable; the restriction was not removed — retry');
    }
    return res[0];
  }

  /**
   * #797 INV-4, step 1 (BEFORE the ACL lock, so the common path makes no HTTP call while holding it): the facts that do
   * not depend on this page's restriction — they cannot be made stale by a restrict racing the grant.
   *
   * Remote: ONE strict bulk read for the HUMAN, `space#view` + `workspace#admin_cascade` (no answer, or a malformed one
   * → 503 before anything is locked). The admin disjunct is decided on the human ONLY and never intersected with a
   * service-account leg: a recorded exception to the #617 intersection rule (plan §2a; pinned by
   * `page-grant-ceiling.spec.ts`). A delegated caller's service account never holds `admin_cascade` (#506, ADR 0025),
   * so intersecting it would make the disjunct unreachable through the relay, where workspace admins legitimately
   * grant; the override audit row is what makes each such reach visible instead.
   * Native (no PDP): `authorize` already required space admin (⊇ view); the admin disjunct is the workspace
   * owner/admin role, which native mode treats as authority (remote mode never reads `users.role`, #636).
   */
  private async ceilingInputs(page: Page, user: User): Promise<CeilingInputs> {
    if (this.mode !== 'remote') {
      const role = (user as { role?: string | null }).role;
      return { spaceView: true, admin: role === UserRole.OWNER || role === UserRole.ADMIN };
    }
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'view', resourceType: 'space', resourceId: page.spaceId },
      { permission: 'admin_cascade', resourceType: 'workspace', resourceId: page.workspaceId },
    ]);
    if (!res || res.length !== 2) {
      throw new ServiceUnavailableException('authorization is unavailable; the page access was not changed — retry');
    }
    return { spaceView: res[0] === true, admin: res[1] === true };
  }

  /**
   * #797 INV-4, step 2 — INSIDE the ACL transaction, under the page's ACL lock, after the ACL was re-read and BEFORE
   * anything is written. `need` is the role being granted (reader → page `view`, writer → page `edit`).
   *
   *   1. Local rows: the actor's own live grant on this page (direct, or through a group they are in — a grandfathered
   *      group grant counts), read on the locked state. On a restricted page that grant plus `space#view` IS page
   *      access in the schema (`page_grant_* & space->view`; nothing writes `banned`), and it cannot be stale: every
   *      ACL writer of this page waits for the lock. Covers → allowed, with no fence and no further PDP call.
   *   2. No `space#view` and no admin → refused: every page-level path in the schema needs `space->view`.
   *   3. Otherwise the remainder (a page-scoped role binding; or classifying a workspace admin) needs the PDP's
   *      page-level answer, and only AFTER the settle fence: the platform's watermark lags, so a grant racing a
   *      just-committed restriction would otherwise pass on a stale `space->view - locked`. The fence position is the
   *      max COMMITTED outbox position read on this transaction now — after the ACL (so this page's restriction) was
   *      read under the lock: the remote-purge precedent. The transaction holds NO xid here (an advisory lock and reads
   *      only; every write, and update's row lock, comes after this call), so it does not hold the relay back
   *      (AGENTS.md; the pg spec asserts no backend holds an xid while the fence is awaited).
   *      Confirmed → a strict PDP page check: allowed → `page_access`; denied → admin ? `admin_override` : 403.
   *      Not confirmed, or the PDP failed → admin ? `admin_override` marked unconfirmed (audited as an override, never
   *      less) : 503 (`grant_ceiling_unconfirmed`, or the PDP's own 503). A disabled fence (`0`) proves nothing → 403.
   * Native: step 1, else the owner/admin disjunct, else 403 — no PDP, no fence.
   */
  private async decideCeiling(
    trx: KyselyTransaction,
    page: Page,
    user: User,
    state: AclState,
    need: PageGrantRole,
    pre: CeilingInputs,
  ): Promise<CeilingDecision> {
    const local = await localRoleOf(trx, user.id, state.grants);
    if (roleCovers(local, need) && pre.spaceView) return { basis: 'grant', role: need };
    if (this.mode !== 'remote') {
      if (pre.admin) return { basis: 'admin_override', role: need };
      throw grantExceedsActor(need);
    }
    if (!pre.spaceView && !pre.admin) throw grantExceedsActor(need);

    const settled = await settle(this.authz, trx, this.settleMs);
    if (!settled.ok) {
      if (pre.admin) return { basis: 'admin_override', role: need, pageAccessUnconfirmed: true };
      if (settled.reason === 'settle-disabled') throw grantExceedsActor(need);
      this.logger.warn(
        `PAGE_ACL_CEILING_UNCONFIRMED reason=${settled.reason}${settled.position ? ` position=${settled.position}` : ''}: answered 503`,
      );
      throw ceilingUnconfirmed();
    }
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: ceilingPermission(need), resourceType: 'page', resourceId: page.id },
    ]);
    if (!res || res.length !== 1) {
      if (pre.admin) return { basis: 'admin_override', role: need, pageAccessUnconfirmed: true };
      throw new ServiceUnavailableException('authorization is unavailable; the page access was not changed — retry');
    }
    if (res[0] === true) return { basis: 'page_access', role: need };
    if (pre.admin) return { basis: 'admin_override', role: need };
    throw grantExceedsActor(need);
  }

  /**
   * #797 INV-6 report: the grandfathered group grants on restricted pages in `workspaceId` (read-only, keyset-paged),
   * for the console report through a later service-bridge read. No write path calls it.
   */
  async listRestrictedPagesWithGroupGrants(
    workspaceId: string,
    opts: { limit?: number; after?: { pageId: string; groupId: string } } = {},
  ): Promise<RestrictedGroupGrantPage> {
    return listRestrictedPagesWithGroupGrants(this.db, workspaceId, opts);
  }

  /**
   * Load the page and enforce that `user` may manage its restrictions (space admin).
   *
   * Remote: a STRICT PDP `space#administer` on the page's space (no answer → 503, never a guess). The native space
   * role needs `space#view` (`PdpSpaceMemberRepo.getUserSpaceRoles`, #542), so a view-less space admin (a
   * `manage_members`-only binding, ADR 0025) has no CASL role at all; deciding here on `administer` keeps the
   * `/v1` ACL relay (restrict, grant, unrestrict, preview) working for them, as ADR 0025 intends. Self-dealing stays
   * closed by A1–A3 below: A2 retains nothing for an actor without space view, and A3 needs a strict `page#edit`.
   *
   * Native (no PDP): upstream's CASL rule, `Manage` on space Settings, unchanged.
   */
  private async authorize(
    pageId: string,
    user: User,
    run: RunOptions,
    unavailable = 'authorization is unavailable; the page restrictions were not changed — retry',
  ): Promise<Page> {
    const page = await this.pageRepo.findById(pageId);
    if (!page) throw new NotFoundException('page not found');
    if (this.mode === 'remote') {
      const res = await this.authz.tryCheckBulk(this.subject(user), [
        { permission: 'administer', resourceType: 'space', resourceId: page.spaceId },
      ]);
      if (!res) {
        throw new ServiceUnavailableException(unavailable);
      }
      if (res[0] !== true) throw new ForbiddenException('only a space admin may manage page restrictions');
      run.page = page;
      return page;
    }
    const ability = await this.spaceAbility.createForUser(user, page.spaceId);
    if (ability.cannot(SpaceCaslAction.Manage, SpaceCaslSubject.Settings)) {
      throw new ForbiddenException('only a space admin may manage page restrictions');
    }
    run.page = page;
    return page;
  }

  /** A pre-check (outside the transaction, a 400): the write re-checks inside, under the lock. */
  private async requireAccessId(pageId: string): Promise<string> {
    const access = await this.pagePermissionRepo.findPageAccessByPageId(pageId);
    if (!access) throw notRestricted();
    return access.id;
  }

  /**
   * #616: one transaction per ACL write, serialized per page. Lock order (never a cycle with the #545 guards): this
   * page's ACL lock `(PAGE_ACL_LOCK_CLASS, hashtext(pageId))` FIRST — the only lock no guard takes — then, only if the
   * write inserts or updates `page_access` (or is an unrestrict, which takes it itself, #1172), the per-workspace
   * `(CYCLE_LOCK_CLASS, hashtext(ws))` g0 takes, then the foreign-key
   * `FOR KEY SHARE` on the page row, which never conflicts with the `FOR NO KEY UPDATE` a mover holds while it waits
   * for that workspace lock inside g1/g2. Nobody takes the ACL lock after the workspace lock (the guards never take
   * it), so no two transactions can wait on each other in a circle; the pg spec runs a restrict against a concurrent
   * move in the same workspace both ways round.
   *
   * The waits are bounded (`lock_timeout`, `statement_timeout`, set before the first lock); a lock not got in time, a
   * deadlock or a statement timeout is a retryable 503 `engine_busy` and the whole write rolls back. Every read the
   * write depends on runs INSIDE the transaction (never `this.db`, which would take a second pooled connection).
   * A preview runs the same function and rolls it back with a sentinel.
   */
  private async aclTx<T>(pageId: string, preview: boolean, fn: (trx: KyselyTransaction) => Promise<T>): Promise<T> {
    try {
      return await executeTx(this.db, async (trx) => {
        await boundWaits(trx);
        await sql`select pg_advisory_xact_lock(${sql.lit(PAGE_ACL_LOCK_CLASS)}, hashtext(${pageId}::text))`.execute(trx);
        const result = await fn(trx);
        if (preview) throw new PreviewRollback(result);
        return result;
      });
    } catch (err) {
      if (err instanceof PreviewRollback) return err.result as T;
      const busy = asEngineBusy(err);
      if (busy) {
        this.logger.warn(`PAGE_ACL_WRITE_BUSY code=${(err as { code?: string }).code}: answered 503 engine_busy`);
        throw busy;
      }
      throw err;
    }
  }

  /** The ACL as it is committed now (a refusal's current version, an already-restricted page's version). */
  private async committedAcl(pageId: string, workspaceId?: string) {
    const state = await readAclState(this.db, pageId, workspaceId);
    return { state, version: aclVersionOf(pageId, state) };
  }

  /**
   * Make a page restricted, granting the actor the access they already had (A2) so they don't lock themselves
   * out — and nothing more. The role is decided BEFORE any lock or write.
   *
   * #1172 `hides_subpages` (409): refused while a direct child (trashed included) has no restriction of its own. The
   * child's access would come from this page's lock, which no grant on the child can open: nobody could see it.
   * Restrict bottom-up instead. The probe runs AFTER this write's own `page_access` insert, whose g0 trigger takes the
   * per-workspace lock that a re-parent (g2) and the duplicate's copy guard also take, so a child moved or copied in
   * concurrently has either committed (and is seen here) or waits for this transaction; a refusal rolls the insert back.
   */
  async restrict(pageId: string, user: User, opts: AclWriteOptions = {}): Promise<AclWriteResult> {
    return this.write('restrict', { expectedVersion: opts.expectedVersion }, (run) => this.runRestrict(pageId, user, run));
  }

  private async runRestrict(pageId: string, user: User, run: RunOptions): Promise<AclRun> {
    const page = await this.authorize(pageId, user, run);
    if (run.expectedVersion === undefined && (await this.pagePermissionRepo.findPageAccessByPageId(pageId))) {
      // Already restricted: nothing is written and the PDP is not asked.
      const { state, version } = await this.committedAcl(page.id, page.workspaceId);
      return { outcome: 'noop', version, versionBefore: version, effect: noEffect(state), page };
    }
    const retained = await this.retainedRole(page, user);
    return this.aclTx(page.id, !!run.preview, async (trx) => {
      const before = await readAclState(trx, page.id, page.workspaceId);
      const versionBefore = aclVersionOf(page.id, before);
      assertExpectedVersion(run.expectedVersion, versionBefore);
      if (before.restricted) {
        return { outcome: 'noop' as const, version: versionBefore, versionBefore, effect: noEffect(before), page };
      }
      const access = await this.pagePermissionRepo.insertPageAccess(
        {
          pageId: page.id,
          workspaceId: page.workspaceId,
          spaceId: page.spaceId,
          accessLevel: 'members',
          creatorId: user.id,
        },
        trx,
      );
      if (await firstUnrestrictedChild(trx, page.id)) throw hidesSubpages();
      if (retained && access) {
        await this.pagePermissionRepo.insertPagePermissions(
          [{ pageAccessId: access.id, userId: user.id, role: retained, addedById: user.id }],
          trx,
        );
      }
      const after = await readAclState(trx, page.id, page.workspaceId);
      return {
        outcome: 'applied' as const,
        version: aclVersionOf(page.id, after),
        versionBefore,
        effect: { ...diffAcl(before, after), restrictedAfter: true, retainedRole: retained },
        page,
        invalidateSpace: page.spaceId,
      };
    });
  }

  /**
   * Remove restriction — page_access delete cascades all grants (and the platform clears the tuples). A3, on every
   * call (#673): refused unless the actor can edit the page (403 `actor_cannot_edit`) and every DIRECT sub-page
   * carries its own restriction (409 `exposes_subpages`): an unrestricted child of a restricted page is locked
   * through its parent and cannot hold grants of its own, so nobody can see it — lifting the parent would expose it.
   * Direct children suffice: a deeper page is unlocked only via an unrestricted chain, whose top is a direct
   * child. Trashed children count (they can be restored). The child check runs inside the transaction. A page that
   * is not restricted is a no-op before A3, as restrict's already-restricted one is (#703).
   *
   * #1172 `hides_page` (409): refused while an ancestor is restricted or the lineage walk is incomplete — the page
   * would be locked through that ancestor with no grant of its own: visible to nobody. Lift the ancestor first.
   * Refusal order (deterministic, and the cheapest disclosure first): `actor_cannot_edit` before the lock, from the
   * actor's own access alone, so an actor who may not lift the page learns nothing about its tree; then, under the
   * lock, `hides_page` (the page's own position), then `exposes_subpages` (its children).
   */
  async unrestrict(pageId: string, user: User, opts: AclWriteOptions = {}): Promise<AclWriteResult> {
    return this.write('unrestrict', { expectedVersion: opts.expectedVersion }, (run) =>
      this.runUnrestrict(pageId, user, run),
    );
  }

  private async runUnrestrict(pageId: string, user: User, run: RunOptions): Promise<AclRun> {
    const page = await this.authorize(pageId, user, run);
    if (run.expectedVersion === undefined && !(await this.pagePermissionRepo.findPageAccessByPageId(pageId))) {
      // Not restricted (e.g. a retry after a lost 200): nothing is written, and A3 is not run against its sub-pages.
      const { state, version } = await this.committedAcl(page.id, page.workspaceId);
      return { outcome: 'noop', version, versionBefore: version, effect: noEffect(state), page };
    }
    if (!(await this.actorCanEdit(page, user))) {
      throw refusal(
        new ForbiddenException('you can only remove the restriction from a page you can edit'),
        'actor_cannot_edit',
      );
    }
    return this.aclTx(page.id, !!run.preview, async (trx) => {
      const before = await readAclState(trx, page.id, page.workspaceId);
      const versionBefore = aclVersionOf(page.id, before);
      assertExpectedVersion(run.expectedVersion, versionBefore);
      if (!before.restricted) {
        return { outcome: 'noop' as const, version: versionBefore, versionBefore, effect: noEffect(before), page };
      }
      // #1172: the per-workspace lock g0 (restrict), g2 (a move) and the copy guard take, taken here because deleting a
      // `page_access` row fires no guard. Under it an ancestor's concurrent restrict, or a move of this page into a
      // restricted section, has either committed (and the walk sees it) or waits for this transaction (and then sees
      // this page unrestricted: its own refusal). Taken after the ACL lock, as g0 is for restrict, so never a cycle.
      await sql`select pg_advisory_xact_lock(${sql.lit(CYCLE_LOCK_CLASS)}, hashtext(${page.workspaceId}::text))`.execute(trx);
      if (await ancestorLineageRestricted(trx, page)) throw hidesPage();
      if (await firstUnrestrictedChild(trx, page.id)) {
        throw conflict(
          'exposes_subpages',
          'the page has sub-pages that are not restricted; unrestricting it would expose them — restrict those sub-pages first; a sub-page in the trash counts too, so restore and restrict it, or delete it permanently',
        );
      }
      await this.pagePermissionRepo.deletePageAccess(page.id, trx);
      const after = await readAclState(trx, page.id, page.workspaceId);
      return this.ran(page, before, after, versionBefore);
    });
  }

  /** Grant users/groups access to a restricted page (idempotent: replaces any existing grant). */
  async addPermission(dto: AddPagePermissionDto, user: User): Promise<AclWriteResult> {
    return this.write('add', { expectedVersion: dto.expectedVersion }, (run) => this.runAddPermission(dto, user, run));
  }

  private async runAddPermission(dto: AddPagePermissionDto, user: User, run: RunOptions): Promise<AclRun> {
    const page = await this.authorize(dto.pageId, user, run);
    await this.requireAccessId(dto.pageId);
    const userIds = dto.userIds ?? [];
    const groupIds = dto.groupIds ?? [];
    if (userIds.length === 0 && groupIds.length === 0) {
      throw new BadRequestException('userIds or groupIds required');
    }
    await this.refuseSelfGrant(user, userIds, groupIds);
    // #797 INV-6: per-user grants only (after A1, so a self-group attempt keeps its audited `self_grant`). Every add
    // naming a group is refused, whatever the group holds: lowering a grandfathered group grant is update-permission.
    if (groupIds.length > 0) throw groupGrantNotAllowed();
    const pre = await this.ceilingInputs(page, user);
    return this.aclTx(page.id, !!run.preview, async (trx) => {
      const before = await readAclState(trx, page.id, page.workspaceId);
      const versionBefore = aclVersionOf(page.id, before);
      assertExpectedVersion(run.expectedVersion, versionBefore);
      if (!before.accessId) throw notRestricted(); // lifted since the pre-check
      const accessId = before.accessId;
      // #797 INV-4: decided on the locked state, before the first write (no xid yet — see decideCeiling).
      const ceiling = await this.decideCeiling(trx, page, user, before, dto.role, pre);
      // Replace any existing grant for these subjects so add is idempotent / doubles as a role change.
      await this.pagePermissionRepo.deletePagePermissionsByUserIds(accessId, userIds, trx);
      await this.pagePermissionRepo.deletePagePermissionsByGroupIds(accessId, groupIds, trx);
      const perms: InsertablePagePermission[] = [
        ...userIds.map((userId) => ({ pageAccessId: accessId, userId, role: dto.role, addedById: user.id })),
        ...groupIds.map((groupId) => ({ pageAccessId: accessId, groupId, role: dto.role, addedById: user.id })),
      ];
      await this.pagePermissionRepo.insertPagePermissions(perms, trx);
      const after = await readAclState(trx, page.id, page.workspaceId);
      return { ...this.ran(page, before, after, versionBefore), ceiling };
    });
  }

  /** Revoke users'/groups' access to a restricted page (revoking your own grant is always allowed). */
  async removePermission(dto: RemovePagePermissionDto, user: User): Promise<AclWriteResult> {
    return this.write('remove', { expectedVersion: dto.expectedVersion }, (run) => this.runRemovePermission(dto, user, run));
  }

  private async runRemovePermission(dto: RemovePagePermissionDto, user: User, run: RunOptions): Promise<AclRun> {
    const page = await this.authorize(dto.pageId, user, run);
    await this.requireAccessId(dto.pageId);
    return this.aclTx(page.id, !!run.preview, async (trx) => {
      const before = await readAclState(trx, page.id, page.workspaceId);
      const versionBefore = aclVersionOf(page.id, before);
      assertExpectedVersion(run.expectedVersion, versionBefore);
      if (!before.accessId) throw notRestricted();
      if (dto.userIds?.length) {
        await this.pagePermissionRepo.deletePagePermissionsByUserIds(before.accessId, dto.userIds, trx);
      }
      if (dto.groupIds?.length) {
        await this.pagePermissionRepo.deletePagePermissionsByGroupIds(before.accessId, dto.groupIds, trx);
      }
      const after = await readAclState(trx, page.id, page.workspaceId);
      return this.ran(page, before, after, versionBefore);
    });
  }

  /**
   * Change a subject's role (reader ↔ writer) on a restricted page. #486: 404 when the subject holds no grant
   * here — upstream's `updatePagePermissionRole` returns void and cannot tell, so a PATCH for a non-grantee would
   * answer success. The grant row is found and locked in this transaction, then updated by its id.
   */
  async updatePermission(dto: UpdatePagePermissionDto, user: User): Promise<AclWriteResult> {
    return this.write('update', { expectedVersion: dto.expectedVersion }, (run) => this.runUpdatePermission(dto, user, run));
  }

  private async runUpdatePermission(dto: UpdatePagePermissionDto, user: User, run: RunOptions): Promise<AclRun> {
    if (!dto.userId === !dto.groupId) {
      throw new BadRequestException('exactly one of userId or groupId is required');
    }
    const page = await this.authorize(dto.pageId, user, run);
    await this.refuseSelfGrant(user, dto.userId ? [dto.userId] : [], dto.groupId ? [dto.groupId] : []);
    await this.requireAccessId(dto.pageId);
    // #797: only a writer update can raise (reader is the lowest role), so only it needs the ceiling's inputs — a
    // lowering never waits on, or fails with, the PDP.
    const pre = dto.role === 'writer' ? await this.ceilingInputs(page, user) : undefined;
    return this.aclTx(page.id, !!run.preview, async (trx) => {
      const before = await readAclState(trx, page.id, page.workspaceId);
      const versionBefore = aclVersionOf(page.id, before);
      assertExpectedVersion(run.expectedVersion, versionBefore);
      if (!before.accessId) throw notRestricted();
      // #797: the grant's current role from the ACL read under the lock — BEFORE the row lock below, which gives this
      // transaction an xid and must therefore come after INV-4's settle fence.
      const current = before.grants.find((g) =>
        dto.userId
          ? g.userId?.toLowerCase() === dto.userId.toLowerCase()
          : g.groupId?.toLowerCase() === dto.groupId!.toLowerCase(),
      );
      if (!current) {
        throw refusal(new NotFoundException('no permission for this user or group on the page'), 'grant_not_found');
      }
      const raises = roleRank(dto.role) > roleRank(current.role);
      // INV-6: a grandfathered group grant may be lowered (or left as it is), never raised.
      if (raises && dto.groupId) throw groupGrantNotAllowed();
      // INV-4: a raise grants writer, so it needs the actor's own page edit (or the admin disjunct). `pre` is set: a
      // raise is always to writer.
      const ceiling = raises ? await this.decideCeiling(trx, page, user, before, dto.role, pre!) : undefined;
      const grant = await trx
        .selectFrom('pagePermissions')
        .select(['id', 'role'])
        .where('pageAccessId', '=', before.accessId)
        .$if(!!dto.userId, (q) => q.where('userId', '=', dto.userId!))
        .$if(!!dto.groupId, (q) => q.where('groupId', '=', dto.groupId!))
        .forUpdate()
        .executeTakeFirst();
      if (!grant) {
        throw refusal(new NotFoundException('no permission for this user or group on the page'), 'grant_not_found');
      }
      // Every ACL writer of this page holds its ACL lock, so the row cannot have changed since `before`. If something
      // outside that discipline changed it, the ceiling above was decided on the wrong role: retry, never apply.
      if (grant.role !== current.role) throw engineBusy();
      await trx
        .updateTable('pagePermissions')
        .set({ role: dto.role, updatedAt: new Date() })
        .where('id', '=', grant.id)
        .execute();
      const after = await readAclState(trx, page.id, page.workspaceId);
      return { ...this.ran(page, before, after, versionBefore), ceiling };
    });
  }

  /**
   * #1172: the Access tab's summary of one page — remote mode only (the controller's RemoteOnlyGuard; checked here too,
   * since `userAccess` needs the PDP). Gated exactly as the writes are (`authorize`: missing page 404, no
   * `space#administer` 403, PDP unknown 503), as `/v1`'s ACL read is. The three tree facts come from one snapshot and
   * from the same predicates the writes refuse on; `userAccess` is ONE strict bulk read (no answer → 503, never a
   * guess). Nothing here names an ancestor.
   */
  async restrictionInfo(pageId: string, user: User): Promise<PageRestrictionInfo> {
    this.requireRemote();
    const page = await this.authorize(pageId, user, {}, READ_UNAVAILABLE);
    const tree = await this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => ({
        hasDirectRestriction: !!(await trx
          .selectFrom('pageAccess')
          .select('id')
          .where('pageId', '=', page.id)
          .executeTakeFirst()),
        hasInheritedRestriction: await ancestorLineageRestricted(trx, page),
        hasUnrestrictedSubpages: !!(await firstUnrestrictedChild(trx, page.id)),
      }));
    const res = await this.authz.tryCheckBulk(this.subject(user), [
      { permission: 'view', resourceType: 'page', resourceId: page.id },
      { permission: 'edit', resourceType: 'page', resourceId: page.id },
    ]);
    if (!res || res.length !== 2) throw new ServiceUnavailableException(READ_UNAVAILABLE);
    return {
      hasDirectRestriction: tree.hasDirectRestriction,
      hasInheritedRestriction: tree.hasInheritedRestriction,
      userAccess: { canView: res[0] === true, canEdit: res[1] === true, canManage: true },
      hasUnrestrictedSubpages: tree.hasUnrestrictedSubpages,
    };
  }

  /**
   * #1172: one page of the page's OWN grants (empty when it has no restriction of its own — an ancestor's grants never
   * apply to it), gated as `restrictionInfo` is. Users come back without `email` (in remote mode it is a synthetic
   * shadow address that is never shown) and groups without `memberCount` (the group directory is closed, #797).
   */
  async listGrants(dto: ListPageGrantsDto, user: User): Promise<CursorPaginationResult<PageGrantView>> {
    this.requireRemote();
    const limit = dto.limit ?? DEFAULT_GRANT_PAGE;
    if (dto.cursor !== undefined && !isGrantCursor(dto.cursor)) throw new BadRequestException('invalid cursor');
    const page = await this.authorize(dto.pageId, user, {}, READ_UNAVAILABLE);
    const access = await this.pagePermissionRepo.findPageAccessByPageId(page.id);
    if (!access) return emptyCursorPaginationResult<PageGrantView>(limit);
    const res = await this.pagePermissionRepo.getPagePermissionsPaginated(access.id, {
      limit,
      cursor: dto.cursor,
    } as PaginationOptions);
    const items = res.items.map((m): PageGrantView =>
      m.type === 'user'
        ? { id: m.id, name: m.name, avatarUrl: m.avatarUrl, type: 'user', role: m.role, createdAt: m.createdAt }
        : { id: m.id, name: m.name, isDefault: m.isDefault, type: 'group', role: m.role, createdAt: m.createdAt },
    );
    return { items, meta: res.meta };
  }

  /** The reads ask the PDP for the caller's own page access; a native deployment has no PDP. */
  private requireRemote(): void {
    if (this.mode !== 'remote') throw new NotFoundException();
  }

  /**
   * #616: what one of the five ACL writes WOULD do. It runs the real write — same authorization, same PDP reads, same
   * refusals, same locks, same triggers — inside a transaction it then rolls back, so nothing survives: no row, no
   * outbox row (so no SpiceDB write and no live-session revalidation), no notification-cache invalidation. The
   * `version` is the ACL's CURRENT version (what the real write's `expectedVersion` should carry). A state-dependent
   * refusal (self-grant, not restricted, the A3 checks, no such grant, a stale `expectedVersion`) is reported as
   * `{ outcome: 'refused', code }`; an authorization failure, a malformed body or a busy engine answers exactly as the
   * real route would.
   */
  async preview(dto: RestrictionPreviewDto, user: User): Promise<AclPreviewResult> {
    const run: RunOptions = { expectedVersion: dto.expectedVersion, preview: true };
    const needRole = () => {
      if (!dto.role) throw new BadRequestException('role is required');
      return dto.role;
    };
    try {
      let r: AclRun;
      switch (dto.action) {
        case 'restrict':
          r = await this.runRestrict(dto.pageId, user, run);
          break;
        case 'unrestrict':
          r = await this.runUnrestrict(dto.pageId, user, run);
          break;
        case 'add':
          r = await this.runAddPermission(
            { pageId: dto.pageId, role: needRole(), userIds: dto.userIds, groupIds: dto.groupIds },
            user,
            run,
          );
          break;
        case 'remove':
          r = await this.runRemovePermission({ pageId: dto.pageId, userIds: dto.userIds, groupIds: dto.groupIds }, user, run);
          break;
        case 'update':
          r = await this.runUpdatePermission(
            { pageId: dto.pageId, role: needRole(), userId: dto.userId, groupId: dto.groupId },
            user,
            run,
          );
          break;
        default:
          throw new BadRequestException('unknown action');
      }
      return { outcome: r.outcome === 'applied' ? 'would_apply' : 'noop', version: r.versionBefore, effect: r.effect };
    } catch (err) {
      const code = refusalCodeOf(err);
      if (!code) throw err;
      // Refusals happen only after `authorize` found the page, so it exists: report its current ACL.
      const page = await this.pageRepo.findById(dto.pageId);
      const { state, version } = await this.committedAcl(page?.id ?? dto.pageId, page?.workspaceId);
      return { outcome: 'refused', code, version, effect: noEffect(state) };
    }
  }

  private ran(page: Page, before: AclState, after: AclState, versionBefore: string): AclRun {
    const effect = diffAcl(before, after);
    return {
      outcome: isNoop(effect) ? 'noop' : 'applied',
      version: aclVersionOf(page.id, after),
      versionBefore,
      effect,
      page,
    };
  }

  /**
   * One PUBLIC write (never a preview, which calls the `run*` functions itself): run it, then `settle` it. A refusal
   * the audit names (`aclRefusalAuditPayload`: self-dealing, #673) emits its one row here and is rethrown unchanged.
   */
  private async write(action: AclAuditAction, run: RunOptions, fn: (run: RunOptions) => Promise<AclRun>): Promise<AclWriteResult> {
    let result: AclRun;
    try {
      result = await fn(run);
    } catch (err) {
      const reason = refusalCodeOf(err);
      // `run.page` is set only once `authorize` passed, so a refusal before it (404, 403 not an admin) names no page.
      const row = reason && run.page ? aclRefusalAuditPayload(action, run.page, reason) : undefined;
      if (row) this.emitAudit(action, row);
      throw err;
    }
    return this.settle(action, result);
  }

  /**
   * After the COMMIT of a restrict (never a preview, which never reaches here): drop the socket.io plane's "does this
   * space have any restriction" cache entry. Belt-and-braces only: that cache is positive-only (`ws.service.ts`
   * `spaceHasRestrictions`, #540), so a stale "no restrictions" is never trusted and there is nothing unsafe to drop.
   * A cache failure never fails the write.
   * Then the write's one domain-audit row (#503), for an applied write only: emitted here, after the commit, so a
   * row never describes a write that rolled back. Fire-and-forget (`emitAudit`) — a sink that throws or rejects is
   * logged, never surfaced: the write has already committed.
   * #1172: then the space room's data-free `refetchRootTreeNodeEvent`, so every open client in the space re-reads its
   * page tree through the re-authorized API (fire-and-forget, never inside the transaction). It goes out only after the
   * route's narrowing settle (`afterNarrowingSettle`): sent at the commit, a narrowed member's re-read reached the PDP
   * before the relay and kept the page.
   */
  private async settle(action: AclAuditAction, run: AclRun): Promise<AclWriteResult> {
    if (run.outcome === 'applied' && run.invalidateSpace) {
      await this.wsService?.invalidateSpaceRestrictionCache(run.invalidateSpace).catch(() => undefined);
    }
    if (run.outcome === 'applied') this.emitAudit(action, aclAuditPayload(action, run.page, run.effect));
    if (run.outcome === 'applied') this.emitTreeRefetch(action, run.page.spaceId);
    if (run.outcome === 'applied' && run.ceiling?.basis === 'admin_override' && (action === 'add' || action === 'update')) {
      // #797: a workspace admin reached into a restricted page they could not view/edit themselves — always visible.
      const unconfirmed = run.ceiling.pageAccessUnconfirmed === true;
      this.logger.warn(
        `${ACL_ADMIN_OVERRIDE_LOG_TOKEN} action=${action} page=${run.page.id} space=${run.page.spaceId} role=${run.ceiling.role}` +
          ` grantees=${run.effect.added.length + run.effect.changed.length}${unconfirmed ? ' pageAccess=unconfirmed' : ''}`,
      );
      this.emitAudit(action, aclAdminOverridePayload(action, run.page, run.effect, run.ceiling.role, unconfirmed));
    }
    return { version: run.version, effect: run.effect };
  }

  /**
   * #1172: tell the space's open clients to re-read their page tree. The event carries only the space id; what each
   * client then sees is decided by the API it re-reads, so it waits for this request's narrowing settle, whatever its
   * verdict (all five writes are narrowing routes; outside a settled request it goes now). On `pending` the re-read may
   * still see the old tree until the client's next one; the API enforces the change either way. A missing socket plane
   * (the collaboration app) or a failed emit is logged, never surfaced: the write has already committed.
   */
  private emitTreeRefetch(action: AclAuditAction, spaceId: string): void {
    if (!this.wsService) return;
    afterNarrowingSettle(() => this.sendTreeRefetch(action, spaceId));
  }

  private sendTreeRefetch(action: AclAuditAction, spaceId: string): void {
    if (!this.wsService) return;
    try {
      void Promise.resolve(
        this.wsService.emitToSpaceExceptUsers(spaceId, [], { operation: 'refetchRootTreeNodeEvent', spaceId }),
      ).catch((err) => this.treeRefetchFailed(action, err));
    } catch (err) {
      this.treeRefetchFailed(action, err);
    }
  }

  private treeRefetchFailed(action: AclAuditAction, err: unknown): void {
    this.logger.warn(`PAGE_ACL_TREE_REFETCH_FAILED action=${action}: ${(err as Error)?.message ?? String(err)}`);
  }

  /** Hand one row to the sink, fire-and-forget: a sink that throws or rejects is logged, never surfaced. */
  private emitAudit(action: AclAuditAction, row: AuditLogPayload): void {
    if (!this.audit) return;
    try {
      void Promise.resolve(this.audit.log(row)).catch((err) => this.auditFailed(action, err));
    } catch (err) {
      this.auditFailed(action, err);
    }
  }

  private auditFailed(action: AclAuditAction, err: unknown): void {
    this.logger.warn(`PAGE_ACL_AUDIT_FAILED action=${action}: ${(err as Error)?.message ?? String(err)}`);
  }
}

/** A1/#486-style refusal: the page carries no restriction, so it has no grants to change. */
const notRestricted = () => refusal(new BadRequestException('page is not restricted'), 'not_restricted');

/** A coded 409: the machine `code` rides in the body (for the relay and clients) and on the refusal marker. */
const conflict = (code: string, message: string) => refusal(new ConflictException({ code, message }), code);

/** #1172: restrict refused — an unrestricted direct sub-page would be visible to nobody. */
const hidesSubpages = () =>
  conflict(
    'hides_subpages',
    'a sub-page of this page has no restriction of its own, so restricting this page would hide it from everyone — ' +
      'restrict its sub-pages first; a sub-page in the trash counts too, so restore and restrict it, or delete it permanently',
  );

/** #1172: unrestrict refused — the page sits under a restricted page, so without its own restriction nobody could see it. */
const hidesPage = () =>
  conflict(
    'hides_page',
    'this page is inside a restricted section, so removing its own restriction would hide it from everyone — remove the parent restriction first',
  );

const READ_UNAVAILABLE = 'authorization is unavailable; the page access could not be read — retry';

/** A cursor `getPagePermissionsPaginated` issued: base64url of `isGroup=<0|1>&id=<uuid>`. Anything else is a 400. */
function isGrantCursor(cursor: string): boolean {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return false;
  const entries = [...new URLSearchParams(Buffer.from(cursor, 'base64url').toString('utf8')).entries()];
  return (
    entries.length === 2 &&
    entries[0][0] === 'isGroup' &&
    (entries[0][1] === '0' || entries[0][1] === '1') &&
    entries[1][0] === 'id' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entries[1][1])
  );
}
