import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { authzUnavailable } from '../authz-unavailable';
import {
  COMMENT_EVENT_MAX_CHARS,
  RealtimePageEvents,
  ROOT_REFETCH_WINDOW_MS,
  TREE_RELAY_MAX_CHARS,
  UPDATE_ONE_FIELDS,
} from './realtime-page-events';
import { REALTIME_DROP_LOG_INTERVAL_MS } from './realtime-socket-bounds';

/**
 * `RealtimePageEvents` (ws.service.ts seam #197): a client tree event is relayed only when its sender may edit the page
 * it names (the REST check), with the page's fields from its row and size-bounded; a page event's recipients come from
 * the page's OWN lineage in the fork's rows, and under a restricted lineage only PDP-authorized grant holders receive
 * it. Every failure is no one.
 */
const WS = '0198c2a1-0000-7000-8000-0000000000f1';
const SPACE = '0198c2a1-0000-7000-8000-00000000000a';
const OTHER_SPACE = '0198c2a1-0000-7000-8000-00000000000b';
const PAGE = '0198c2a1-0000-7000-8000-0000000000aa';
const PARENT = '0198c2a1-0000-7000-8000-0000000000ab';
const OTHER_PAGE = '0198c2a1-0000-7000-8000-0000000000ac';
const EDITOR = '0198c2a1-0000-7000-8000-000000000e01';
const READER = '0198c2a1-0000-7000-8000-000000000e02';
const OUTSIDER = '0198c2a1-0000-7000-8000-000000000e03';

/** The page row `findById` returns. */
const ROW = {
  id: PAGE,
  slugId: 's1',
  title: 'T',
  icon: null,
  position: 'a0',
  parentPageId: PARENT,
  spaceId: SPACE,
  workspaceId: WS,
  isBase: false,
};

const row = (id: string, parent: string | null, depth: number, restricted = false) => ({
  id,
  parent_page_id: parent,
  depth,
  restricted,
});
const isLineage = (q: SpyQuery) => q.sql.includes('with recursive anc');
const isGrantRead = (q: SpyQuery) => q.sql.includes('from unnest(');

function harness(opts: {
  page?: Record<string, unknown> | null;
  edit?: () => Promise<{ hasAnyRestriction: boolean; canAccess: boolean; canEdit: boolean }>;
  respond?: (q: SpyQuery) => unknown[];
  pdp?: (pageId: string, userIds: string[]) => Promise<string[]>;
  roles?: (userId: string) => Promise<{ userId: string; role: string }[]>;
} = {}) {
  const page = opts.page === undefined ? ROW : opts.page;
  const pageRepo = { findById: jest.fn(async () => page) };
  const roles: Record<string, string> = { [EDITOR]: 'writer', [READER]: 'reader' };
  const spaceAbility = new SpaceAbilityFactory({
    getUserSpaceRoles: opts.roles ?? (async (userId: string) => (roles[userId] ? [{ userId, role: roles[userId] }] : [])),
  } as never);
  const repo = {
    canUserEditPage: jest.fn(opts.edit ?? (async () => ({ hasAnyRestriction: false, canAccess: true, canEdit: true }))),
    getUserIdsWithPageAccess: jest.fn(opts.pdp ?? (async (_p: string, userIds: string[]) => userIds)),
  };
  const access = new PageAccessService(repo as never, spaceAbility, {} as never);
  const spy = spyKysely(opts.respond ?? (() => []));
  const events = new RealtimePageEvents(spy.db, pageRepo as never, access, spaceAbility, repo as never);
  return { events, pageRepo, repo, spy };
}

const socketOf = (userId: string, sessionId = `s-${userId}`, workspaceId = WS) =>
  ({ data: { userId, workspaceId, sessionId } }) as never;

const addNode = (over: Record<string, unknown> = {}) => ({
  operation: 'addTreeNode',
  spaceId: SPACE,
  payload: {
    parentId: PARENT,
    index: 0,
    data: { id: PAGE, slugId: 's1', name: 'T', position: 'a0', spaceId: SPACE, parentPageId: PARENT, hasChildren: false, children: [] },
  },
  ...over,
});

