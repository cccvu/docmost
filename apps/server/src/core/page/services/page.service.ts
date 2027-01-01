import {
  BadRequestException,
  ConflictException, // CCC seam #121 (wiki-v2 #1072)
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreatePageDto, ContentFormat } from '../dto/create-page.dto';
import { ContentOperation, UpdatePageDto } from '../dto/update-page.dto';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { InsertablePage, Page, User } from '@docmost/db/types/entity.types';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import {
  CursorPaginationResult,
  executeWithCursorPagination,
} from '@docmost/db/pagination/cursor-pagination';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { MovePageDto } from '../dto/move-page.dto';
import { generateSlugId } from '../../../common/helpers';
import { getPageTitle } from '../../../common/helpers';
import { dbOrTx, executeTx } from '@docmost/db/utils';
import { AttachmentRepo } from '@docmost/db/repos/attachment/attachment.repo';
import { v7 as uuid7 } from 'uuid';
import {
  createYdocFromJson,
  getAttachmentIds,
  getProsemirrorContent,
  isAttachmentNode,
  removeMarkTypeFromDoc,
} from '../../../common/helpers/prosemirror/utils';
import {
  jsonToNode,
  jsonToText,
} from 'src/collaboration/collaboration.util';
import {
  CopyPageMapEntry,
  ICopyPageAttachment,
} from '../dto/duplicate-page.dto';
import { Node as PMNode } from '@tiptap/pm/model';
import { StorageService } from '../../../integrations/storage/storage.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import { EventName } from '../../../common/events/event.contants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CollaborationGateway } from '../../../collaboration/collaboration.gateway';
import {
  INTERNAL_LINK_REGEX,
  extractPageSlugId,
} from '../../../integrations/export/utils';
// CCC #626 (UPSTREAM_MODIFICATIONS #121): HTML/Markdown is converted off the event loop, within fixed bounds.
import { parseUntrustedContent } from '../../../editor-compat/content-parse/content-parse.service';
// CCC #573 (UPSTREAM_MODIFICATIONS #121): remote mode refuses a duplicate that would drop a restriction.
import { copyBusyAsEngineBusy, hasCopyRestrictionGuard } from '../../../authz/page-copy/copy-restriction.guard';
// CCC #716 (UPSTREAM_MODIFICATIONS #121): an append/prepend to a page already at the API size cap is refused 422.
import { applyWithinPageCap, assertPageCanGrow } from '../../../authz/page-write/page-size';
import { CollabQuiescedException } from '../../../authz/collab-ingress/collab-quiesce'; // CCC seam #121 (wiki-v2 #919)
// CCC #781 (UPSTREAM_MODIFICATIONS #121): content the collab editor would delete or crash on is refused, 400/422.
import { assertCollabSafeContent } from '../../../authz/collab-ingress/content-rules';
// CCC seam #121: a create (and a same-space duplicate) under a parent locks the parent row in its transaction; a
// create in its own transaction notes its commit for the route's answer.
import {
  insertUnderLockedParent,
  lockParentForInsert,
  noteCommittedCreate,
} from '../../../authz/page-write/create-under-parent';
import { WatcherService } from '../../watcher/watcher.service';
import { sql } from 'kysely';
import { TransclusionService } from '../transclusion/transclusion.service';
import { attachTrashContent } from '../../../authz/page-list/trash-content';
// CCC seam #121: in a space with no restriction rows, a parent whose own lineage is not open lists only the children
// the user may view AND holds a grant on; a listing's expand arrows show only for a non-empty child listing.
import {
  sidebarChildGrants,
  sidebarOpenListingHiddenArrows,
  sidebarParentsWithListableChildren,
} from '../../../authz/page-list/sidebar-child-grants';

@Injectable()
export class PageService {
  private readonly logger = new Logger(PageService.name);

  constructor(
    private pageRepo: PageRepo,
    private pagePermissionRepo: PagePermissionRepo,
    private attachmentRepo: AttachmentRepo,
    @InjectKysely() private readonly db: KyselyDB,
    private readonly storageService: StorageService,
    @InjectQueue(QueueName.ATTACHMENT_QUEUE) private attachmentQueue: Queue,
    @InjectQueue(QueueName.AI_QUEUE) private aiQueue: Queue,
    @InjectQueue(QueueName.GENERAL_QUEUE) private generalQueue: Queue,
    private eventEmitter: EventEmitter2,
    private collaborationGateway: CollaborationGateway,
    private readonly watcherService: WatcherService,
    private readonly transclusionService: TransclusionService,
  ) {}

  async findById(
    pageId: string,
    includeContent?: boolean,
    includeYdoc?: boolean,
    includeSpace?: boolean,
  ): Promise<Page> {
    return this.pageRepo.findById(pageId, {
      includeContent,
      includeYdoc,
      includeSpace,
    });
  }

