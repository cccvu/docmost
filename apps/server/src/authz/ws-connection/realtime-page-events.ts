import { HttpException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import type { Socket } from 'socket.io';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { Page, User } from '@docmost/db/types/entity.types';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { SpaceCaslAction, SpaceCaslSubject } from '../../core/casl/interfaces/space-ability.type';
import { grantHoldersForPage, readLineageState } from '../../service-bridge/page-lineage';
import { pageEventRecipients } from './ws-event-recipients';

/** The largest client tree event relayed, in JSON characters after normalization; honest events are about 1 KB. */
export const TREE_RELAY_MAX_CHARS = 16 * 1024;

/**
 * The largest comment event sent, in JSON characters; below the per-connection outbound bound, which one larger event
 * would cross for every receiver. The database can re-serialize a comment body to several times its request's size.
 */
export const COMMENT_EVENT_MAX_CHARS = 1.5 * 1024 * 1024;

/** A space's root refetch is sent at most once per this window; the last request in a window is sent at its end. */
export const ROOT_REFETCH_WINDOW_MS = 2_000;

/** One `WS_EVENT_DROPPED` line per key (a session, or a page and reason) per this interval, as the socket bounds log. */
export const DROP_LOG_INTERVAL_MS = 60_000;

/**
 * The `updateOne` payload fields relayed: every field the SPA's `updateOne` handlers read (`use-tree-socket.ts`,
 * `use-query-subscription.ts`; `realtime-page-events.spec.ts` scans both). Values come from the page row.
 */
export const UPDATE_ONE_FIELDS = ['title', 'slugId', 'parentPageId', 'icon', 'isBase'] as const;

/** A client tree event admitted for relay: the normalized event and the page it names (none for the root refetch). */
export type AdmittedTreeEvent =
  | { operation: 'refetchRootTreeNodeEvent'; event: { operation: 'refetchRootTreeNodeEvent'; spaceId: string }; pageId: null }
  | { operation: 'addTreeNode' | 'moveTreeNode' | 'deleteTreeNode' | 'updateOne'; event: Record<string, unknown>; pageId: string };

/** A connected socket as `recipients` reads it. */
export interface PageEventSocket {
  data: { userId?: unknown };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The largest tree index relayed; receivers splice a node in at it. */
const MAX_TREE_INDEX = 100_000;

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIndex = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_TREE_INDEX);
const isOptionalBoolean = (v: unknown) => v === undefined || typeof v === 'boolean';
const isPageRef = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && UUID.test(v));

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

/** What a client tree event may choose itself (type-checked); everything else comes from the page row. */
interface ClientFields {
  index?: number;
  hasChildren?: boolean;
  oldParentId?: string | null;
  updateKeys?: (typeof UPDATE_ONE_FIELDS)[number][];
}

/** The client-chosen fields of a tree event, or null when its shape is wrong or a nested `spaceId` names another space. */
function clientFields(data: any, spaceId: string): ClientFields | null {
  const payload = data.payload;
  if (!isObject(payload)) return null;
  switch (data.operation) {
    case 'addTreeNode': {
      const node = payload.data;
      if (!isObject(node) || (node.spaceId !== undefined && node.spaceId !== spaceId)) return null;
      if (!isIndex(payload.index) || !isOptionalBoolean(node.hasChildren)) return null;
      return { index: payload.index, hasChildren: node.hasChildren };
    }
    case 'moveTreeNode': {
      const pageData = payload.pageData;
      if (pageData !== undefined && !isObject(pageData)) return null;
      if (pageData?.spaceId !== undefined && pageData.spaceId !== spaceId) return null;
      if (!isIndex(payload.index) || !isPageRef(payload.oldParentId) || !isOptionalBoolean(pageData?.hasChildren)) return null;
      return { index: payload.index, oldParentId: payload.oldParentId ?? null, hasChildren: pageData?.hasChildren };
    }
    case 'deleteTreeNode': {
      if (!isObject(payload.node) || (payload.node.spaceId !== undefined && payload.node.spaceId !== spaceId)) return null;
      return {};
    }
    case 'updateOne': {
      if (!Array.isArray(data.entity) || data.entity.length !== 1 || data.entity[0] !== 'pages') return null;
      return { updateKeys: UPDATE_ONE_FIELDS.filter((k) => payload[k] !== undefined) };
    }
    default:
      return null;
  }
}

