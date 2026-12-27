import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { ClsServiceManager } from 'nestjs-cls';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { asEngineBusy, boundWaits } from '../../service-bridge/resource-version';
import { lineageRestricted, readPageLineage } from '../../service-bridge/page-lineage';
import { AuthzMode } from '../mode/authz-mode';
import { lockPageAclShared } from '../page-restriction/acl-lock';
import { relayRemainingMs, viewCheckReserveMs } from '../live-access/relay-budget';

/**
 * CCC integration — NOT upstream Docmost code. Called from `PageService.create` (seam #121).
 *
 * A page created under a parent is inserted in ONE transaction that first reads the parent row `FOR SHARE` and checks
 * it again (same workspace, same space, not in the trash). The insert's own foreign-key check takes only `FOR KEY
 * SHARE` on the parent, which does not conflict with the `FOR NO KEY UPDATE` that a move to another space, a trash, a
 * restore or a purge holds on every row it plans. Without this read, a child inserted while its parent was being moved
 * would stay live in the old space under a parent that had left it. With it, either the create waits for the move and
 * then sees the parent's new space (404), or the move waits for the create and its re-walk under its locks sees the
 * child. `FOR SHARE` does not conflict with `FOR KEY SHARE`, so the database guards that take that lock are unaffected.
 *
 * The sibling position is read and the row inserted inside the same transaction.
 *
 * With a caller transaction (the keyed create), the caller has already bounded its waits and maps a busy error itself,
 * so neither is touched here. Without one, the transaction opened here bounds its lock and statement waits, and a busy
 * SQLSTATE (lock_not_available, deadlock_detected, query_canceled) becomes the retryable `503 engine_busy`: it rolled
 * back, so nothing was created.
 *
 * `PageService.duplicatePage` in the same space places the copy under the original's parent, so it takes the same
 * parent lock (`lockParentForInsert`) first in its own copy transaction, and maps busy the same way (logged as a copy:
 * `copyBusyAsEngineBusy`, authz/page-copy).
 *
 * Restricted sections (remote mode only; ADR 0059 §1b): a page's own restriction replaces its ancestors', so a page
 * created without one under a restricted (or unwalkable: fails closed) lineage would be visible to nobody. Such a create
 * restricts the new page and keeps its creator's writer grant in the same transaction, only from the creator's own user
 * writer grant on the parent (else `409 restricted_section_needs_grant`, nothing created).
 * LOCK ORDER, never reordered (no wait cycle with the guards or a mover): bounded waits (keyed: the ledger reserve) →
 * the parent's page-ACL lock, SHARED (sibling creates run side by side; an ACL write on the parent excludes them,
 * `acl-lock.ts`) → the parent `FOR SHARE` → the lineage walk → the insert → the child's `page_access` (g0
 * takes the per-workspace lock) → the grant; a restrict or unrestrict of the parent is seen by the walk or sees the
 * child. The settle and audit run after the COMMIT, never inside the transaction (`finishRestrictedCreate`; under a
 * caller transaction, the caller after its commit); the outcome is left in the request's CLS (`takeRestrictedCreate`).
 * Native mode keeps upstream's behaviour: none of this runs.
 */
export interface CreateParent {
  parentPageId: string;
  spaceId: string;
  workspaceId: string;
}

/** The fields of the inserted row this module reads. */
export interface CreatedPageRow {
  id: string;
  creatorId: string | null;
}

export type Propagation = 'confirmed' | 'pending';

/** A page this request created restricted, because its parent's lineage is restricted (or could not be walked). */
export interface RestrictedCreate {
  pageId: string;
  spaceId: string;
  workspaceId: string;
  creatorId: string;
  /** The committed row exactly as the insert returned it (what a create answers). */
  row: unknown;
  /** The after-commit settle's verdict. Unset under a caller transaction until that caller settles. */
  propagation?: Propagation;
}