  async create(
    userId: string,
    workspaceId: string,
    createPageDto: CreatePageDto,
    trx?: KyselyTransaction,
    isBase: boolean = false,
  ): Promise<Page> {
    let parentPageId = undefined;

    // check if parent page exists
    if (createPageDto.parentPageId) {
      const parentPage = await this.pageRepo.findById(
        createPageDto.parentPageId,
      );

      if (
        !parentPage ||
        parentPage.deletedAt ||
        parentPage.spaceId !== createPageDto.spaceId
      ) {
        throw new NotFoundException('Parent page not found');
      }

      parentPageId = parentPage.id;
    }

    let content = undefined;
    let textContent = undefined;
    let ydoc = undefined;

    if (createPageDto?.content && createPageDto?.format) {
      const prosemirrorJson = await this.parseProsemirrorContent(
        createPageDto.content,
        createPageDto.format,
      );

      content = prosemirrorJson;
      textContent = jsonToText(prosemirrorJson);
      ydoc = createYdocFromJson(prosemirrorJson);
    }

    // CCC seam #121: under a parent, the parent row is read FOR SHARE and checked again, and the position read and the
    // insert run, in one transaction (the caller's, or one opened here), so a concurrent move or trash of the parent
    // either waits for this create or makes it a 404 (authz/page-write/create-under-parent).
    const insert = async (tx?: KyselyTransaction) =>
      this.pageRepo.insertPage({
        slugId: generateSlugId(),
        title: createPageDto.title,
        position: await this.nextPagePosition(
          createPageDto.spaceId,
          parentPageId,
          tx,
        ),
        icon: createPageDto.icon,
        parentPageId: parentPageId,
        spaceId: createPageDto.spaceId,
        creatorId: userId,
        workspaceId: workspaceId,
        lastUpdatedById: userId,
        isBase,
        content,
        textContent,
        ydoc,
      }, tx);
    const page = parentPageId
      ? await insertUnderLockedParent(
          this.db,
          trx,
          { parentPageId, spaceId: createPageDto.spaceId, workspaceId },
          insert,
        )
      : await insert(trx);

    if (trx) {
      // Add the watcher inside the caller's transaction so the async worker
      // never inserts against an uncommitted page (FK violation on bases).
      await this.watcherService.addPageWatchers(
        [userId],
        page.id,
        createPageDto.spaceId,
        workspaceId,
        trx,
      );
    } else {
      noteCommittedCreate(page); // CCC seam #121 (wiki-v2 #1485): committed; the route's view check may still fail
      this.generalQueue
        .add(QueueJob.ADD_PAGE_WATCHERS, {
          userIds: [userId],
          pageId: page.id,
          spaceId: createPageDto.spaceId,
          workspaceId,
        })
        .catch((err) =>
          this.logger.warn(`Failed to queue add-page-watchers: ${err.message}`),
        );
    }

    return page;
  }

  async nextPagePosition(
    spaceId: string,
    parentPageId?: string,
    trx?: KyselyTransaction, // CCC seam #121 (#616): optional caller trx
  ) {
    let pagePosition: string;

    const lastPageQuery = dbOrTx(this.db, trx)
      .selectFrom('pages')
      .select(['position'])
      .where('spaceId', '=', spaceId)
      .where('deletedAt', 'is', null)
      .orderBy('position', (ob) => ob.collate('C').desc())
      .limit(1);

    if (parentPageId) {
      // check for children of this page
      const lastPage = await lastPageQuery
        .where('parentPageId', '=', parentPageId)
        .executeTakeFirst();

      if (!lastPage) {
        pagePosition = generateJitteredKeyBetween(null, null);
      } else {
        // if there is an existing page, we should get a position below it
        pagePosition = generateJitteredKeyBetween(lastPage.position, null);
      }
    } else {
      // for root page
      const lastPage = await lastPageQuery
        .where('parentPageId', 'is', null)
        .executeTakeFirst();

      // if no existing page, make this the first
      if (!lastPage) {
        pagePosition = generateJitteredKeyBetween(null, null); // we expect "a0"
      } else {
        // if there is an existing page, we should get a position below it
        pagePosition = generateJitteredKeyBetween(lastPage.position, null);
      }
    }

    return pagePosition;
  }

  // CCC seam #121 (#616): optional caller `trx` for the row write and the read-back; omitted = unchanged. A content
  // write still goes through the collab document (outside any transaction) — the CCC caller sends none.
  async update(
    page: Page,
    updatePageDto: UpdatePageDto,
    user: User,
    trx?: KyselyTransaction,
  ): Promise<Page> {
    // CCC #716: refuse an append/prepend to a page at the cap BEFORE the row write, so a refused write renames nothing.
    // CCC #781: likewise parse (and refuse) the content before the row write; updatePageContent applies this parse.
    let parsedContent: unknown;
    if (updatePageDto.content && updatePageDto.operation && updatePageDto.format) {
      // CCC #919: nor while collab is quiesced — the content write would be refused after the row write (503 engine_busy).
      if (this.collaborationGateway.isQuiesced()) throw new CollabQuiescedException();
      await assertPageCanGrow(this.db, page.id, updatePageDto.operation);
      parsedContent = await this.parseProsemirrorContent(updatePageDto.content, updatePageDto.format);
    }
    const contributors = new Set<string>(page.contributorIds);
    contributors.add(user.id);
    const contributorIds = Array.from(contributors);

    await this.pageRepo.updatePage(
      {
        title: updatePageDto.title,
        icon: updatePageDto.icon,
        lastUpdatedById: user.id,
        updatedAt: new Date(),
        contributorIds: contributorIds,
      },
      page.id,
      trx,
    );

    this.generalQueue
      .add(QueueJob.ADD_PAGE_WATCHERS, {
        userIds: [user.id],
        pageId: page.id,
        spaceId: page.spaceId,
        workspaceId: page.workspaceId,
      })
      .catch((err) =>
        this.logger.warn(`Failed to queue add-page-watchers: ${err.message}`),
      );

    if (
      updatePageDto.content &&
      updatePageDto.operation &&
      updatePageDto.format
    ) {
      await this.updatePageContent(
        page.id,
        updatePageDto.content,
        updatePageDto.operation,
        updatePageDto.format,
        user,
        parsedContent,
      );
    }

    return await this.pageRepo.findById(page.id, {
      includeSpace: true,
      includeContent: true,
      includeCreator: true,
      includeLastUpdatedBy: true,
      includeContributors: true,
      trx,
    });
  }

