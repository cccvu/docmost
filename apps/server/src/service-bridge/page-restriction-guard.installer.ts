import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { AUTHZ_MODE, AuthzMode } from '../authz/mode/authz-mode';
import { CYCLE_LOCK_CLASS } from './page-cycle-guard.installer';
import { LIFECYCLE_MAX_DEPTH } from './page-lineage';
import {
  ddlVersion,
  installVersioned,
  isVersionCurrent,
  runBootInstaller,
  sanitizeInt,
  VersionedInstallSpec,
} from './versioned-installer';

/** Advisory-lock key serializing the DDL across replicas (distinct from the cycle guard's and the outbox's). */
const INSTALL_LOCK_KEY = 545545001;

/** The constraint names the guard raises (SQLSTATE 23514); `PageGuardConflictInterceptor` maps them to a 409. */
export const RESTRICTED_SPACE_MOVE = 'ccc_page_restricted_space_move';
export const RESTRICTION_STRIP = 'ccc_page_restriction_strip';
/** g1's #589 refusal: a page may not be moved OUT of an archived space (an archived space is frozen). */
export const ARCHIVED_SPACE_MOVE = 'ccc_page_archived_space_move';
/** g2's #625 refusal: a page with no restriction of its own may not be moved INTO a restricted section. */
export const RESTRICTED_SECTION_ENTRY = 'ccc_page_restricted_section_entry';

/**
 * The walk the guard runs: from `start_id` up through `parent_page_id` (trashed and cross-space rows included), in
 * workspace `ws`, cycle-safe and bounded like `readPageLineage`. `found_restricted` = a restricted page on the walk;
 * `complete` = it reached a root. VOLATILE, so each call reads a fresh snapshot — after the caller's lock.
 */
const LINEAGE_FN = `
create or replace function ccc_page_lineage_facts(start_id uuid, ws uuid, out found_restricted boolean, out complete boolean)
language sql volatile as $fn$
  with recursive anc(id, parent_page_id, depth, path) as (
    select p.id, p.parent_page_id, 0, array[p.id]
    from pages p where p.id = start_id and p.workspace_id = ws
    union all
    select q.id, q.parent_page_id, a.depth + 1, a.path || q.id
    from anc a join pages q on q.id = a.parent_page_id and q.workspace_id = ws
    where a.depth < ${LIFECYCLE_MAX_DEPTH} and not (q.id = any(a.path))
  )
  select coalesce(bool_or(pa.page_id is not null), false), coalesce(bool_or(a.parent_page_id is null), false)
  from anc a left join page_access pa on pa.page_id = a.id
$fn$`;

/**
 * g1 + g2 on `pages`, one function behind two triggers (`TG_ARGV[0]` says which). It takes the per-workspace lock the
 * cycle guard and g0 take (unconditionally — a lock skipped on an unlocked read would reopen the race), and only then
 * reads, so every check sees whatever a concurrent restrict or move committed first.
 *  - g1 (`'space'`, on EVERY row an UPDATE sets `space_id` on, changed or not): refused for a page with its own
 *    restriction or under a restricted page (walked from its OLD parent; an unfinished walk counts as restricted).
 *    Only the engine's move-to-space sets `space_id`, and it then deletes every moved page's `page_access` rows and
 *    re-roots the page (#493 G2) — including a page whose `space_id` already equals the target (a descendant left
 *    in that space by a move that skipped it while trashed, then restored and restricted: legacy data from moves
 *    before #1072, or the #527 create race). So "the value did not change" is no reason to skip the check. A move
 *    carries the trashed sub-pages too (#1072), each one judged here like a live one.
 *    And (#589) a REAL space change of a page whose OLD space is archived is refused with its own code:
 *    an archived space is frozen against irreversible removal, and a direct space admin (who keeps `edit` there)
 *    could otherwise move its pages out and purge them from the live space. A move WITHIN the archived space, and a
 *    move into one, are not this rule's business.
 *  - g2 (`'parent'`, only on a REAL parent change), for a page with no restriction of its own, in this order:
 *      1. refused (strip) when it takes the page out from under its last restricted ancestor (an unfinished walk
 *         counts as restricted before the move and as unrestricted after it);
 *      2. refused (entry, #625) when its new parent's lineage is restricted or cannot be walked to a root: a page's
 *         own restriction replaces its ancestors' (grants are page-local), so it would be locked there with no grant
 *         that can open it — visible to nobody. Restrict it first; a create under such a parent restricts the new
 *         page itself (`authz/page-write/create-under-parent.ts`).
 *    A move within a section is therefore refused too, unless the page carries its own restriction.
 */