/**
 * The after-commit half, bound at boot by `RestrictedCreateModule` (`CreateEffects`: it holds the PDP client and the
 * audit sink, which this DI-free function cannot). No method throws. It carries the after-commit effects of every
 * remote page create, restricted or open.
 */
export interface CreateEffectsPort {
  readonly mode: AuthzMode;
  /**
   * After a restricted create: settle the PDP to everything committed now (bounded; within `remainingMs` when
   * given): `confirmed` only when the platform confirmed it, else `pending`, never `undefined`.
   */
  settleRestricted(remainingMs?: number): Promise<Propagation>;
  /** The one `page.restricted` row (`metadata.reason: 'created_in_restricted_section'`), fire-and-forget. */
  audit(created: RestrictedCreate): void;
  /** The best-effort settle after an OPEN create's commit; `undefined` when the settle is switched off. */
  settleOpen(remainingMs?: number): Promise<Propagation | undefined>;
}

export const RESTRICTED_SECTION_NEEDS_GRANT = 'restricted_section_needs_grant';
export const RESTRICTED_CREATE_CLS_KEY = 'ccc.restrictedCreate';
export const RESTRICTED_CREATE_REASON = 'created_in_restricted_section';

const logger = new Logger('RestrictedCreate');
let port: CreateEffectsPort | undefined;

/** Called once at boot (and by specs); `undefined` unbinds. */
export function bindCreateEffectsPort(p: CreateEffectsPort | undefined): void {
  port = p;
}

/**
 * The bound mode; unbound (a harness, or a process that never mounted the module), the same server-controlled setting
 * `AuthzModeModule` reads, where only an exact `remote` turns the section rule on.
 */
function createMode(): AuthzMode {
  if (port) return port.mode;
  return process.env.AUTHZ_MODE?.trim().toLowerCase() === 'remote' ? 'remote' : 'native';
}

/**
 * Settle after a restricted create's commit, within `remainingMs` when given (a replay passes none); `pending` when
 * nothing is bound to settle with.
 */
export async function settleRestrictedCreate(remainingMs?: number): Promise<Propagation> {
  if (!port) {
    logger.error('RESTRICTED_CREATE_UNWIRED: no settle is bound; the restricted page is answered as pending');
    return 'pending';
  }
  return port.settleRestricted(remainingMs);
}

/**
 * After an open (unrestricted) create's commit, outside any transaction: a best-effort settle, so the creator's next
 * request is decided on the projected page. `undefined` (no header: unknown) when the settle is switched off or
 * nothing is bound. Never throws.
 */
export async function settleOpenCreate(remainingMs?: number): Promise<Propagation | undefined> {
  if (!port) {
    logger.error('OPEN_CREATE_UNWIRED: no settle is bound; the create answers no Authz-Propagation');
    return undefined;
  }
  try {
    return await port.settleOpen(remainingMs);
  } catch {
    return 'pending';
  }
}

/** The audit row of a restricted create, after its commit (never on a replay). */
function auditRestrictedCreate(created: RestrictedCreate): void {
  if (!port) {
    logger.error(`RESTRICTED_CREATE_UNWIRED: no audit sink is bound; page=${created.pageId} restricted unaudited`);
    return;
  }
  port.audit(created);
}

/**
 * After a restricted create's COMMIT, outside any transaction (never on a replay): settle the PDP, then the one audit
 * row. Records the verdict on `created` and returns it. Under the request's relay budget, the settle keeps back the
 * view check that still runs after it (native and keyed alike); a settle cut short is `pending`, answered 200.
 */
export async function finishRestrictedCreate(created: RestrictedCreate): Promise<Propagation> {
  created.propagation = await settleRestrictedCreate(relayRemainingMs(viewCheckReserveMs()));
  auditRestrictedCreate(created);
  return created.propagation;
}

function recordRestrictedCreate(created: RestrictedCreate): void {
  try {
    const cls = ClsServiceManager.getClsService();
    if (cls?.isActive()) cls.set(RESTRICTED_CREATE_CLS_KEY, created);
  } catch {
    // No request scope: nothing reads it.
  }
}