  async updatePageContent(
    pageId: string,
    content: string | object,
    operation: ContentOperation,
    format: ContentFormat,
    user: User,
    parsed?: unknown, // CCC #781 (seam #121): update()'s own parse, made before its row write
  ): Promise<void> {
    const prosemirrorJson = parsed ?? (await this.parseProsemirrorContent(content, format));

    const documentName = `page.${pageId}`;
    // CCC #716: an append/prepend re-checks the page cap and applies under the page's growth lock. A replace just applies.
    await applyWithinPageCap(this.db, pageId, operation, () =>
      this.collaborationGateway.handleYjsEvent(
        'updatePageContent',
        documentName,
        { operation, prosemirrorJson, user },
      ),
    );
  }

  async getSidebarPages(
    spaceId: string,
    pagination: PaginationOptions,
    pageId?: string,
    userId?: string,
    spaceCanEdit?: boolean,
  ): Promise<CursorPaginationResult<Partial<Page> & { hasChildren: boolean }>> {
    let query = this.db
      .selectFrom('pages')
      .select([
        'id',
        'slugId',
        'title',
        'icon',
        'position',
        'parentPageId',
        'spaceId',
        'creatorId',
        'isBase',
        'deletedAt',
      ])
      .select((eb) => this.pageRepo.withHasChildren(eb))
      .where('deletedAt', 'is', null)
      .where('spaceId', '=', spaceId);

    if (pageId) {
      query = query.where('parentPageId', '=', pageId);
    } else {
      query = query.where('parentPageId', 'is', null);
    }

    const result = await executeWithCursorPagination(query, {
      perPage: pagination.limit,
      cursor: pagination.cursor,
      beforeCursor: pagination.beforeCursor,
      fields: [
        {
          expression: 'position',
          direction: 'asc',
          orderModifier: (ob) => ob.collate('C').asc(),
          cursorExpression: sql`position collate "C"`,
        },
        { expression: 'id', direction: 'asc' },
      ],
      parseCursor: (cursor) => ({
        position: cursor.position,
        id: cursor.id,
      }),
    });

    if (userId && result.items.length > 0) {
      const hasRestrictions =
        await this.pagePermissionRepo.hasRestrictedPagesInSpace(spaceId);
      // CCC seam #121: decided by the parent's own lineage, not only by the space's restriction rows.
      const grantedChildren = hasRestrictions
        ? null
        : await sidebarChildGrants(
            this.db,
            pageId,
            userId,
            result.items.map((p: any) => p.id),
          );
      // CCC seam #121: the expand arrows' PDP probe asks view only.
      const viewable = (ids: string[]) =>
        this.pagePermissionRepo.filterAccessiblePageIds({
          pageIds: ids,
          userId,
        });

      if (!hasRestrictions && !grantedChildren) {
        // CCC seam #121: a listed page with a restriction of its own lists grant-filtered; its arrow follows that.
        const hiddenArrows = await sidebarOpenListingHiddenArrows(
          this.db,
          spaceId,
          userId,
          result.items,
          viewable,
        );
        result.items = result.items.map((p: any) => ({
          ...p,
          canEdit: spaceCanEdit ?? true,
          hasChildren: p.hasChildren && !hiddenArrows.has(p.id),
        }));
      } else {
        const pageIds = result.items.map((p: any) => p.id);

        const accessiblePages =
          await this.pagePermissionRepo.filterAccessiblePageIdsWithPermissions(
            pageIds,
            userId,
          );

        const permissionMap = new Map(
          accessiblePages.map((p) => [p.id, p.canEdit]),
        );

        result.items = result.items
          .filter(
            (p: any) =>
              permissionMap.has(p.id) &&
              (!grantedChildren || grantedChildren.has(p.id)),
          )
          .map((p: any) => ({
            ...p,
            canEdit: permissionMap.get(p.id) && (spaceCanEdit ?? true),
          }));

        const pagesWithChildren = result.items.filter(
          (p: any) => p.hasChildren,
        );
        if (pagesWithChildren.length > 0) {
          const parentIds = pagesWithChildren.map((p: any) => p.id);
          // CCC seam #121: each child's own listing filters (grant, PDP view) decide its arrow.
          const hasAccessibleChildrenSet =
            await sidebarParentsWithListableChildren(
              this.db,
              spaceId,
              userId,
              parentIds,
              grantedChildren !== null,
              viewable,
            );

          result.items = result.items.map((p: any) => ({
            ...p,
            hasChildren: p.hasChildren && hasAccessibleChildrenSet.has(p.id),
          }));
        }
      }
    }

    return result;
  }