/**
 * The event as relayed: the shape the SPA's tree handlers read, with every field the page row holds (id, slugId,
 * title, icon, position, parent, space, isBase) taken from the row, so an event can only describe the page it was
 * admitted for. `deleteTreeNode` carries no subtree (receivers remove it by id); `addTreeNode` inserts a childless node.
 */
function relayedEvent(operation: string, spaceId: string, f: ClientFields, page: Page): Record<string, unknown> {
  const parentPageId = page.parentPageId ?? null;
  switch (operation) {
    case 'addTreeNode': {
      const data = {
        id: page.id,
        slugId: page.slugId,
        name: page.title ?? '',
        icon: page.icon,
        position: page.position,
        spaceId: page.spaceId,
        parentPageId,
        hasChildren: f.hasChildren,
        isBase: page.isBase,
        children: [],
      };
      return { operation, spaceId, payload: { parentId: parentPageId, index: f.index, data } };
    }
    case 'moveTreeNode': {
      const pageData = {
        id: page.id,
        slugId: page.slugId,
        title: page.title,
        icon: page.icon,
        position: page.position,
        spaceId: page.spaceId,
        parentPageId,
        hasChildren: f.hasChildren,
      };
      const payload = { id: page.id, parentId: parentPageId, oldParentId: f.oldParentId, index: f.index, position: page.position, pageData };
      return { operation, spaceId, payload };
    }
    case 'deleteTreeNode':
      return { operation, spaceId, payload: { node: { id: page.id, slugId: page.slugId, parentPageId, spaceId: page.spaceId } } };
    default: {
      const row: Record<(typeof UPDATE_ONE_FIELDS)[number], unknown> = {
        title: page.title,
        slugId: page.slugId,
        parentPageId,
        icon: page.icon,
        isBase: page.isBase,
      };
      const payload: Record<string, unknown> = {};
      for (const k of f.updateKeys ?? []) payload[k] = row[k];
      return { operation, spaceId, entity: ['pages'], id: page.id, payload };
    }
  }
}

/** At most one log line per key per `DROP_LOG_INTERVAL_MS`; keys older than that are swept, so memory stays bounded. */
class LogThrottle {
  private readonly last = new Map<string, number>();
  private sweptAt = -Infinity;