const GUARD_FN = `
create or replace function ccc_page_restriction_guard() returns trigger language plpgsql as $fn$
declare
  own boolean;
  before_restricted boolean := false;
  before_complete boolean := true;
  after_restricted boolean := false;
  after_complete boolean := true;
begin
  -- g2 skips a space change: that row also fires the space trigger, and g1 refuses whatever g2 would (g1 passing
  -- means no restriction on or above the page, so there is nothing to strip). One owner per row, one refusal code.
  if tg_argv[0] = 'parent' and (new.parent_page_id is not distinct from old.parent_page_id
                                or new.space_id is distinct from old.space_id) then
    return new;
  end if;
  perform pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(new.workspace_id::text));
  select exists (select 1 from page_access pa where pa.page_id = new.id) into own;
  if old.parent_page_id is not null then
    select f.found_restricted, f.complete into before_restricted, before_complete
      from ccc_page_lineage_facts(old.parent_page_id, new.workspace_id) f;
  end if;
  if tg_argv[0] = 'space' then
    if new.space_id is distinct from old.space_id
       and exists (select 1 from spaces s where s.id = old.space_id and s.deleted_at is not null) then
      raise exception 'page % is in an archived space and cannot move to another space', new.id
        using errcode = 'check_violation', constraint = '${ARCHIVED_SPACE_MOVE}';
    end if;
    if own or before_restricted or not before_complete then
      raise exception 'page % is restricted or in a restricted section and cannot move to another space', new.id
        using errcode = 'check_violation', constraint = '${RESTRICTED_SPACE_MOVE}';
    end if;
    return new;
  end if;
  if own then
    return new;
  end if;
  if new.parent_page_id is not null then
    select f.found_restricted, f.complete into after_restricted, after_complete
      from ccc_page_lineage_facts(new.parent_page_id, new.workspace_id) f;
  end if;
  if (before_restricted or not before_complete) and not after_restricted then
    raise exception 'moving page % under % would take it out of its restricted section', new.id, new.parent_page_id
      using errcode = 'check_violation', constraint = '${RESTRICTION_STRIP}';
  end if;
  if after_restricted or not after_complete then
    raise exception 'moving page % under % would put it in a restricted section without its own restriction', new.id,
      new.parent_page_id using errcode = 'check_violation', constraint = '${RESTRICTED_SECTION_ENTRY}';
  end if;
  return new;
end
$fn$`;

/**
 * g0 on `page_access`: a restriction written takes the same per-workspace lock, then takes its `space_id` from the
 * page itself. So a restrict and a move serialize (a restrict cannot be erased by a move-to-space that read
 * the page before it), and `page_access.space_id` never goes stale — a stale one is deleted by the cascade when the
 * OLD space is deleted, silently lifting the restriction. The page's workspace never changes, so reading it before
 * the lock is safe; a missing page is left to the foreign key.
 */
const ACCESS_FN = `
create or replace function ccc_page_access_guard() returns trigger language plpgsql as $fn$
declare
  ws uuid;
  sp uuid;
begin
  select p.workspace_id into ws from pages p where p.id = new.page_id;
  if not found then
    return new;
  end if;
  perform pg_advisory_xact_lock(${CYCLE_LOCK_CLASS}, hashtext(ws::text));
  select p.space_id into sp from pages p where p.id = new.page_id;
  if found then
    new.space_id := sp;
  end if;
  return new;
end
$fn$`;

const GUARD_TRIGGER = `
create trigger ccc_page_restriction_guard
before update of parent_page_id on pages
for each row execute function ccc_page_restriction_guard('parent')`;

const SPACE_TRIGGER = `
create trigger ccc_page_space_guard
before update of space_id on pages
for each row execute function ccc_page_restriction_guard('space')`;

const ACCESS_TRIGGER = `
create trigger ccc_page_access_guard
before insert or update on page_access
for each row execute function ccc_page_access_guard()`;

