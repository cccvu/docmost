import { HttpException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import type { Socket } from 'socket.io';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { User } from '@docmost/db/types/entity.types';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { SpaceCaslAction, SpaceCaslSubject } from '../../core/casl/interfaces/space-ability.type';
import { grantHoldersForPage, readLineageState } from '../../service-bridge/page-lineage';

/** The largest client tree event relayed, in JSON characters after normalization; honest events are about 1 KB. */
export const TREE_RELAY_MAX_CHARS = 16 * 1024;

/**
 * The largest comment event sent, in JSON characters; below the per-connection outbound bound, which one larger event
 * would cross for every receiver. The database can re-serialize a comment body to several times its request's size.
 */
export const COMMENT_EVENT_MAX_CHARS = 1.5 * 1024 * 1024;

/** Who may receive a page's realtime event: the whole space room, the PDP-authorized grant holders, or no one. */
export type PageEventAudience = 'room' | 'grant_holders' | 'none';

/** A client tree event admitted for relay: the normalized event and the page it names (none for the root refetch). */
export type AdmittedTreeEvent =
  | { operation: 'refetchRootTreeNodeEvent'; event: { operation: 'refetchRootTreeNodeEvent'; spaceId: string }; pageId: null }
  | { operation: 'addTreeNode' | 'moveTreeNode' | 'deleteTreeNode' | 'updateOne'; event: Record<string, unknown>; pageId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPDATE_ONE_FIELDS = ['title', 'slugId', 'parentPageId', 'icon'] as const;

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The page a client tree event names. */
export function treeEventPageId(data: any): string | null {
  switch (data?.operation) {
    case 'addTreeNode':
      return data.payload?.data?.id ?? null;
    case 'moveTreeNode':
      return data.payload?.id ?? null;
    case 'deleteTreeNode':
      return data.payload?.node?.id ?? null;
    case 'updateOne':
      return data.id ?? null;
    default:
      return null;
  }
}

/**
 * The event as relayed: only the fields the client's tree handlers read. `deleteTreeNode` loses `node.children`
 * (receivers remove the subtree by id); `updateOne` keeps an allowlisted payload and only the `pages` entity. Null
 * when the shape is wrong or a nested `spaceId` names another space.
 */
function normalizeTreeEvent(data: any, spaceId: string): Record<string, unknown> | null {
  const payload = data.payload;
  switch (data.operation) {
    case 'addTreeNode': {
      if (!isObject(payload) || !isObject(payload.data)) return null;
      if (payload.data.spaceId !== undefined && payload.data.spaceId !== spaceId) return null;
      return { operation: data.operation, spaceId, payload: { parentId: payload.parentId, index: payload.index, data: payload.data } };
    }
    case 'moveTreeNode': {
      if (!isObject(payload)) return null;
      if (payload.pageData !== undefined && !isObject(payload.pageData)) return null;
      if (payload.pageData?.spaceId !== undefined && payload.pageData.spaceId !== spaceId) return null;
      const { id, parentId, oldParentId, index, position, pageData } = payload;
      return { operation: data.operation, spaceId, payload: { id, parentId, oldParentId, index, position, pageData } };
    }
    case 'deleteTreeNode': {
      if (!isObject(payload) || !isObject(payload.node)) return null;
      if (payload.node.spaceId !== undefined && payload.node.spaceId !== spaceId) return null;
      const { children, ...node } = payload.node;
      return { operation: data.operation, spaceId, payload: { node } };
    }
    case 'updateOne': {
      if (!isObject(payload)) return null;
      if (!Array.isArray(data.entity) || data.entity.length !== 1 || data.entity[0] !== 'pages') return null;
      const kept: Record<string, unknown> = {};
      for (const k of UPDATE_ONE_FIELDS) if (payload[k] !== undefined) kept[k] = payload[k];
      return { operation: data.operation, spaceId, entity: ['pages'], id: data.id, payload: kept };
    }
    default:
      return null;
  }
}

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Realtime page events for `ws.service.ts` (seam #197), in both modes:
 *  - a client tree event is relayed only when its sender may edit the page it names (the REST check,
 *    `PageAccessService.validateCanEdit`, lineage walk included), the page is in the sender's workspace and the event's
 *    space, and the normalized event fits `TREE_RELAY_MAX_CHARS`; the root refetch needs the space's Edit Page and
 *    goes out payload-free;
 *  - who receives a page event is decided by the page's OWN lineage in the fork's rows: open → the space room;
 *    restricted → the PDP's view answer intersected with the page's grant holders (`grantHolders`); incomplete or
 *    unreadable → no one. The intersection holds when the PDP read a revision without the restriction (the fork's
 *    client sends no consistency token): the grant rows do not depend on the projection.
 * Every failure delivers to no one, never to the room; a drop worth seeing logs `WS_EVENT_DROPPED reason=…`.
 */
@Injectable()
export class RealtimePageEvents {
  private readonly logger = new Logger(RealtimePageEvents.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly pageRepo: PageRepo,
    private readonly pageAccess: PageAccessService,
    private readonly spaceAbility: SpaceAbilityFactory,
  ) {}

  /** The event to relay for a client tree event, or null to drop it. Never throws. */
  async admitTreeEvent(client: Socket, data: any): Promise<AdmittedTreeEvent | null> {
    const userId = client.data?.userId;
    const workspaceId = client.data?.workspaceId;
    const spaceId = data?.spaceId;
    if (typeof userId !== 'string' || typeof workspaceId !== 'string') return null;
    if (typeof spaceId !== 'string' || !UUID.test(spaceId)) return null;
    const user = { id: userId } as User;

    if (data.operation === 'refetchRootTreeNodeEvent') {
      try {
        const ability = await this.spaceAbility.createForUser(user, spaceId);
        if (ability.cannot(SpaceCaslAction.Edit, SpaceCaslSubject.Page)) return null;
      } catch (err) {
        this.refused(err, data.operation);
        return null;
      }
      return { operation: data.operation, event: { operation: data.operation, spaceId }, pageId: null };
    }

    const pageId = treeEventPageId(data);
    if (typeof pageId !== 'string' || !UUID.test(pageId)) return null;
    const event = normalizeTreeEvent(data, spaceId);
    if (!event) return null;
    const chars = JSON.stringify(event).length;
    if (chars > TREE_RELAY_MAX_CHARS) {
      this.logger.warn(`WS_EVENT_DROPPED reason=too_large op=${data.operation} chars=${chars}: a client tree event over the relay bound was not relayed`);
      return null;
    }

    try {
      const page = await this.pageRepo.findById(pageId);
      if (!page || page.workspaceId !== workspaceId || page.spaceId !== spaceId) return null;
      await this.pageAccess.validateCanEdit(page, user);
    } catch (err) {
      this.refused(err, data.operation, pageId);
      return null;
    }
    return { operation: data.operation, event, pageId };
  }

  /** Whether a comment event is small enough to send; receivers of a dropped one see the change on their next fetch. */
  admitCommentEvent(pageId: string, data: unknown): boolean {
    const chars = JSON.stringify(data).length;
    if (chars <= COMMENT_EVENT_MAX_CHARS) return true;
    this.logger.warn(`WS_EVENT_DROPPED reason=too_large page=${pageId} chars=${chars}: a comment event over the send bound was not sent`);
    return false;
  }

  /** Who may receive an event about `pageId`, from its own lineage. Never throws. */
  async audienceFor(pageId: string): Promise<PageEventAudience> {
    const state = await readLineageState(this.db, pageId);
    if (state === 'open') return 'room';
    if (state === 'restricted') return 'grant_holders';
    const reason = state === 'unreadable' ? 'unreadable' : 'lineage_unknown';
    this.logger.warn(`WS_EVENT_DROPPED reason=${reason} page=${pageId}: the page's restriction lineage is not known; the realtime event was sent to no one`);
    return 'none';
  }

  /** Of `userIds` (already PDP-authorized), those holding a grant on the page; a failed read is no one. Never throws. */
  async grantHolders(pageId: string, userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    try {
      return await grantHoldersForPage(this.db, pageId, userIds);
    } catch (err) {
      this.logger.warn(
        `WS_EVENT_DROPPED reason=unreadable page=${pageId} candidates=${userIds.length}: the page's grants could not be read; the realtime event was sent to no one: ${(err as Error).message}`,
      );
      return [];
    }
  }

  /** A denial (403/404 and other client errors) is silent; an unavailable decision or a failed read is logged. */
  private refused(err: unknown, op: string, pageId?: string): void {
    const page = pageId ? ` page=${pageId}` : '';
    if (err instanceof ServiceUnavailableException) {
      this.logger.warn(`WS_EVENT_DROPPED reason=unavailable op=${op}${page}: the sender's edit right could not be decided; the event was not relayed`);
      return;
    }
    if (err instanceof HttpException && err.getStatus() < 500) return;
    this.logger.warn(
      `WS_EVENT_DROPPED reason=unreadable op=${op}${page}: the sender's edit right could not be read; the event was not relayed: ${(err as Error)?.message}`,
    );
  }
}
