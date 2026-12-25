import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { Server } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { WsGateway } from '../../ws/ws.gateway';
import { WsService } from '../../ws/ws.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { authzUnavailable } from '../authz-unavailable';
import { COMMENT_EVENT_MAX_CHARS, RealtimePageEvents } from './realtime-page-events';

/**
 * Realtime page events end to end on a REAL socket.io server: the real `WsGateway` (connect, rooms, `handleMessage`),
 * the real `WsService` and `RealtimePageEvents`, the real `PageAccessService` and `SpaceAbilityFactory`; only the
 * repos, the PDP and the database rows are stubs. Every socket joins the same space room.
 *
 * Absence is shown with a sentinel: once the event under test has been fully handled, an event every socket receives
 * is sent, and each socket must have received exactly that sentinel (a socket.io connection delivers in order).
 */
const APP_URL = 'http://localhost:3300';
const WS = '0198c2a1-0000-7000-8000-0000000000f1';
const SPACE = '0198c2a1-0000-7000-8000-00000000000a';
const OPEN_PAGE = '0198c2a1-0000-7000-8000-0000000000a1';
const RESTRICTED_PAGE = '0198c2a1-0000-7000-8000-0000000000a2';
const UNWALKABLE_PAGE = '0198c2a1-0000-7000-8000-0000000000a3';
const EDITOR = '0198c2a1-0000-7000-8000-000000000e01';
const READER = '0198c2a1-0000-7000-8000-000000000e02';
const GRANTED = '0198c2a1-0000-7000-8000-000000000e03'; // PDP view + a grant row on the restricted page
const VIEW_ONLY = '0198c2a1-0000-7000-8000-000000000e04'; // PDP view, no grant row (grant rows are read from the fork's own tables, independent of projection)
const GRANT_ONLY = '0198c2a1-0000-7000-8000-000000000e05'; // a grant row, no PDP view
const USERS = [EDITOR, READER, GRANTED, VIEW_ONLY, GRANT_ONLY];

const ROLES: Record<string, string> = {
  [EDITOR]: 'writer',
  [READER]: 'reader',
  [GRANTED]: 'writer',
  [VIEW_ONLY]: 'writer',
  [GRANT_ONLY]: 'writer',
};
/** Who the PDP lets view the restricted page. */
const PDP_VIEW = new Set([EDITOR, GRANTED, VIEW_ONLY]);
/** Who holds a grant row on the restricted page's own restriction. */
const GRANT_ROWS = new Set([EDITOR, GRANTED, GRANT_ONLY]);

const row = (id: string, parent: string | null, depth: number, restricted = false) => ({
  id,
  parent_page_id: parent,
  depth,
  restricted,
});
/** The fork's rows: the restricted page's restriction row may carry another space's id; the walk ignores that. */
const LINEAGES: Record<string, unknown[]> = {
  [OPEN_PAGE]: [row(OPEN_PAGE, null, 0)],
  [RESTRICTED_PAGE]: [row(RESTRICTED_PAGE, 'p', 0), row('p', null, 1, true)],
  [UNWALKABLE_PAGE]: [row(UNWALKABLE_PAGE, 'gone', 0)],
};

