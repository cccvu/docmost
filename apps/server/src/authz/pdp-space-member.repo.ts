import { Inject, Injectable } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { SpaceRepo } from '@docmost/db/repos/space/space.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { UserSpaceRole } from '@docmost/db/repos/space/types';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import { executeWithCursorPagination } from '@docmost/db/pagination/cursor-pagination';
import { SpaceRole } from '../common/helpers/types/permission';
import { HttpAuthzClient } from './http-authz.client';
import { authzUnavailable } from './authz-unavailable';

/** The #542 strict mapping from the PDP's space bits to a native role (see `getUserSpaceRoles`). */
export function strictSpaceRole(administer: boolean, edit: boolean, view: boolean): SpaceRole | null {
  return view ? (edit ? (administer ? SpaceRole.ADMIN : SpaceRole.WRITER) : SpaceRole.READER) : null;
}

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * PDP-backed SpaceMemberRepo: the space-access DECISIONS come from the platform (SpiceDB), not the
 * local space_members table. Everything not overridden delegates to the upstream repo (the table is
 * a transitional mirror kept in sync by the platform relay/reconciler). Docmost user ids are passed
 * as an external subject ref; the platform translates them to canonical principal ids.
 */
@Injectable()
export class PdpSpaceMemberRepo extends SpaceMemberRepo {
  constructor(
    @InjectKysely() private readonly kysely: KyselyDB,
    groupRepo: GroupRepo,
    private readonly spaces: SpaceRepo,
    @Inject(CACHE_MANAGER) cacheManager: Cache,
    private readonly authz: HttpAuthzClient,
  ) {
    super(kysely, groupRepo, spaces, cacheManager);
  }

  private subject(userId: string) {
    return { provider: 'docmost', externalId: userId } as const;
  }

  /**
   * Synthesize the space role from the PDP's space administer/edit/view — STRICTLY, so the native engine never
   * grants more than the PDP does (#542):
   *
   *   no view                        → no role
   *   view, no edit                  → reader   (administer or not)
   *   view + edit, no administer     → writer
   *   view + edit + administer       → admin
   *
   * Why: every native content path takes its decision from this role — CASL (`SpaceAbilityFactory`) and the collab
   * connect (`AuthenticationExtension`) both read it. CASL `admin` holds `Manage` on Page, i.e. full read/write on
   * every unrestricted page, so it must need edit AND view; `writer` needs both too. A binding that grants administer
   * without view (a `manage_members`-only role, ADR 0025) or edit without view must never map to admin or writer: it
   * would reach content the PDP refuses (#542). With no view there is no role at all: `SpaceAbilityFactory` answers 404
   * and the collab connect Unauthorized. That one rule closes page info (by id or slug), update, trash, restore, move,
   * create, import, the sidebar, comments, shares, uploads and permanent delete (CASL Manage Settings) for a view-less
   * space admin. Space administration itself (members, settings, page ACLs) does not depend on this role: the console
   * and `/v1` decide it on `space#administer` (and the ACL write service in remote mode, see
   * `PageRestrictionService.authorize`).
   *
   * Accepted loss (ADR 0025 amendment): an administer + view holder without edit becomes a native READER, so the
   * native-only space settings (space update, icon, comment moderation, native space export) are gone for them.
   *
   * #696: a PDP that could not answer (a transport error, a timeout, a non-2xx, a malformed answer) is a 503, never
   * a role and never "no role": no role reads to every caller as a permanent deny (`SpaceAbilityFactory` answers 404
   * "Space permissions not found"), which a client cannot tell from a real one and so never retries. Still fail
   * closed — a throw grants nothing. `live-access/collab-access.decision.ts` applies the same mapping to open collab
   * connections (pinned by `collab-access-parity.spec.ts`), where a failure is `unknown` instead.
   */
  override async getUserSpaceRoles(userId: string, spaceId: string): Promise<UserSpaceRole[]> {
    const results = await this.authz.tryCheckBulk(this.subject(userId), [
      { permission: 'administer', resourceType: 'space', resourceId: spaceId },
      { permission: 'edit', resourceType: 'space', resourceId: spaceId },
      { permission: 'view', resourceType: 'space', resourceId: spaceId },
    ]);
    if (!results) throw authzUnavailable();
    const [admin, edit, view] = results;
    const role = strictSpaceRole(admin, edit, view);
    // Mirror the upstream contract: undefined (not []) when the user has no role in the space.
    return role ? [{ userId, role }] : (undefined as unknown as UserSpaceRole[]);
  }

  /**
   * Reverse index: the space ids this user may view, straight from the PDP. #716: a PDP that could not answer is a
   * 503, never `[]` — upstream reads `[]` as "member of no space" (an empty favorites, labels, shares or suggestions
   * list, and a 403 from the favorites space check). The socket.io connect is the one caller that degrades instead
   * (`ws-connection/ws-space-rooms.ts`): a throw there would kill the socket for the session.
   */
  override async getUserSpaceIds(userId: string): Promise<string[]> {
    const ids = await this.authz.tryLookupResources(this.subject(userId), 'view', 'space');
    if (ids === null) throw authzUnavailable();
    return ids;
  }