/** The relayed form of `addNode()` against `ROW`. */
const addNodeRelayed = () => ({
  operation: 'addTreeNode',
  spaceId: SPACE,
  payload: {
    parentId: PARENT,
    index: 0,
    data: { id: PAGE, slugId: 's1', name: 'T', icon: null, position: 'a0', spaceId: SPACE, parentPageId: PARENT, hasChildren: false, isBase: false, children: [] },
  },
});

const warnLines = (warn: jest.SpyInstance) => warn.mock.calls.map((c) => String(c[0]));

describe('RealtimePageEvents.admitTreeEvent: relays only events the sender may edit', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('an editor of the page: admitted, with the page id it names', async () => {
    const h = harness();
    const out = await h.events.admitTreeEvent(socketOf(EDITOR), addNode());
    expect(out).toMatchObject({ operation: 'addTreeNode', pageId: PAGE });
    expect(out!.event).toEqual(addNodeRelayed());
    expect(h.repo.canUserEditPage).toHaveBeenCalledWith(EDITOR, PAGE);
  });

  it('a space reader: dropped, logged reason=denied at most once per session per interval', async () => {
    jest.useFakeTimers();
    try {
      const h = harness();
      for (let i = 0; i < 3; i++) await expect(h.events.admitTreeEvent(socketOf(READER), addNode())).resolves.toBeNull();
      expect(warnLines(warn)).toEqual([
        expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=denied op=addTreeNode user=${READER} page=${PAGE}`)),
      ]);
      // another session of the same user logs on its own
      await h.events.admitTreeEvent(socketOf(READER, 'other-session'), addNode());
      expect(warn).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(REALTIME_DROP_LOG_INTERVAL_MS);
      await h.events.admitTreeEvent(socketOf(READER), { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE });
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warnLines(warn)[2]).toMatch(new RegExp(`^WS_EVENT_DROPPED reason=denied op=refetchRootTreeNodeEvent user=${READER}:`));
    } finally {
      jest.useRealTimers();
    }
  });

  it('a non-member: dropped', async () => {
    await expect(harness().events.admitTreeEvent(socketOf(OUTSIDER), addNode())).resolves.toBeNull();
  });

  it('a restricted page the editor-role sender holds no writer grant on: dropped (the page-level answer decides)', async () => {
    const h = harness({ edit: async () => ({ hasAnyRestriction: true, canAccess: true, canEdit: false }) });
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.toBeNull();
  });

  it('a page-level writer under a restriction: admitted', async () => {
    const h = harness({ edit: async () => ({ hasAnyRestriction: true, canAccess: true, canEdit: true }) });
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.not.toBeNull();
  });

  it.each([
    ['the page is in another workspace', { ...ROW, workspaceId: '0198c2a1-0000-7000-8000-0000000000f2' }],
    ['the page is in another space than the event names', { ...ROW, spaceId: OTHER_SPACE }],
    ['the page does not exist', null],
  ])('dropped when %s, before any edit check', async (_n, page) => {
    const h = harness({ page });
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.toBeNull();
    expect(h.repo.canUserEditPage).not.toHaveBeenCalled();
  });

  it('a non-UUID page id is dropped before the page read (findById would resolve a slug)', async () => {
    const h = harness();
    const ev = addNode();
    (ev.payload as any).data.id = 's1';
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), ev)).resolves.toBeNull();
    expect(h.pageRepo.findById).not.toHaveBeenCalled();
  });

  it('a nested spaceId naming another space is dropped', async () => {
    const h = harness();
    const ev = addNode();
    (ev.payload as any).data.spaceId = OTHER_SPACE;
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), ev)).resolves.toBeNull();
    const move = { operation: 'moveTreeNode', spaceId: SPACE, payload: { id: PAGE, parentId: null, pageData: { spaceId: OTHER_SPACE } } };
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), move)).resolves.toBeNull();
    const del = { operation: 'deleteTreeNode', spaceId: SPACE, payload: { node: { id: PAGE, spaceId: OTHER_SPACE } } };
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), del)).resolves.toBeNull();
    expect(h.pageRepo.findById).not.toHaveBeenCalled();
  });

  it('a socket without an identity is dropped', async () => {
    await expect(harness().events.admitTreeEvent({ data: {} } as never, addNode())).resolves.toBeNull();
  });

  it('the PDP could not decide: dropped, logged WS_EVENT_DROPPED reason=unavailable', async () => {
    const h = harness({
      edit: async () => {
        throw authzUnavailable();
      },
    });
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/^WS_EVENT_DROPPED reason=unavailable op=addTreeNode page=/);
  });

  it('a failed page read: dropped, logged reason=unreadable', async () => {
    const h = harness();
    h.pageRepo.findById.mockRejectedValue(new Error('db down'));
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.toBeNull();
    expect(String(warn.mock.calls[0][0])).toMatch(/^WS_EVENT_DROPPED reason=unreadable op=addTreeNode/);
  });

  it('the upstream edit and space-ability checks read only the user’s id and workspace', async () => {
    const guard = (user: object) =>
      new Proxy(user, {
        get(target, key) {
          if (typeof key === 'string' && key !== 'id' && key !== 'workspaceId') throw new Error(`read user.${key}`);
          return (target as any)[key];
        },
      });
    const createForUser = SpaceAbilityFactory.prototype.createForUser;
    jest.spyOn(SpaceAbilityFactory.prototype, 'createForUser').mockImplementation(function (this: any, user, spaceId) {
      return createForUser.call(this, guard(user), spaceId);
    });
    const validateCanEdit = PageAccessService.prototype.validateCanEdit;
    jest.spyOn(PageAccessService.prototype, 'validateCanEdit').mockImplementation(function (this: any, page, user) {
      return validateCanEdit.call(this, page, guard(user));
    });
    const h = harness();
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.not.toBeNull();
    await expect(h.events.admitTreeEvent(socketOf(EDITOR), { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE })).resolves.not.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  describe('the relayed event describes only the admitted page, from its row', () => {
    it('updateOne: slugId, title, icon, parentPageId and isBase come from the row, never the sender', async () => {
      const h = harness();
      const out = await h.events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'updateOne',
        spaceId: SPACE,
        entity: ['pages'],
        id: PAGE,
        payload: { title: { not: 'a string' }, slugId: 'another-pages-slug', parentPageId: OTHER_PAGE, icon: 7, isBase: 'yes', content: 'x', isLocked: true },
      });
      expect(out!.event).toEqual({
        operation: 'updateOne',
        spaceId: SPACE,
        entity: ['pages'],
        id: PAGE,
        payload: { title: 'T', slugId: 's1', parentPageId: PARENT, icon: null, isBase: false },
      });
    });

    it('updateOne: only the fields the sender named, and only the pages entity', async () => {
      const h = harness({ page: { ...ROW, isBase: true } });
      const out = await h.events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'updateOne',
        spaceId: SPACE,
        entity: ['pages'],
        id: PAGE,
        payload: { isBase: true, slugId: 's1' },
      });
      expect(out!.event).toEqual({ operation: 'updateOne', spaceId: SPACE, entity: ['pages'], id: PAGE, payload: { isBase: true, slugId: 's1' } });
      const other = { operation: 'updateOne', spaceId: SPACE, entity: ['comments'], id: PAGE, payload: { title: 'T' } };
      await expect(h.events.admitTreeEvent(socketOf(EDITOR), other)).resolves.toBeNull();
    });

    it('addTreeNode: identity, parent, title, icon and position come from the row; no subtree, no client canEdit', async () => {
      const ev = addNode();
      Object.assign((ev.payload as any).data, { slugId: 'other', parentPageId: OTHER_PAGE, name: { x: 1 }, icon: 5, canEdit: true, creatorId: EDITOR, children: [{ id: OTHER_PAGE }] });
      (ev.payload as any).parentId = OTHER_PAGE;
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), ev);
      expect(out!.event).toEqual(addNodeRelayed());
    });

    it('moveTreeNode: id, parent, position and pageData come from the row; oldParentId, index and hasChildren are checked', async () => {
      const payload = {
        id: PAGE,
        parentId: OTHER_PAGE,
        oldParentId: null,
        index: 1,
        position: 'zz',
        pageData: { id: OTHER_PAGE, slugId: 'other', title: 'X', spaceId: SPACE, parentPageId: OTHER_PAGE, hasChildren: true },
      };
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), { operation: 'moveTreeNode', spaceId: SPACE, payload });
      expect(out!.event).toEqual({
        operation: 'moveTreeNode',
        spaceId: SPACE,
        payload: {
          id: PAGE,
          parentId: PARENT,
          oldParentId: null,
          index: 1,
          position: 'a0',
          pageData: { id: PAGE, slugId: 's1', title: 'T', icon: null, position: 'a0', spaceId: SPACE, parentPageId: PARENT, hasChildren: true },
        },
      });
    });

    it('deleteTreeNode: only what receivers read, from the row', async () => {
      const node = { id: PAGE, slugId: 'other', parentPageId: OTHER_PAGE, spaceId: SPACE, name: 'x', children: [{ id: 'x' }] };
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), { operation: 'deleteTreeNode', spaceId: SPACE, payload: { node }, extra: 1 });
      expect(out!.event).toEqual({
        operation: 'deleteTreeNode',
        spaceId: SPACE,
        payload: { node: { id: PAGE, slugId: 's1', parentPageId: PARENT, spaceId: SPACE } },
      });
    });

    it.each([
      ['a fractional index', { index: 1.5 }],
      ['a negative index', { index: -1 }],
      ['an index past the bound', { index: 1e9 }],
      ['a string index', { index: '1' }],
      ['an oldParentId that is no page id', { oldParentId: 's1' }],
      ['a non-boolean hasChildren', { pageData: { hasChildren: 'yes' } }],
    ])('moveTreeNode with %s is dropped before the page read', async (_n, over) => {
      const h = harness();
      const payload = { id: PAGE, parentId: null, oldParentId: null, index: 0, position: 'a0', pageData: {}, ...over };
      await expect(h.events.admitTreeEvent(socketOf(EDITOR), { operation: 'moveTreeNode', spaceId: SPACE, payload })).resolves.toBeNull();
      expect(h.pageRepo.findById).not.toHaveBeenCalled();
    });

    it('addTreeNode with a bad index or hasChildren is dropped', async () => {
      const h = harness();
      const badIndex = addNode();
      (badIndex.payload as any).index = { n: 1 };
      const badChildren = addNode();
      (badChildren.payload as any).data.hasChildren = 1;
      for (const ev of [badIndex, badChildren]) await expect(h.events.admitTreeEvent(socketOf(EDITOR), ev)).resolves.toBeNull();
    });

    it('a big deleteTreeNode subtree is no reason to drop: the relayed event carries none of it', async () => {
      const children = Array.from({ length: 500 }, (_v, i) => ({ id: `c${i}`, name: 'child page title', children: [] }));
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'deleteTreeNode',
        spaceId: SPACE,
        payload: { node: { id: PAGE, spaceId: SPACE, children } },
      });
      expect(out).not.toBeNull();
    });

    it(`a relayed event over ${TREE_RELAY_MAX_CHARS} chars (a huge stored title) is dropped, logged reason=too_large`, async () => {
      const h = harness({ page: { ...ROW, title: 'x'.repeat(TREE_RELAY_MAX_CHARS) } });
      await expect(h.events.admitTreeEvent(socketOf(EDITOR), addNode())).resolves.toBeNull();
      expect(warnLines(warn)).toEqual([expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=too_large op=addTreeNode page=${PAGE} chars=\\d+`))]);
    });

    it('every payload field the SPA’s updateOne handlers read is relayed (a scan of the client source)', () => {
      const client = join(__dirname, '../../../../client/src/features/websocket');
      const read: string[] = [];
      for (const file of ['use-tree-socket.ts', 'use-query-subscription.ts']) {
        const src = readFileSync(join(client, file), 'utf8');
        const start = src.indexOf('case "updateOne":');
        expect(start).toBeGreaterThan(-1);
        const end = src.indexOf('case "', start + 1);
        const block = src.slice(start, end === -1 ? undefined : end);
        for (const m of block.matchAll(/payload\??\.(\w+)/g)) read.push(m[1]);
      }
      expect(read).toEqual(expect.arrayContaining(['title', 'icon', 'isBase', 'slugId', 'parentPageId']));
      for (const field of read) expect(UPDATE_ONE_FIELDS).toContain(field);
    });
  });

  describe('refetchRootTreeNodeEvent', () => {
    it('needs the space Edit Page right and goes out payload-free', async () => {
      const h = harness();
      const out = await h.events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'refetchRootTreeNodeEvent',
        spaceId: SPACE,
        payload: { anything: 'x'.repeat(100) },
      });
      expect(out).toEqual({
        operation: 'refetchRootTreeNodeEvent',
        event: { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE },
        pageId: null,
      });
    });

    it('a reader or non-member: dropped', async () => {
      const h = harness();
      for (const u of [READER, OUTSIDER]) {
        await expect(
          h.events.admitTreeEvent(socketOf(u), { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE }),
        ).resolves.toBeNull();
      }
    });

    it('the space ability could not be decided: dropped, logged reason=unavailable', async () => {
      const h = harness({
        roles: async () => {
          throw authzUnavailable();
        },
      });
      await expect(
        h.events.admitTreeEvent(socketOf(EDITOR), { operation: 'refetchRootTreeNodeEvent', spaceId: SPACE }),
      ).resolves.toBeNull();
      expect(warnLines(warn)).toEqual([expect.stringMatching(/^WS_EVENT_DROPPED reason=unavailable op=refetchRootTreeNodeEvent:/)]);
    });
  });
});