  /** True when a line for `key` may be logged now. Reads `performance.now()`. */
  allow(key: string): boolean {
    const now = performance.now();
    if (now - this.sweptAt >= DROP_LOG_INTERVAL_MS) {
      for (const [k, at] of this.last) if (now - at >= DROP_LOG_INTERVAL_MS) this.last.delete(k);
      this.sweptAt = now;
    }
    const at = this.last.get(key);
    if (at !== undefined && now - at < DROP_LOG_INTERVAL_MS) return false;
    this.last.set(key, now);
    return true;
  }
}

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Realtime page events for `ws.service.ts` (seam #197), in both modes:
 *  - a client tree event is relayed only when its sender may edit the page it names (the REST check,
 *    `PageAccessService.validateCanEdit`, lineage walk included) and the page is in the sender's workspace and the
 *    event's space; the relayed event takes the page's fields from its row and must fit `TREE_RELAY_MAX_CHARS`. The
 *    root refetch needs the space's Edit Page, goes out payload-free, and is coalesced per space
 *    (`coalesceRootRefetch`);
 *  - who receives a page event is decided by the page's OWN lineage in the fork's rows (`recipients`): open → the
 *    space room; restricted → the PDP's view answer intersected with the page's grant holders; incomplete or
 *    unreadable → no one. Grant rows are read from the fork's own tables, independent of projection, so the
 *    intersection holds while the PDP's copy of the restriction catches up.
 * Every failure delivers to no one, never to the room; a drop worth seeing logs `WS_EVENT_DROPPED reason=…`, throttled
 * per session (denied) or per page (lineage, grants).
 */
@Injectable()
export class RealtimePageEvents {
  private readonly logger = new Logger(RealtimePageEvents.name);
  private readonly deniedLog = new LogThrottle();
  private readonly pageLog = new LogThrottle();
  /** Spaces inside a root-refetch window, with the request to send at its end (if any). */
  private readonly refetchWindows = new Map<string, { pending: (() => void) | null }>();

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly pageRepo: PageRepo,
    private readonly pageAccess: PageAccessService,
    private readonly spaceAbility: SpaceAbilityFactory,
    private readonly pagePermissionRepo: PagePermissionRepo,
  ) {}

  /** The event to relay for a client tree event, or null to drop it. Never throws. */
  async admitTreeEvent(client: Socket, data: any): Promise<AdmittedTreeEvent | null> {
    const userId = client.data?.userId;
    const workspaceId = client.data?.workspaceId;
    const spaceId = data?.spaceId;
    if (typeof userId !== 'string' || typeof workspaceId !== 'string') return null;
    if (typeof spaceId !== 'string' || !UUID.test(spaceId)) return null;
    // The upstream edit and space-ability checks read only the user's id.
    const user = { id: userId, workspaceId } as User;

    if (data.operation === 'refetchRootTreeNodeEvent') {
      try {
        const ability = await this.spaceAbility.createForUser(user, spaceId);
        if (ability.cannot(SpaceCaslAction.Edit, SpaceCaslSubject.Page)) {
          this.denied(client, data.operation);
          return null;
        }
      } catch (err) {
        this.refused(client, err, data.operation);
        return null;
      }
      return { operation: data.operation, event: { operation: data.operation, spaceId }, pageId: null };
    }

    const pageId = treeEventPageId(data);
    if (typeof pageId !== 'string' || !UUID.test(pageId)) return null;
    const fields = clientFields(data, spaceId);
    if (!fields) return null;

    let event: Record<string, unknown>;
    try {
      const page = await this.pageRepo.findById(pageId);
      if (!page || page.workspaceId !== workspaceId || page.spaceId !== spaceId) {
        this.denied(client, data.operation, pageId);
        return null;
      }
      await this.pageAccess.validateCanEdit(page, user);
      event = relayedEvent(data.operation, spaceId, fields, page);
    } catch (err) {
      this.refused(client, err, data.operation, pageId);
      return null;
    }
    const chars = JSON.stringify(event).length;
    if (chars > TREE_RELAY_MAX_CHARS) {
      this.logger.warn(`WS_EVENT_DROPPED reason=too_large op=${data.operation} page=${pageId} chars=${chars}: a client tree event over the relay bound was not relayed`);
      return null;
    }
    return { operation: data.operation, event, pageId };
  }

  /**
   * Sends a space's root refetch through `emit` now if the space is outside a window, else at the window's end (only
   * the latest request; earlier ones in the window are superseded). Each send opens a new window.
   */
  coalesceRootRefetch(spaceId: string, emit: () => void): void {
    const open = this.refetchWindows.get(spaceId);
    if (open) {
      open.pending = emit;
      return;
    }
    this.sendRootRefetch(spaceId, emit);
  }

  private sendRootRefetch(spaceId: string, emit: () => void): void {
    const window = { pending: null as (() => void) | null };
    this.refetchWindows.set(spaceId, window);
    const timer = setTimeout(() => {
      this.refetchWindows.delete(spaceId);
      if (window.pending) this.sendRootRefetch(spaceId, window.pending);
    }, ROOT_REFETCH_WINDOW_MS);
    timer.unref?.();
    try {
      emit();
    } catch (err) {
      this.logger.warn(`WS_EVENT_DROPPED reason=unavailable op=refetchRootTreeNodeEvent: the root refetch could not be sent: ${(err as Error)?.message}`);
    }
  }

  /** Whether a comment event is small enough to send; receivers of a dropped one see the change on their next fetch. */
  admitCommentEvent(pageId: string, data: unknown): boolean {
    const chars = JSON.stringify(data).length;
    if (chars <= COMMENT_EVENT_MAX_CHARS) return true;
    this.logger.warn(`WS_EVENT_DROPPED reason=too_large page=${pageId} chars=${chars}: a comment event over the send bound was not sent`);
    return false;
  }

  /**
   * Who receives an event about `pageId`, from its own lineage: `'room'` when it is open (the room's sockets are not
   * fetched); when it is restricted, the sockets of `roomSockets()` whose users the PDP lets view the page AND who hold
   * a grant on it; otherwise none. A PDP outage or a failed lineage or grant read is none (logged); any other PDP
   * error is rethrown (`pageEventRecipients`).
   */
  async recipients<S extends PageEventSocket>(pageId: string, roomSockets: () => Promise<S[]>): Promise<'room' | S[]> {
    const state = await readLineageState(this.db, pageId);
    if (state === 'open') return 'room';
    if (state !== 'restricted') {
      const reason = state === 'unreadable' ? 'unreadable' : 'lineage_unknown';
      this.pageDrop(reason, pageId, "the page's restriction lineage is not known; the realtime event was sent to no one");
      return [];
    }

    const sockets = await roomSockets();
    const candidates = [...new Set(sockets.map((s) => s.data?.userId).filter((u): u is string => typeof u === 'string' && u !== ''))];
    if (candidates.length === 0) return [];
    const authorized = await pageEventRecipients(this.pagePermissionRepo, pageId, candidates);
    const allowed = new Set(await this.grantHolders(pageId, authorized));
    return sockets.filter((s) => allowed.has(s.data?.userId as string));
  }

  /** Of `userIds` (already PDP-authorized), those holding a grant on the page; a failed read is no one. Never throws. */
  private async grantHolders(pageId: string, userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    try {
      return await grantHoldersForPage(this.db, pageId, userIds);
    } catch (err) {
      this.pageDrop(
        'unreadable',
        pageId,
        `the page's grants could not be read; the realtime event was sent to no one (candidates=${userIds.length}): ${(err as Error).message}`,
      );
      return [];
    }
  }

  private pageDrop(reason: string, pageId: string, why: string): void {
    if (this.pageLog.allow(`${reason}:${pageId}`)) this.logger.warn(`WS_EVENT_DROPPED reason=${reason} page=${pageId}: ${why}`);
  }

  /** A sender who may not relay for the page or space: logged once per session per interval. */
  private denied(client: Socket, op: string, pageId?: string): void {
    const userId = client.data?.userId;
    const session = typeof client.data?.sessionId === 'string' ? client.data.sessionId : userId;
    if (!this.deniedLog.allow(`${userId}:${session}`)) return;
    const page = pageId ? ` page=${pageId}` : '';
    this.logger.warn(`WS_EVENT_DROPPED reason=denied op=${op} user=${userId}${page}: the sender may not edit what the client tree event names; it was not relayed`);
  }

  /** A denial (403/404 and other client errors) is `denied`; an unavailable decision or a failed read is logged. */
  private refused(client: Socket, err: unknown, op: string, pageId?: string): void {
    const page = pageId ? ` page=${pageId}` : '';
    if (err instanceof ServiceUnavailableException) {
      this.logger.warn(`WS_EVENT_DROPPED reason=unavailable op=${op}${page}: the sender's edit right could not be decided; the event was not relayed`);
      return;
    }
    if (err instanceof HttpException && err.getStatus() < 500) {
      this.denied(client, op, pageId);
      return;
    }
    this.logger.warn(
      `WS_EVENT_DROPPED reason=unreadable op=${op}${page}: the sender's edit right could not be read; the event was not relayed: ${(err as Error)?.message}`,
    );
  }
}