  /**
   * Reverse index (recipient filter): of `userIds`, which may VIEW the space — from the PDP, not the
   * local mirror. Powers notification/digest fan-out. Bounded candidate list → subject-side filter. #716: a PDP that
   * could not answer is a 503, never a partial or empty recipient set.
   */
  override async getUserIdsWithSpaceAccess(userIds: string[], spaceId: string): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const ids = await this.authz.tryFilterSubjects('view', 'space', spaceId, userIds);
    if (ids === null) throw authzUnavailable();
    return new Set(ids);
  }

  /**
   * The caller's strict #542 role in each of `spaceIds` (absent: no role), from the PDP in three set calls
   * (filter-resources is chunked; check-bulk's 256-item cap would not fit a long space list). #716: any call the PDP
   * could not answer is a 503, never a partial map.
   */
  private async strictRoles(userId: string, spaceIds: string[]): Promise<Map<string, SpaceRole>> {
    const subject = this.subject(userId);
    const [view, edit, administer] = await Promise.all(
      (['view', 'edit', 'administer'] as const).map((p) =>
        this.authz.tryFilterResources(subject, p, 'space', spaceIds),
      ),
    );
    if (view === null || edit === null || administer === null) throw authzUnavailable();
    const canEdit = new Set(edit);
    const canAdminister = new Set(administer);
    const roles = new Map<string, SpaceRole>();
    for (const id of view) roles.set(id, strictSpaceRole(canAdminister.has(id), canEdit.has(id), true) as SpaceRole);
    return roles;
  }

  /**
   * The role column of the native space list (`POST /api/spaces`): the strict #542 role from the PDP, one row per
   * space the caller may view, never the local `space_members` mirror (which would show a role the PDP no longer
   * grants). A 503 when the PDP cannot answer.
   */
  override async getUserRolesForSpaces(
    userId: string,
    spaceIds: string[],
  ): Promise<{ spaceId: string; role: string }[]> {
    if (spaceIds.length === 0) return [];
    const roles = await this.strictRoles(userId, spaceIds);
    return spaceIds.filter((id) => roles.has(id)).map((id) => ({ spaceId: id, role: roles.get(id) as string }));
  }

  /**
   * The native space list (`POST /api/spaces`, the space switcher): the spaces the PDP lets the caller view, never
   * the local membership mirror, which keeps the member rows of an archived space (archive is a soft delete) and
   * misses spaces granted only through a platform role binding. An archived space (`deleted_at` set) is listed only
   * to a caller whose strict role there is admin, the one role the PDP keeps on an archived space; the local
   * `deleted_at` check also holds if the PDP's archive marker is missing. Same rows, filter, order and cursor as
   * upstream. #716: a PDP that cannot answer is a 503, never an empty or partial list.
   */
  override async getUserSpaces(userId: string, pagination: PaginationOptions) {
    const viewable = await this.getUserSpaceIds(userId);
    const archived =
      viewable.length === 0
        ? []
        : (
            await this.kysely
              .selectFrom('spaces')
              .select('id')
              .where(sql<boolean>`spaces.id = any(${viewable}::uuid[])`)
              .where('deletedAt', 'is not', null)
              .execute()
          ).map((r) => r.id);
    const roles = archived.length === 0 ? new Map<string, SpaceRole>() : await this.strictRoles(userId, archived);
    const keptArchived = archived.filter((id) => roles.get(id) === SpaceRole.ADMIN);

    let query = this.kysely
      .selectFrom('spaces')
      .selectAll()
      .select((eb) => [this.spaces.withMemberCount(eb)])
      .where(sql<boolean>`spaces.id = any(${viewable}::uuid[])`)
      // Re-checked here, not only above: a space archived after the lookup stays out.
      .where(sql<boolean>`(spaces.deleted_at is null or spaces.id = any(${keptArchived}::uuid[]))`);

    if (pagination.query) {
      query = query.where((eb) =>
        eb(
          sql`f_unaccent(name)`,
          'ilike',
          sql`f_unaccent(${'%' + pagination.query + '%'})`,
        ).or(
          sql`f_unaccent(description)`,
          'ilike',
          sql`f_unaccent(${'%' + pagination.query + '%'})`,
        ),
      );
    }

    return executeWithCursorPagination(query, {
      perPage: pagination.limit,
      cursor: pagination.cursor,
      beforeCursor: pagination.beforeCursor,
      fields: [
        { expression: 'name', direction: 'asc' },
        { expression: 'id', direction: 'asc' },
      ],
      parseCursor: (cursor) => ({ name: cursor.name, id: cursor.id }),
    });
  }
}