/** The restricted create this request made (for `pageId`, when given), removed from the request's CLS. */
export function takeRestrictedCreate(pageId?: string): RestrictedCreate | undefined {
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls?.isActive()) return undefined;
    const created = cls.get<RestrictedCreate | undefined>(RESTRICTED_CREATE_CLS_KEY);
    if (!created || (pageId !== undefined && created.pageId !== pageId)) return undefined;
    cls.set(RESTRICTED_CREATE_CLS_KEY, undefined);
    return created;
  } catch {
    return undefined;
  }
}

export const COMMITTED_CREATE_CLS_KEY = 'ccc.committedCreate';

/** A page this request's `PageService.create` committed in its own transaction (no caller transaction). */
export interface CommittedCreate {
  pageId: string;
  spaceId: string;
  /** The committed row exactly as the create returned it. */
  row: unknown;
}

/**
 * Remote mode, after a create committed in its own transaction: records the row in the request's CLS, so its route
 * can answer a view check that fails after the commit (`RestrictedCreateInterceptor`). Never throws.
 */
export function noteCommittedCreate(page: { id: string; spaceId: string }): void {
  try {
    if (createMode() !== 'remote') return;
    const cls = ClsServiceManager.getClsService();
    if (cls?.isActive()) cls.set(COMMITTED_CREATE_CLS_KEY, { pageId: page.id, spaceId: page.spaceId, row: page });
  } catch {
    // No request scope: nothing reads it.
  }
}

/** The create this request committed (`noteCommittedCreate`), removed from the request's CLS. */
export function takeCommittedCreate(): CommittedCreate | undefined {
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls?.isActive()) return undefined;
    const created = cls.get<CommittedCreate | undefined>(COMMITTED_CREATE_CLS_KEY);
    if (created) cls.set(COMMITTED_CREATE_CLS_KEY, undefined);
    return created;
  } catch {
    return undefined;
  }
}

/**
 * The parent-row half on its own, for a caller that runs its own transaction (the same-space duplicate): bounds the
 * transaction's waits, reads the parent `FOR SHARE` and applies the 404 check. Call it before any other lock the
 * transaction takes (the lock order of a move: page rows first, then the workspace lock its guards take).
 */
export async function lockParentForInsert(trx: KyselyTransaction, parent: CreateParent): Promise<void> {
  await boundWaits(trx);
  await readParentForShare(trx, parent);
}

async function readParentForShare(trx: KyselyTransaction, parent: CreateParent): Promise<void> {
  const row = await trx
    .selectFrom('pages')
    .select(['id', 'spaceId', 'deletedAt'])
    .where('id', '=', parent.parentPageId)
    .where('workspaceId', '=', parent.workspaceId)
    .forShare()
    .executeTakeFirst();
  if (!row || row.deletedAt || row.spaceId !== parent.spaceId) {
    throw new NotFoundException('Parent page not found');
  }
}

const busyLogger = new Logger('CreateUnderParent');

/**
 * A busy SQLSTATE from the create's own transaction (it rolled back) → the retryable 503 `engine_busy`, logged once as
 * `PAGE_CREATE_BUSY` so load shedding counts it (#1369); anything else, an already-coded 503 included, passes through
 * unlogged. A caller transaction (the keyed create) never reaches this: its owner maps and logs its own busy answer.
 */
function createBusyAsEngineBusy(err: unknown): unknown {
  const busy = asEngineBusy(err);
  if (!busy) return err;
  busyLogger.warn(`PAGE_CREATE_BUSY code=${(err as { code?: string }).code}: answered 503 engine_busy`);
  return busy;
}

/** The `restricted_section_needs_grant` texts: the parent has an access list the creator is not an editor on, or none. */
export const RESTRICTED_SECTION_NEEDS_GRANT_MESSAGES = {
  notOnList:
    'This page is in a restricted section, and only people who can edit it through its own access list can add ' +
    "sub-pages to it. Ask someone who can manage this page's access to add you to its access list as an editor.",
  noList:
    'This page is in a restricted section but has no access list of its own, so no one can add sub-pages to it. ' +
    'Ask someone who manages access to pages in this space to restrict this page and add you to its access list.',
} as const;