  // CCC seam #121 (#616): optional caller transaction (`callerTrx`, so the callback's own `trx` keeps its name). The
  // walk, the position reads and the writes join it; omitted = unchanged (positions are still read outside the tx).
  // CCC seam #121 (wiki-v2 #1072, upstream 60047d64d): the root's same-space TRASHED descendants move too, keeping
  // their parent and trash stamp, through the SAME access filter and orphan pass as the live pages; a trashed root, or
  // one the mover cannot see, is a 404. The transaction first locks the planned rows and walks again under the locks:
  // a tree that changed since the plan is a 409 with nothing written, and every write goes by the locked ids.
  async movePageToSpace(
    rootPage: Page,
    spaceId: string,
    userId: string,
    callerTrx?: KyselyTransaction,
  ) {
    let childPageIds: string[] = [];

    // CCC seam #121 (#1072): the live walk and the trashed walk below it, as one plan.
    const allPages = await this.moveToSpaceTree(rootPage, callerTrx);

    // Filter to only accessible pages while maintaining tree integrity
    const accessiblePages = await this.filterAccessibleTreePages(
      allPages,
      rootPage.id,
      userId,
      rootPage.spaceId,
    );
    const accessibleIds = new Set(accessiblePages.map((p) => p.id));
    // CCC seam #121 (#1072): a trashed root has no live walk; never move it alone, away from its trash.
    if (!accessibleIds.has(rootPage.id)) {
      throw new NotFoundException('Page to move not found');
    }

    // Find inaccessible pages whose parent is being moved - these need to be orphaned
    const pagesToOrphan = allPages.filter(
      (p) =>
        !accessibleIds.has(p.id) &&
        p.parentPageId &&
        accessibleIds.has(p.parentPageId),
    );

    await executeTx(this.db, async (trx) => {
      // CCC seam #121 (#1072): before any write (and so before the g1 guard's workspace lock).
      await this.lockMoveToSpaceTree(rootPage, allPages, trx);

      // trashed pages below the moved ones go along, keeping their parents (CCC #1072: in the plan, filtered above)
      const trashedPageIds = accessiblePages
        .filter((p) => p.deletedAt)
        .map((p) => p.id);

      // Update root page
      const nextPosition = await this.nextPagePosition(spaceId, undefined, callerTrx);
      await this.pageRepo.updatePage(
        { spaceId, parentPageId: null, position: nextPosition },
        rootPage.id,
        trx,
      );

      const pageIdsToMove = accessiblePages
        .filter((p) => !p.deletedAt)
        .map((p) => p.id);
      const allPageIdsToMove = [...pageIdsToMove, ...trashedPageIds];

      childPageIds = pageIdsToMove.filter((id) => id !== rootPage.id);

      if (pageIdsToMove.length > 1) {
        // Update sub pages (all accessible pages except root)
        await this.pageRepo.updatePages({ spaceId }, childPageIds, trx);
      }

      if (trashedPageIds.length > 0) {
        await trx
          .updateTable('pages')
          .set({ spaceId })
          .where('id', 'in', trashedPageIds)
          .execute();
      }

      // CCC seam #121 (wiki-v2 #1083): the orphan pass runs after EVERY space write above, so the g1 guard judges the
      // root and each moved page before g2 judges an orphan's parent-only write. A refused move then answers g1's code
      // (one refusal code per move-to-space), never g2's, whose message points at a page the mover cannot see; g2 stays
      // the backstop. One exception, at the depth bound: a moved page exactly LIFECYCLE_MAX_DEPTH below the re-rooted
      // root leaves the orphan's g2 walk one step short, so g2 still answers (refused either way). Allowed moves end the
      // same (same transaction, same rows).
      // Orphan inaccessible child pages (make them root pages in original space)
      for (const page of pagesToOrphan) {
        const orphanPosition = await this.nextPagePosition(
          rootPage.spaceId,
          null,
          callerTrx,
        );
        await this.pageRepo.updatePage(
          { parentPageId: null, position: orphanPosition },
          page.id,
          trx,
        );
      }

      if (pageIdsToMove.length > 0) {
        // Clear page-level permissions - moved pages inherit destination space permissions
        // (page_permissions cascade deletes via foreign key)
        await trx
          .deleteFrom('pageAccess')
          .where('pageId', 'in', allPageIdsToMove)
          .execute();

        // update spaceId in shares
        await trx
          .updateTable('shares')
          .set({ spaceId: spaceId })
          .where('pageId', 'in', allPageIdsToMove)
          .execute();

        // Update comments
        await trx
          .updateTable('comments')
          .set({ spaceId: spaceId })
          .where('pageId', 'in', allPageIdsToMove)
          .execute();

        // Update page verifications
        await trx
          .updateTable('pageVerifications')
          .set({ spaceId: spaceId })
          .where('pageId', 'in', allPageIdsToMove)
          .execute();

        // Update page history
        await trx
          .updateTable('pageHistory')
          .set({ spaceId: spaceId })
          .where('pageId', 'in', allPageIdsToMove)
          .execute();

        // Update notifications — access follows the page after a move
        await trx
          .updateTable('notifications')
          .set({ spaceId: spaceId })
          .where('pageId', 'in', allPageIdsToMove)
          .execute();

        // Update attachments
        await this.attachmentRepo.updateAttachmentsByPageId(
          { spaceId },
          allPageIdsToMove,
          trx,
        );

        // Update watchers and remove those without access to new space
        await this.watcherService.movePageWatchersToSpace(
          allPageIdsToMove,
          spaceId,
          {
            trx,
          },
        );

        // trashed pages are embedded again when restored
        await this.aiQueue.add(QueueJob.PAGE_MOVED_TO_SPACE, {
          pageIds: pageIdsToMove,
          workspaceId: rootPage.workspaceId,
        });
      }
    }, callerTrx);

    return { childPageIds };
  }