describe('realtime page events on a real socket.io server', () => {
  let http: HttpServer;
  let io: Server;
  let port: number;
  let ws: WsService;
  let pdpDown = false;
  let handled = 0;
  const clients = new Map<string, ClientSocket>();
  const received = new Map<string, unknown[]>();

  const respond = (q: SpyQuery): unknown[] => {
    if (q.sql.includes('with recursive anc')) return LINEAGES[q.parameters[0] as string] ?? [];
    if (q.sql.includes('from unnest(')) {
      const candidates = q.parameters[0] as string[];
      return candidates.filter((u) => GRANT_ROWS.has(u)).map((u) => ({ user_id: u }));
    }
    return [];
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const env = { getAppUrl: () => APP_URL, isHttps: () => false } as unknown as EnvironmentService;
    const pagePermissionRepo = {
      // The space has no restriction rows of its own (the restriction row names another space).
      hasRestrictedPagesInSpace: async () => false,
      hasRestrictedAncestor: async () => false,
      canUserEditPage: async (userId: string, pageId: string) =>
        pageId === RESTRICTED_PAGE
          ? { hasAnyRestriction: true, canAccess: PDP_VIEW.has(userId), canEdit: PDP_VIEW.has(userId) }
          : { hasAnyRestriction: false, canAccess: true, canEdit: true },
      getUserIdsWithPageAccess: async (pageId: string, userIds: string[]) => {
        if (pdpDown) throw authzUnavailable();
        return pageId === RESTRICTED_PAGE ? userIds.filter((u) => PDP_VIEW.has(u)) : userIds;
      },
    };
    const spaceAbility = new SpaceAbilityFactory({
      getUserSpaceRoles: async (userId: string) => (ROLES[userId] ? [{ userId, role: ROLES[userId] }] : []),
    } as never);
    const pageRepo = {
      findById: async (id: string) =>
        [OPEN_PAGE, RESTRICTED_PAGE, UNWALKABLE_PAGE].includes(id)
          ? { id, slugId: 's', title: 'New page', icon: null, position: 'a0', parentPageId: null, spaceId: SPACE, workspaceId: WS, isBase: false }
          : undefined,
    };
    const access = new PageAccessService(pagePermissionRepo as never, spaceAbility, {} as never);
    const events = new RealtimePageEvents(spyKysely(respond).db, pageRepo as never, access, spaceAbility, pagePermissionRepo as never);
    ws = new WsService(pagePermissionRepo as never, events);
    const handleTreeEvent = ws.handleTreeEvent.bind(ws);
    ws.handleTreeEvent = async (client, data) => {
      try {
        await handleTreeEvent(client, data);
      } finally {
        handled++;
      }
    };

    const gateway = new WsGateway(
      { verifyJwt: async (token: string) => ({ sub: token, workspaceId: WS, sessionId: `s-${token}`, type: 'access' }) } as any,
      { getUserSpaceIds: async () => [SPACE] } as any,
      ws,
      { setServer: () => undefined, isBaseEvent: () => false } as any,
      env,
      { findById: async (id: string) => ({ id, deactivatedAt: null, deletedAt: null }) } as any,
      { findActiveById: async (id: string) => ({ id, userId: id.slice(2), workspaceId: WS }) } as any,
    );
    http = createServer();
    io = new Server(http, { cors: { origin: '*' }, transports: ['websocket'] });
    gateway.afterInit(io);
    io.on('connection', (socket) => {
      socket.on('message', (data) => void gateway.handleMessage(socket, data));
      void gateway.handleConnection(socket).then(() => socket.emit('ready'));
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    port = (http.address() as AddressInfo).port;

    await Promise.all(
      USERS.map(
        (userId) =>
          new Promise<void>((resolve, reject) => {
            const c = ioClient(`http://127.0.0.1:${port}`, {
              transports: ['websocket'],
              reconnection: false,
              extraHeaders: { Origin: APP_URL, Cookie: `authToken=${userId}` },
            });
            clients.set(userId, c);
            received.set(userId, []);
            c.on('message', (m: unknown) => received.get(userId)!.push(m));
            c.once('ready', () => resolve());
            c.once('connect_error', reject);
          }),
      ),
    );
  });

  afterAll(async () => {
    for (const c of clients.values()) c.disconnect();
    io.close();
    await new Promise((resolve) => http.close(resolve));
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    pdpDown = false;
    for (const list of received.values()) list.length = 0;
  });

  const until = async (pred: () => boolean, what: string) => {
    const end = Date.now() + 5000;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  /** A client emits a tree event; resolves once the server has finished handling it. */
  const emitFrom = async (userId: string, data: unknown) => {
    const before = handled;
    clients.get(userId)!.emit('message', data);
    await until(() => handled > before, 'the server to handle the event');
  };

  const SENTINEL = { operation: 'commentCreated', pageId: OPEN_PAGE, sentinel: true };
  /** Sends the sentinel to the whole room and returns, per user, what arrived before it. */
  const beforeSentinel = async (): Promise<Record<string, unknown[]>> => {
    await ws.emitCommentEvent(SPACE, OPEN_PAGE, SENTINEL);
    await until(() => USERS.every((u) => received.get(u)!.some((m: any) => m?.sentinel)), 'the sentinel');
    const out: Record<string, unknown[]> = {};
    for (const u of USERS) {
      const list = received.get(u)!;
      out[u] = list.slice(0, list.findIndex((m: any) => m?.sentinel));
    }
    return out;
  };
  const recipientsOf = (seen: Record<string, unknown[]>) => USERS.filter((u) => seen[u].length > 0);

  const addNode = (pageId: string) => ({
    operation: 'addTreeNode',
    spaceId: SPACE,
    payload: {
      parentId: null,
      index: 0,
      data: { id: pageId, slugId: 's', name: 'New page', position: 'a0', spaceId: SPACE, parentPageId: null, hasChildren: false, children: [] },
    },
  });

  it('a space reader’s tree event reaches no other socket', async () => {
    await emitFrom(READER, addNode(OPEN_PAGE));
    await emitFrom(READER, { operation: 'updateOne', spaceId: SPACE, entity: ['pages'], id: OPEN_PAGE, payload: { title: 'renamed' } });
    await emitFrom(READER, { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE });
    expect(recipientsOf(await beforeSentinel())).toEqual([]);
  });

  it('an editor’s honest tree event reaches every other socket in the room, normalized', async () => {
    await emitFrom(EDITOR, addNode(OPEN_PAGE));
    const seen = await beforeSentinel();
    expect(recipientsOf(seen)).toEqual(USERS.filter((u) => u !== EDITOR));
    const relayed = addNode(OPEN_PAGE);
    Object.assign(relayed.payload.data, { name: 'New page', icon: null, isBase: false });
    expect(seen[READER]).toEqual([relayed]);
  });

  it('an editor’s updateOne reaches the room with the page row’s slugId and title, not the sender’s', async () => {
    await emitFrom(EDITOR, {
      operation: 'updateOne',
      spaceId: SPACE,
      entity: ['pages'],
      id: OPEN_PAGE,
      payload: { title: { x: 1 }, slugId: 'another-page', icon: null },
    });
    expect((await beforeSentinel())[READER]).toEqual([
      { operation: 'updateOne', spaceId: SPACE, entity: ['pages'], id: OPEN_PAGE, payload: { title: 'New page', slugId: 's', icon: null } },
    ]);
  });

  it('an editor’s root refetch goes out payload-free', async () => {
    await emitFrom(EDITOR, { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE, payload: { x: 1 } });
    expect((await beforeSentinel())[READER]).toEqual([{ operation: 'refetchRootTreeNodeEvent', spaceId: SPACE }]);
  });

  describe('a page whose lineage is restricted, in a space with no restriction rows of its own', () => {
    it('its tree event reaches only users the PDP authorizes AND who hold a grant', async () => {
      await emitFrom(EDITOR, addNode(RESTRICTED_PAGE));
      expect(recipientsOf(await beforeSentinel())).toEqual([GRANTED]);
    });

    it('its comment event reaches only users the PDP authorizes AND who hold a grant', async () => {
      await ws.emitCommentEvent(SPACE, RESTRICTED_PAGE, { operation: 'commentCreated', pageId: RESTRICTED_PAGE });
      expect(recipientsOf(await beforeSentinel())).toEqual([EDITOR, GRANTED]);
    });

    it('PDP unavailable: its comment and tree events reach no one', async () => {
      pdpDown = true;
      await ws.emitCommentEvent(SPACE, RESTRICTED_PAGE, { operation: 'commentCreated', pageId: RESTRICTED_PAGE });
      await emitFrom(EDITOR, addNode(RESTRICTED_PAGE));
      pdpDown = false;
      expect(recipientsOf(await beforeSentinel())).toEqual([]);
    });
  });

  it('a comment event over the send bound reaches no one, on an open or a restricted page', async () => {
    const comment = { content: 'x'.repeat(COMMENT_EVENT_MAX_CHARS) };
    for (const pageId of [OPEN_PAGE, RESTRICTED_PAGE]) {
      await ws.emitCommentEvent(SPACE, pageId, { operation: 'commentCreated', pageId, comment });
    }
    expect(recipientsOf(await beforeSentinel())).toEqual([]);
  });

  it('a page whose lineage walk is incomplete: its comment and tree events reach no one', async () => {
    await ws.emitCommentEvent(SPACE, UNWALKABLE_PAGE, { operation: 'commentCreated', pageId: UNWALKABLE_PAGE });
    await emitFrom(EDITOR, addNode(UNWALKABLE_PAGE));
    expect(recipientsOf(await beforeSentinel())).toEqual([]);
  });
});