export const restrictedSectionNeedsGrant = (parentHasList = true) =>
  new ConflictException({
    code: RESTRICTED_SECTION_NEEDS_GRANT,
    message: RESTRICTED_SECTION_NEEDS_GRANT_MESSAGES[parentHasList ? 'notOnList' : 'noList'],
  });

/**
 * Under the parent's ACL lock (shared: an ACL write on the parent, such as a grant change, waits for this transaction),
 * in the create's transaction, after the insert: the creator must hold a writer grant of
 * their own on the parent (else 409, and the transaction rolls back); then the new page's restriction and the
 * creator's writer grant, written as `PageRestrictionService.runRestrict` writes them.
 */
async function restrictCreatedPage(
  trx: KyselyTransaction,
  parent: CreateParent,
  page: CreatedPageRow,
): Promise<RestrictedCreate> {
  const creatorId = page.creatorId;
  const own = creatorId
    ? await trx
        .selectFrom('pagePermissions as pp')
        .innerJoin('pageAccess as pa', 'pa.id', 'pp.pageAccessId')
        .select('pp.id')
        .where('pa.pageId', '=', parent.parentPageId)
        .where('pp.userId', '=', creatorId)
        .where('pp.role', '=', 'writer')
        .executeTakeFirst()
    : undefined;
  if (!creatorId || !own) {
    // Only on the refusal: whether the parent has a list at all decides what the person can be told to do.
    const parentList = await trx
      .selectFrom('pageAccess')
      .select('id')
      .where('pageId', '=', parent.parentPageId)
      .executeTakeFirst();
    throw restrictedSectionNeedsGrant(!!parentList);
  }
  const access = await trx
    .insertInto('pageAccess')
    .values({
      pageId: page.id,
      workspaceId: parent.workspaceId,
      spaceId: parent.spaceId,
      accessLevel: 'members',
      creatorId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('pagePermissions')
    .values({ pageAccessId: access.id, userId: creatorId, role: 'writer', addedById: creatorId })
    .execute();
  return {
    pageId: page.id,
    spaceId: parent.spaceId,
    workspaceId: parent.workspaceId,
    creatorId,
    row: page,
  };
}

export async function insertUnderLockedParent<T extends CreatedPageRow>(
  db: KyselyDB,
  callerTrx: KyselyTransaction | undefined,
  parent: CreateParent,
  insert: (trx: KyselyTransaction) => Promise<T>,
): Promise<T> {
  const remote = createMode() === 'remote';
  let restricted: RestrictedCreate | undefined;
  const run = async (trx: KyselyTransaction, ownTransaction: boolean): Promise<T> => {
    restricted = undefined;
    if (ownTransaction) await boundWaits(trx);
    if (remote) await lockPageAclShared(trx, parent.parentPageId);
    await readParentForShare(trx, parent);
    const inSection =
      remote &&
      lineageRestricted(
        await readPageLineage(trx as unknown as KyselyDB, parent.parentPageId, {
          includeSelf: true,
          workspaceId: parent.workspaceId,
        }),
      );
    const page = await insert(trx);
    if (inSection) restricted = await restrictCreatedPage(trx, parent, page);
    return page;
  };

  if (callerTrx) {
    const page = await run(callerTrx, false);
    // The caller settles and audits after ITS commit (it may still roll back).
    if (restricted) recordRestrictedCreate(restricted);
    return page;
  }
  let page: T;
  try {
    page = await db.transaction().execute((trx) => run(trx, true));
  } catch (err) {
    throw createBusyAsEngineBusy(err);
  }
  if (restricted) {
    const created = restricted;
    await finishRestrictedCreate(created);
    recordRestrictedCreate(created);
  }
  return page;
}