describe('RealtimePageEvents.coalesceRootRefetch: at most one per space per window, the last never lost', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('leading send, later requests in the window collapse into one trailing send of the latest', () => {
    const { events } = harness();
    const sent: string[] = [];
    events.coalesceRootRefetch(SPACE, () => sent.push('a'));
    expect(sent).toEqual(['a']);
    events.coalesceRootRefetch(SPACE, () => sent.push('b'));
    events.coalesceRootRefetch(SPACE, () => sent.push('c'));
    expect(sent).toEqual(['a']);
    jest.advanceTimersByTime(ROOT_REFETCH_WINDOW_MS - 1);
    expect(sent).toEqual(['a']);
    jest.advanceTimersByTime(1);
    expect(sent).toEqual(['a', 'c']);
    // the trailing send opens a window of its own
    events.coalesceRootRefetch(SPACE, () => sent.push('d'));
    expect(sent).toEqual(['a', 'c']);
    jest.advanceTimersByTime(ROOT_REFETCH_WINDOW_MS);
    expect(sent).toEqual(['a', 'c', 'd']);
  });

  it('spaces are independent, and a quiet window leaves nothing behind', () => {
    const { events } = harness();
    const sent: string[] = [];
    events.coalesceRootRefetch(SPACE, () => sent.push('space'));
    events.coalesceRootRefetch(OTHER_SPACE, () => sent.push('other'));
    expect(sent).toEqual(['space', 'other']);
    jest.advanceTimersByTime(ROOT_REFETCH_WINDOW_MS);
    expect((events as any).refetchWindows.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    events.coalesceRootRefetch(SPACE, () => sent.push('again'));
    expect(sent).toEqual(['space', 'other', 'again']);
  });

  it('a send that throws is logged reason=unavailable once and still opens the window', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { events } = harness();
    const sent: string[] = [];
    expect(() =>
      events.coalesceRootRefetch(SPACE, () => {
        throw new Error('socket gone');
      }),
    ).not.toThrow();
    expect(warnLines(warn)).toEqual([expect.stringMatching(/^WS_EVENT_DROPPED reason=unavailable op=refetchRootTreeNodeEvent:/)]);
    events.coalesceRootRefetch(SPACE, () => sent.push('next'));
    expect(sent).toEqual([]);
    jest.advanceTimersByTime(ROOT_REFETCH_WINDOW_MS);
    expect(sent).toEqual(['next']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a 5/s stream for 10 s sends about one per window, not fifty', () => {
    const { events } = harness();
    let sent = 0;
    for (let i = 0; i < 50; i++) {
      events.coalesceRootRefetch(SPACE, () => sent++);
      jest.advanceTimersByTime(200);
    }
    jest.advanceTimersByTime(ROOT_REFETCH_WINDOW_MS);
    expect(sent).toBeLessThanOrEqual(10000 / ROOT_REFETCH_WINDOW_MS + 1);
    expect(sent).toBeGreaterThanOrEqual(10000 / ROOT_REFETCH_WINDOW_MS);
  });
});