  // CCC seam #121 (wiki-v2 #1072): what a move-to-space plans on — the live walk (`getPageAndDescendants`) and,
  // below it, upstream 60047d64d's trashed walk (same source space, reached through trashed pages only). Trashed rows
  // carry `deletedAt`; live rows have none.
  private async moveToSpaceTree(rootPage: Page, trx?: KyselyTransaction) {
    const livePages = await this.pageRepo.getPageAndDescendants(rootPage.id, {
      includeContent: false,
      trx,
    });
    const liveIds = livePages.map((p) => p.id);
    const trashedPages =
      liveIds.length > 0
        ? await dbOrTx(this.db, trx)
            .withRecursive('trashed_pages', (db) =>
              db
                .selectFrom('pages')
                .select(['id', 'parentPageId', 'spaceId', 'deletedAt'])
                .where('spaceId', '=', rootPage.spaceId)
                .where('deletedAt', 'is not', null)
                .where('parentPageId', 'in', liveIds)
                .unionAll((exp) =>
                  exp
                    .selectFrom('pages as p')
                    .select(['p.id', 'p.parentPageId', 'p.spaceId', 'p.deletedAt'])
                    .innerJoin('trashed_pages as tp', 'tp.id', 'p.parentPageId')
                    .where('p.spaceId', '=', rootPage.spaceId)
                    .where('p.deletedAt', 'is not', null),
                ),
            )
            .selectFrom('trashed_pages')
            .selectAll()
            .execute()
        : [];
    return [
      ...livePages.map((p) => ({ ...p, deletedAt: null as Date | null })),
      ...trashedPages,
    ];
  }

  // CCC seam #121 (wiki-v2 #1072): lock every planned row FOR NO KEY UPDATE, in id order (the lock the trash, restore,
  // purge and conditional writes take, so they wait for the move or it for them), then walk again under the locks.
  // Any page added, removed, trashed, restored or re-parented since the plan → 409, nothing written (retry).
  // Not covered, the create race's twin (wiki-v2 #527; creates are closed by `insertUnderLockedParent`): a same-space
  // re-parent of a page outside the tree under a locked row after the re-walk. Its foreign-key check takes only
  // `FOR KEY SHARE`, which this lock does not conflict with, so that page can stay live in the source space.
  private async lockMoveToSpaceTree(
    rootPage: Page,
    planned: Array<{ id: string; parentPageId: string | null; spaceId: string; deletedAt: Date | null }>,
    trx: KyselyTransaction,
  ) {
    const shape = (rows: typeof planned) =>
      rows
        .map((p) => `${p.id}|${p.parentPageId}|${p.spaceId}|${p.deletedAt ? 'trashed' : 'live'}`)
        .sort()
        .join(',');
    await trx
      .selectFrom('pages')
      .select('id')
      .where('id', 'in', [...new Set(planned.map((p) => p.id))])
      .where('workspaceId', '=', rootPage.workspaceId)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute();
    if (shape(await this.moveToSpaceTree(rootPage, trx)) !== shape(planned)) {
      throw new ConflictException({
        message:
          'The page tree changed during the move, so nothing was moved. Try again.',
        code: 'move_subtree_changed',
      });
    }
  }