/** Changes whenever any DDL above does; part of the stamp on the functions, so an unchanged boot runs no DDL. */
export const PAGE_RESTRICTION_GUARD_VERSION = ddlVersion([
  LINEAGE_FN,
  GUARD_FN,
  ACCESS_FN,
  GUARD_TRIGGER,
  SPACE_TRIGGER,
  ACCESS_TRIGGER,
]);

const RESTRICTION_GUARD_INSTALL: VersionedInstallSpec = {
  lockKey: INSTALL_LOCK_KEY,
  version: PAGE_RESTRICTION_GUARD_VERSION,
  steps: [
    { sql: LINEAGE_FN },
    { sql: GUARD_FN },
    { sql: ACCESS_FN },
    { sql: 'drop trigger if exists ccc_page_access_guard on page_access', locks: ['page_access'] },
    { sql: ACCESS_TRIGGER, locks: ['page_access'] },
    { sql: 'drop trigger if exists ccc_page_restriction_guard on pages', locks: ['pages'] },
    { sql: GUARD_TRIGGER, locks: ['pages'] },
    { sql: 'drop trigger if exists ccc_page_space_guard on pages', locks: ['pages'] },
    { sql: SPACE_TRIGGER, locks: ['pages'] },
  ],
  functions: ['ccc_page_lineage_facts(uuid, uuid)', 'ccc_page_restriction_guard()', 'ccc_page_access_guard()'],
  triggers: [
    { table: 'page_access', name: 'ccc_page_access_guard', fn: 'ccc_page_access_guard()' },
    { table: 'pages', name: 'ccc_page_restriction_guard', fn: 'ccc_page_restriction_guard()' },
    { table: 'pages', name: 'ccc_page_space_guard', fn: 'ccc_page_restriction_guard()' },
  ],
};

/**
 * CCC service-bridge — NOT upstream Docmost code (#493, #545).
 *
 * Installs the database guards that keep a restriction from being taken away by anything but an explicit
 * unrestrict (or a purge): g1/g2 on `pages` (`ccc_page_restriction_guard`) and g0 on `page_access`
 * (`ccc_page_access_guard`). They are the backstop the SpiceDB projection cannot be: the engine's own move-to-space
 * deletes the subtree's restrictions and a restore that detaches from a trashed parent drops an inherited one — in
 * the database, where no projection can recover them. A refusal raises SQLSTATE 23514 with a `ccc_page_*`
 * constraint, which `PageGuardConflictInterceptor` turns into a 409; the whole statement (and its transaction) rolls
 * back, so a refused move writes nothing, outbox rows included.
 *
 * A boot installer in the excluded `service-bridge/` prefix (zero upstream edits), remote-mode only, on the shared
 * `versioned-installer.ts` protocol: an unchanged guard (its functions' and triggers' definitions as installed, all
 * three triggers enabled) runs no DDL, a changed one waits at most `lock_timeout` for each table lock before
 * retrying, and a remote boot that cannot establish the guard throws.
 */
@Injectable()
export class PageRestrictionGuardInstaller implements OnApplicationBootstrap {
  private readonly logger = new Logger(PageRestrictionGuardInstaller.name);
  private readonly maxAttempts = sanitizeInt(process.env.PAGE_RESTRICTION_GUARD_INSTALL_MAX_ATTEMPTS, 30, 1);
  private readonly retryMs = sanitizeInt(process.env.PAGE_RESTRICTION_GUARD_INSTALL_RETRY_MS, 2000, 0);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.mode !== 'remote') {
      this.logger.log('AUTHZ_MODE is not remote — skipping page restriction guard install');
      return;
    }
    await runBootInstaller({
      label: 'page restriction guard',
      logger: this.logger,
      maxAttempts: this.maxAttempts,
      retryMs: this.retryMs,
      install: () => this.install(),
    });
  }

  /** True when the installed functions and triggers are this version's definitions and all three triggers are enabled. */
  isCurrent(): Promise<boolean> {
    return isVersionCurrent(this.db, RESTRICTION_GUARD_INSTALL);
  }

  /** Idempotent: returns false (and runs no DDL) when the guard is already current. */
  install(): Promise<boolean> {
    return installVersioned(this.db, RESTRICTION_GUARD_INSTALL);
  }
}