describe('RealtimePageEvents.admitCommentEvent: the send bound on comment events', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const commentEvent = (content: unknown) => ({ operation: 'commentCreated', pageId: PAGE, comment: { id: 'c1', content } });

  it('an honest comment with a 1 MiB body is sent', () => {
    const event = commentEvent({ type: 'doc', content: [{ type: 'text', text: 'c'.repeat(1024 * 1024) }] });
    expect(harness().events.admitCommentEvent(PAGE, event)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a body that re-serializes over the bound is not sent, logged reason=too_large', () => {
    // about 1 MiB as written (`9e20,`), over four times that once its numbers are written out in full
    const written = `[${Array(200_000).fill('9e20').join(',')}]`;
    expect(written.length).toBeLessThan(1024 * 1024);
    const event = commentEvent(JSON.parse(written));
    expect(JSON.stringify(event).length).toBeGreaterThan(COMMENT_EVENT_MAX_CHARS);
    expect(harness().events.admitCommentEvent(PAGE, event)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(new RegExp(`^WS_EVENT_DROPPED reason=too_large page=${PAGE} chars=\\d+`));
  });
});

describe('RealtimePageEvents.recipients: the page’s own lineage decides', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const sock = (userId: unknown, id = String(userId)) => ({ id, data: { userId } });
  const lineageRows = (rows: unknown[] | Error, grants: string[] = []) => (q: SpyQuery) => {
    if (isGrantRead(q)) return (q.parameters[0] as string[]).filter((u) => grants.includes(u)).map((u) => ({ user_id: u }));
    if (!isLineage(q)) return [];
    if (rows instanceof Error) throw rows;
    return rows;
  };
  const dropLines = () => warnLines(warn).filter((l) => l.startsWith('WS_EVENT_DROPPED'));

  it('open (a root, no restriction on the walk) → the room, without fetching the room’s sockets', async () => {
    const roomSockets = jest.fn(async () => [sock(EDITOR)]);
    const h = harness({ respond: lineageRows([row(PAGE, 'p', 0), row('p', null, 1)]) });
    await expect(h.events.recipients(PAGE, roomSockets)).resolves.toBe('room');
    expect(roomSockets).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['itself', [row(PAGE, null, 0, true)]],
    ['through an ancestor', [row(PAGE, 'p', 0), row('p', null, 1, true)]],
  ])('restricted %s → only sockets whose user the PDP authorizes AND who holds a grant', async (_n, rows) => {
    const h = harness({
      respond: lineageRows(rows, [EDITOR, OUTSIDER]),
      pdp: async (_p, users) => users.filter((u) => u !== OUTSIDER),
    });
    const sockets = [sock(EDITOR, 'e1'), sock(EDITOR, 'e2'), sock(READER), sock(OUTSIDER), sock(undefined, 'anon')];
    await expect(h.events.recipients(PAGE, async () => sockets)).resolves.toEqual([sockets[0], sockets[1]]);
    expect(h.repo.getUserIdsWithPageAccess).toHaveBeenCalledWith(PAGE, [EDITOR, READER, OUTSIDER]);
  });

  it('restricted, PDP unavailable → none', async () => {
    const h = harness({
      respond: lineageRows([row(PAGE, null, 0, true)], [EDITOR]),
      pdp: async () => {
        throw authzUnavailable();
      },
    });
    await expect(h.events.recipients(PAGE, async () => [sock(EDITOR)])).resolves.toEqual([]);
  });

  it('restricted, a failed grant read → none, logged reason=unreadable', async () => {
    const h = harness({
      respond: (q) => {
        if (isGrantRead(q)) throw new Error('db down');
        return isLineage(q) ? [row(PAGE, null, 0, true)] : [];
      },
    });
    await expect(h.events.recipients(PAGE, async () => [sock(EDITOR)])).resolves.toEqual([]);
    expect(dropLines()).toEqual([expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=unreadable page=${PAGE}: the page's grants`))]);
  });

  it('a walk that stopped early → none, logged reason=lineage_unknown', async () => {
    const roomSockets = jest.fn(async () => [sock(EDITOR)]);
    const h = harness({ respond: lineageRows([row(PAGE, 'gone', 0)]) });
    await expect(h.events.recipients(PAGE, roomSockets)).resolves.toEqual([]);
    expect(roomSockets).not.toHaveBeenCalled();
    expect(dropLines()).toEqual([expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=lineage_unknown page=${PAGE}`))]);
  });

  it('no row → none', async () => {
    await expect(harness({ respond: lineageRows([]) }).events.recipients(PAGE, async () => [sock(EDITOR)])).resolves.toEqual([]);
  });

  it('a failed lineage read → none, logged reason=unreadable', async () => {
    const h = harness({ respond: lineageRows(new Error('db down')) });
    await expect(h.events.recipients(PAGE, async () => [sock(EDITOR)])).resolves.toEqual([]);
    expect(dropLines()).toEqual([expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=unreadable page=${PAGE}`))]);
  });

  it('the drop line is logged at most once per page per interval', async () => {
    jest.useFakeTimers();
    const h = harness({ respond: lineageRows([row(PAGE, 'gone', 0)]) });
    for (let i = 0; i < 5; i++) await h.events.recipients(PAGE, async () => []);
    expect(dropLines()).toHaveLength(1);
    // another page logs on its own
    await h.events.recipients(OTHER_PAGE, async () => []);
    expect(dropLines()).toHaveLength(2);
    jest.advanceTimersByTime(REALTIME_DROP_LOG_INTERVAL_MS);
    await h.events.recipients(PAGE, async () => []);
    expect(dropLines()).toHaveLength(3);
  });

  it('the throttle sweeps keys older than the interval, so it holds only recent ones', async () => {
    jest.useFakeTimers();
    const THIRD_PAGE = '0198c2a1-0000-7000-8000-0000000000ad';
    const h = harness({ respond: lineageRows([row(PAGE, 'gone', 0)]) });
    await h.events.recipients(PAGE, async () => []);
    await h.events.recipients(OTHER_PAGE, async () => []);
    const held = () => [...(h.events as any).pageLog.last.keys()];
    expect(held()).toEqual([`lineage_unknown:${PAGE}`, `lineage_unknown:${OTHER_PAGE}`]);
    jest.advanceTimersByTime(REALTIME_DROP_LOG_INTERVAL_MS);
    await h.events.recipients(THIRD_PAGE, async () => []);
    expect(held()).toEqual([`lineage_unknown:${THIRD_PAGE}`]);
  });

  it('restricted, no user in the room → none, and the PDP is not asked', async () => {
    const h = harness({ respond: lineageRows([row(PAGE, null, 0, true)]) });
    await expect(h.events.recipients(PAGE, async () => [])).resolves.toEqual([]);
    expect(h.repo.getUserIdsWithPageAccess).not.toHaveBeenCalled();
  });
});