  async duplicatePage(
    rootPage: Page,
    targetSpaceId: string | undefined,
    authUser: User,
  ) {
    const spaceId = targetSpaceId || rootPage.spaceId;
    const isDuplicateInSameSpace =
      !targetSpaceId || targetSpaceId === rootPage.spaceId;

    let nextPosition: string;

    if (isDuplicateInSameSpace) {
      // For duplicate in same space, position right after the original page
      nextPosition = generateJitteredKeyBetween(rootPage.position, null);
    } else {
      // For copy to different space, position at the end
      nextPosition = await this.nextPagePosition(spaceId);
    }

    const allPages = await this.pageRepo.getPageAndDescendants(rootPage.id, {
      includeContent: true,
    });

    // Filter to only accessible pages while maintaining tree integrity
    const pages = await this.filterAccessibleTreePages(
      allPages,
      rootPage.id,
      authUser.id,
      rootPage.spaceId,
    );

    const pageMap = new Map<string, CopyPageMapEntry>();
    pages.forEach((page) => {
      pageMap.set(page.id, {
        newPageId: uuid7(),
        newSlugId: generateSlugId(),
        oldSlugId: page.slugId,
      });
    });

    const slugIdMap = new Map<string, CopyPageMapEntry>();
    for (const [, entry] of pageMap) {
      slugIdMap.set(entry.oldSlugId, entry);
    }

    const attachmentMap = new Map<string, ICopyPageAttachment>();

    const insertablePages: InsertablePage[] = await Promise.all(
      pages.map(async (page) => {
        const pageContent = getProsemirrorContent(page.content);
        const pageFromMap = pageMap.get(page.id);

        const doc = jsonToNode(pageContent);
        const prosemirrorDoc = removeMarkTypeFromDoc(doc, 'comment');

        const attachmentIds = getAttachmentIds(prosemirrorDoc.toJSON());

        if (attachmentIds.length > 0) {
          attachmentIds.forEach((attachmentId: string) => {
            const newPageId = pageFromMap.newPageId;
            const newAttachmentId = uuid7();
            attachmentMap.set(attachmentId, {
              newPageId: newPageId,
              oldPageId: page.id,
              oldAttachmentId: attachmentId,
              newAttachmentId: newAttachmentId,
            });

            prosemirrorDoc.descendants((node: PMNode) => {
              if (isAttachmentNode(node.type.name)) {
                if (node.attrs.attachmentId === attachmentId) {
                  //@ts-ignore
                  node.attrs.attachmentId = newAttachmentId;

                  if (node.attrs.src) {
                    //@ts-ignore
                    node.attrs.src = node.attrs.src.replace(
                      attachmentId,
                      newAttachmentId,
                    );
                  }
                  if (node.attrs.src) {
                    //@ts-ignore
                    node.attrs.src = node.attrs.src.replace(
                      attachmentId,
                      newAttachmentId,
                    );
                  }
                }
              }
            });
          });
        }

        // Update internal page links in mention nodes
        prosemirrorDoc.descendants((node: PMNode) => {
          if (
            node.type.name === 'mention' &&
            node.attrs.entityType === 'page'
          ) {
            const referencedPageId = node.attrs.entityId;

            // Check if the referenced page is within the pages being copied
            if (referencedPageId && pageMap.has(referencedPageId)) {
              const mappedPage = pageMap.get(referencedPageId);
              //@ts-ignore
              node.attrs.entityId = mappedPage.newPageId;
              //@ts-ignore
              node.attrs.slugId = mappedPage.newSlugId;
            }
          }

          // Remap transclusion-reference source pages to their copies when
          // the source page is also being duplicated in the same operation.
          if (node.type.name === 'transclusionReference') {
            const sourcePageId = node.attrs.sourcePageId;
            if (sourcePageId && pageMap.has(sourcePageId)) {
              const mappedPage = pageMap.get(sourcePageId);
              //@ts-ignore
              node.attrs.sourcePageId = mappedPage.newPageId;
            }
          }

          // Update internal page links in link marks
          for (const mark of node.marks) {
            if (
              mark.type.name === 'link' &&
              mark.attrs.internal &&
              mark.attrs.href
            ) {
              const match = mark.attrs.href.match(INTERNAL_LINK_REGEX);
              if (match) {
                const slugId = extractPageSlugId(match[5]);
                if (slugId && slugIdMap.has(slugId)) {
                  const mappedPage = slugIdMap.get(slugId);
                  //@ts-ignore
                  mark.attrs.href = mark.attrs.href.replace(
                    slugId,
                    mappedPage.newSlugId,
                  );
                }
              }
            }
          }
        });

        const prosemirrorJson = prosemirrorDoc.toJSON();

        // Add "Copy of " prefix to the root page title only for duplicates in same space
        let title = page.title;
        if (isDuplicateInSameSpace && page.id === rootPage.id) {
          const originalTitle = getPageTitle(page.title);
          title = `Copy of ${originalTitle}`;
        }

        return {
          id: pageFromMap.newPageId,
          slugId: pageFromMap.newSlugId,
          title: title,
          icon: page.icon,
          content: prosemirrorJson,
          textContent: jsonToText(prosemirrorJson),
          ydoc: createYdocFromJson(prosemirrorJson),
          position: page.id === rootPage.id ? nextPosition : page.position,
          spaceId: spaceId,
          workspaceId: page.workspaceId,
          creatorId: authUser.id,
          lastUpdatedById: authUser.id,
          parentPageId:
            page.id === rootPage.id
              ? isDuplicateInSameSpace
                ? rootPage.parentPageId
                : null
              : page.parentPageId
                ? pageMap.get(page.parentPageId)?.newPageId
                : null,
        };
      }),
    );

    // CCC seam #121 (#573): the insert runs in a transaction that first lets the remote-mode repo refuse a copy
    // that would drop a restriction (authz/page-copy) — on this exact set, under the workspace guard lock. The
    // native repo has no guard: as upstream.
    // CCC seam #121: a copy in the same space goes under the original's parent, so that parent is read FOR SHARE and
    // checked first, in this transaction (as a create under a parent does; authz/page-write/create-under-parent), and
    // a busy SQLSTATE is the retryable 503 engine_busy (it rolled back; nothing was copied).
    await executeTx(this.db, async (trx) => {
      if (isDuplicateInSameSpace && rootPage.parentPageId) {
        await lockParentForInsert(trx, {
          parentPageId: rootPage.parentPageId,
          spaceId,
          workspaceId: rootPage.workspaceId,
        });
      }
      if (hasCopyRestrictionGuard(this.pagePermissionRepo)) {
        await this.pagePermissionRepo.assertCopyKeepsRestrictions(trx, {
          pageIds: pages.map((p) => p.id),
          rootPage,
          targetSpaceId: spaceId,
        });
      }
      await trx.insertInto('pages').values(insertablePages).execute();
    }).catch((err) => {
      throw copyBusyAsEngineBusy(err);
    });

    // Extract transclusions from every duplicated page and persist them in
    // one statement. Duplication bypasses Yjs onStoreDocument; brand-new
    // pages never have prior rows so we can skip the diff and just bulk-insert.
    try {
      await this.transclusionService.insertTransclusionsForPages(
        insertablePages.map((p) => ({
          id: p.id,
          workspaceId: p.workspaceId,
          content: p.content,
        })),
      );
    } catch (err) {
      this.logger.error(
        'Failed to insert transclusions for duplicated pages',
        err,
      );
    }

    try {
      await this.transclusionService.insertReferencesForPages(
        insertablePages.map((p) => ({
          id: p.id,
          workspaceId: p.workspaceId,
          content: p.content,
        })),
      );
    } catch (err) {
      this.logger.error(
        'Failed to insert transclusion references for duplicated pages',
        err,
      );
    }

    const insertedPageIds = insertablePages.map((page) => page.id);
    this.eventEmitter.emit(EventName.PAGE_CREATED, {
      pageIds: insertedPageIds,
      workspaceId: authUser.workspaceId,
    });

    //TODO: best to handle this in a queue
    const attachmentsIds = Array.from(attachmentMap.keys());
    if (attachmentsIds.length > 0) {
      const attachments = await this.db
        .selectFrom('attachments')
        .selectAll()
        .where('id', 'in', attachmentsIds)
        .where('workspaceId', '=', rootPage.workspaceId)
        .execute();

      for (const attachment of attachments) {
        try {
          const pageAttachment = attachmentMap.get(attachment.id);

          // make sure the copied attachment belongs to the page it was copied from
          if (attachment.pageId !== pageAttachment.oldPageId) {
            continue;
          }

          const newAttachmentId = pageAttachment.newAttachmentId;

          const newPageId = pageAttachment.newPageId;

          const newPathFile = attachment.filePath.replace(
            attachment.id,
            newAttachmentId,
          );

          try {
            await this.storageService.copy(attachment.filePath, newPathFile);

            await this.db
              .insertInto('attachments')
              .values({
                id: newAttachmentId,
                type: attachment.type,
                filePath: newPathFile,
                fileName: attachment.fileName,
                fileSize: attachment.fileSize,
                mimeType: attachment.mimeType,
                fileExt: attachment.fileExt,
                creatorId: attachment.creatorId,
                workspaceId: attachment.workspaceId,
                pageId: newPageId,
                spaceId: spaceId,
              })
              .execute();
          } catch (err) {
            this.logger.error(
              `Duplicate page: failed to copy attachment ${attachment.id}`,
              err,
            );
            // Continue with other attachments even if one fails
          }
        } catch (err) {
          this.logger.error(err);
        }
      }
    }

    const newPageId = pageMap.get(rootPage.id).newPageId;
    const duplicatedPage = await this.pageRepo.findById(newPageId, {
      includeSpace: true,
    });

    const hasChildren = pages.length > 1;
    const childPageIds = insertedPageIds.filter((id) => id !== newPageId);

    return {
      ...duplicatedPage,
      hasChildren,
      childPageIds,
    };
  }

  // CCC seam #121 (#616): optional caller `trx` for the parent read and the write; omitted = unchanged.
  async movePage(dto: MovePageDto, movedPage: Page, trx?: KyselyTransaction) {
    // validate position value by attempting to generate a key
    try {
      generateJitteredKeyBetween(dto.position, null);
    } catch (err) {
      throw new BadRequestException('Invalid move position');
    }

    let parentPageId = null;
    if (movedPage.parentPageId === dto.parentPageId) {
      parentPageId = undefined;
    } else {
      // changing the page's parent
      if (dto.parentPageId) {
        const parentPage = await this.pageRepo.findById(dto.parentPageId, { trx });
        if (
          !parentPage ||
          parentPage.deletedAt ||
          parentPage.spaceId !== movedPage.spaceId
        ) {
          throw new NotFoundException('Parent page not found');
        }
        parentPageId = parentPage.id;
      }
    }

    await this.pageRepo.updatePage(
      {
        position: dto.position,
        parentPageId: parentPageId,
      },
      dto.pageId,
      trx,
    );
  }

  async getPageBreadCrumbs(childPageId: string) {
    const ancestors = await this.db
      .withRecursive('page_ancestors', (db) =>
        db
          .selectFrom('pages')
          .select([
            'id',
            'slugId',
            'title',
            'icon',
            'isBase',
            'position',
            'parentPageId',
            'spaceId',
            'deletedAt',
          ])
          .where('id', '=', childPageId)
          .where('deletedAt', 'is', null)
          .unionAll((exp) =>
            exp
              .selectFrom('pages as p')
              .select([
                'p.id',
                'p.slugId',
                'p.title',
                'p.icon',
                'p.isBase',
                'p.position',
                'p.parentPageId',
                'p.spaceId',
                'p.deletedAt',
              ])
              .innerJoin('page_ancestors as pa', 'pa.parentPageId', 'p.id')
              .where('p.deletedAt', 'is', null),
          ),
      )
      .selectFrom('page_ancestors')
      .selectAll('page_ancestors')
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom('pages as child')
              .select(sql`1`.as('one'))
              .whereRef('child.parentPageId', '=', 'page_ancestors.id')
              .where('child.deletedAt', 'is', null),
          )
          .as('hasChildren'),
      )
      .execute();

    return ancestors.reverse();
  }

  async getRecentSpacePages(
    spaceId: string,
    userId: string,
    pagination: PaginationOptions,
  ): Promise<CursorPaginationResult<Page>> {
    const result = await this.pageRepo.getRecentPagesInSpace(
      spaceId,
      pagination,
    );

    if (result.items.length > 0) {
      const pageIds = result.items.map((p) => p.id);
      const accessibleIds =
        await this.pagePermissionRepo.filterAccessiblePageIds({
          pageIds,
          userId,
          spaceId,
        });
      const accessibleSet = new Set(accessibleIds);
      result.items = result.items.filter((p) => accessibleSet.has(p.id));
    }

    return result;
  }

  async getRecentPages(
    userId: string,
    pagination: PaginationOptions,
  ): Promise<CursorPaginationResult<Page>> {
    const result = await this.pageRepo.getRecentPages(userId, pagination);

    if (result.items.length > 0) {
      const pageIds = result.items.map((p) => p.id);
      const accessibleIds =
        await this.pagePermissionRepo.filterAccessiblePageIds({
          pageIds,
          userId,
        });
      const accessibleSet = new Set(accessibleIds);
      result.items = result.items.filter((p) => accessibleSet.has(p.id));
    }

    return result;
  }

  async getCreatedByPages(
    creatorId: string,
    requestingUserId: string,
    pagination: PaginationOptions,
    spaceId?: string,
  ): Promise<CursorPaginationResult<Page>> {
    const result = await this.pageRepo.getCreatedByPages(
      creatorId,
      requestingUserId,
      pagination,
      spaceId,
    );

    if (result.items.length > 0) {
      const pageIds = result.items.map((p) => p.id);
      const accessibleIds =
        await this.pagePermissionRepo.filterAccessiblePageIds({
          pageIds,
          userId: requestingUserId,
        });
      const accessibleSet = new Set(accessibleIds);
      result.items = result.items.filter((p) => accessibleSet.has(p.id));
    }

    return result;
  }

  async getDeletedSpacePages(
    spaceId: string,
    userId: string,
    pagination: PaginationOptions,
  ): Promise<CursorPaginationResult<Page>> {
    let result = await this.pageRepo.getDeletedPagesInSpace(
      spaceId,
      pagination,
    );
    // CCC: content within a byte budget, read before the access filter below.
    result = await attachTrashContent(this.db, result, spaceId, pagination);

    if (result.items.length > 0) {
      const pageIds = result.items.map((p) => p.id);
      const accessibleIds =
        await this.pagePermissionRepo.filterAccessiblePageIds({
          pageIds,
          userId,
          spaceId,
        });
      const accessibleSet = new Set(accessibleIds);
      result.items = result.items.filter((p) => accessibleSet.has(p.id));
    }

    return result;
  }

  // CCC seam #121 (#616): optional caller `trx` — the walk and the delete join it, and the deleted ids are returned.
  // Under a caller trx the attachment-deletion jobs are NOT queued here: the delete can still roll back, and a job
  // would then delete the files of a page that survives. The caller queues them after its commit.
  async forceDelete(
    pageId: string,
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<string[]> {
    // Get all descendant IDs (including the page itself) using recursive CTE
    const descendants = await dbOrTx(this.db, trx)
      .withRecursive('page_descendants', (db) =>
        db
          .selectFrom('pages')
          .select(['id'])
          .where('id', '=', pageId)
          .unionAll((exp) =>
            exp
              .selectFrom('pages as p')
              .select(['p.id'])
              .innerJoin('page_descendants as pd', 'pd.id', 'p.parentPageId'),
          ),
      )
      .selectFrom('page_descendants')
      .selectAll()
      .execute();

    const pageIds = descendants.map((d) => d.id);

    // Queue attachment deletion for all pages with unique job IDs to prevent duplicates
    for (const id of trx ? [] : pageIds) {
      await this.attachmentQueue.add(
        QueueJob.DELETE_PAGE_ATTACHMENTS,
        {
          pageId: id,
        },
        {
          jobId: `delete-page-attachments-${id}`,
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 5000,
          },
        },
      );
    }

    if (pageIds.length > 0) {
      await dbOrTx(this.db, trx).deleteFrom('pages').where('id', 'in', pageIds).execute();
      this.eventEmitter.emit(EventName.PAGE_DELETED, {
        pageIds: pageIds,
        workspaceId,
      });
    }
    return pageIds;
  }

  async removePage(
    pageId: string,
    userId: string,
    workspaceId: string,
    trx?: KyselyTransaction, // CCC seam #121 (#616): optional caller trx
    opts?: { pageIds?: readonly string[] }, // CCC seam #121/#172 (#661): the decided set; returns the trashed ids
  ): Promise<string[]> {
    return this.pageRepo.removePage(pageId, userId, workspaceId, trx, opts);
  }

  // CCC integration seam (UPSTREAM_MODIFICATIONS.md #121): visibility widened from `private` to `public`
  // so the fork's conditional page write (#282) converts markdown/HTML with the SAME parser this service
  // uses, rather than re-implementing it and drifting at the next upstream bump. No logic change.
  async parseProsemirrorContent(
    content: string | object,
    format: ContentFormat,
  ): Promise<any> {
    let prosemirrorJson: any;

    switch (format) {
      case 'markdown': {
        prosemirrorJson = await parseUntrustedContent(content as string, 'markdown');
        break;
      }
      case 'html': {
        prosemirrorJson = await parseUntrustedContent(content as string, 'html');
        break;
      }
      case 'json':
      default: {
        prosemirrorJson = content;
        break;
      }
    }

    try {
      jsonToNode(prosemirrorJson);
    } catch (err) {
      throw new BadRequestException('Invalid content format');
    }
    assertCollabSafeContent(prosemirrorJson); // CCC #781: after the parse, so its 400 content_not_allowed / 422 keep their codes

    return prosemirrorJson;
  }

  /**
   * Filters a list of pages to only those accessible to the user while maintaining tree integrity.
   * A page is included only if:
   * 1. The user has access to it
   * 2. Its parent is also included (or it's the root page)
   * This ensures that if a middle page is inaccessible, its entire subtree is excluded.
   */
  private async filterAccessibleTreePages<
    T extends { id: string; parentPageId: string | null },
  >(
    pages: T[],
    rootPageId: string,
    userId: string,
    spaceId?: string,
  ): Promise<T[]> {
    if (pages.length === 0) return [];

    const pageIds = pages.map((p) => p.id);
    const accessibleIds = await this.pagePermissionRepo.filterAccessiblePageIds(
      {
        pageIds,
        userId,
        spaceId,
      },
    );
    const accessibleSet = new Set(accessibleIds);

    // Prune: include a page only if it's accessible AND its parent chain to root is included
    const includedIds = new Set<string>();

    // Process pages in a way that ensures parents are processed before children
    // We do this by iterating until no more pages can be added
    let changed = true;
    while (changed) {
      changed = false;
      for (const page of pages) {
        if (includedIds.has(page.id)) continue;
        if (!accessibleSet.has(page.id)) continue;

        // Root page: include if accessible
        if (page.id === rootPageId) {
          includedIds.add(page.id);
          changed = true;
          continue;
        }

        // Non-root: include if parent is already included
        if (page.parentPageId && includedIds.has(page.parentPageId)) {
          includedIds.add(page.id);
          changed = true;
        }
      }
    }

    return pages.filter((p) => includedIds.has(p.id));
  }
}
