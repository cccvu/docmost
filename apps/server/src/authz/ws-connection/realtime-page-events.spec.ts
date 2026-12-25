import { Logger } from '@nestjs/common';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { authzUnavailable } from '../authz-unavailable';
import { COMMENT_EVENT_MAX_CHARS, RealtimePageEvents, TREE_RELAY_MAX_CHARS } from './realtime-page-events';

/**
 * `RealtimePageEvents` (ws.service.ts seam #197): a client tree event is relayed only when its sender may edit the page
 * it names (the REST check), normalized and size-bounded; a page event's audience comes from the page's OWN lineage in
 * the fork's rows, and under a restricted lineage only PDP-authorized grant holders receive it. Every failure is no one.
 */
const WS = '0198c2a1-0000-7000-8000-0000000000f1';
const SPACE = '0198c2a1-0000-7000-8000-00000000000a';
const OTHER_SPACE = '0198c2a1-0000-7000-8000-00000000000b';
const PAGE = '0198c2a1-0000-7000-8000-0000000000aa';
const EDITOR = '0198c2a1-0000-7000-8000-000000000e01';
const READER = '0198c2a1-0000-7000-8000-000000000e02';
const OUTSIDER = '0198c2a1-0000-7000-8000-000000000e03';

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
} = {}) {
  const page = opts.page === undefined ? { id: PAGE, spaceId: SPACE, workspaceId: WS } : opts.page;
  const pageRepo = { findById: jest.fn(async () => page) };
  const roles: Record<string, string> = { [EDITOR]: 'writer', [READER]: 'reader' };
  const spaceAbility = new SpaceAbilityFactory({
    getUserSpaceRoles: async (userId: string) => (roles[userId] ? [{ userId, role: roles[userId] }] : []),
  } as never);
  const repo = {
    canUserEditPage: jest.fn(opts.edit ?? (async () => ({ hasAnyRestriction: false, canAccess: true, canEdit: true }))),
  };
  const access = new PageAccessService(repo as never, spaceAbility, {} as never);
  const spy = spyKysely(opts.respond ?? (() => []));
  const events = new RealtimePageEvents(spy.db, pageRepo as never, access, spaceAbility);
  return { events, pageRepo, repo, spy };
}

const socketOf = (userId: string, workspaceId = WS) => ({ data: { userId, workspaceId } }) as never;

const addNode = (over: Record<string, unknown> = {}) => ({
  operation: 'addTreeNode',
  spaceId: SPACE,
  payload: {
    parentId: null,
    index: 0,
    data: { id: PAGE, slugId: 's1', name: 'T', position: 'a0', spaceId: SPACE, parentPageId: null, hasChildren: false, children: [] },
  },
  ...over,
});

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
    expect(out!.event).toEqual(addNode());
    expect(h.repo.canUserEditPage).toHaveBeenCalledWith(EDITOR, PAGE);
  });

  it('a space reader: dropped, silently (a denial is not logged)', async () => {
    const h = harness();
    await expect(h.events.admitTreeEvent(socketOf(READER), addNode())).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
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
    ['the page is in another workspace', { id: PAGE, spaceId: SPACE, workspaceId: '0198c2a1-0000-7000-8000-0000000000f2' }],
    ['the page is in another space than the event names', { id: PAGE, spaceId: OTHER_SPACE, workspaceId: WS }],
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

  describe('normalization and the size bound', () => {
    it('deleteTreeNode drops node.children and keeps what receivers read', async () => {
      const node = { id: PAGE, slugId: 's1', parentPageId: null, spaceId: SPACE, children: [{ id: 'x', name: 'child' }] };
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'deleteTreeNode',
        spaceId: SPACE,
        payload: { node },
        extra: 'dropped',
      });
      expect(out!.event).toEqual({
        operation: 'deleteTreeNode',
        spaceId: SPACE,
        payload: { node: { id: PAGE, slugId: 's1', parentPageId: null, spaceId: SPACE } },
      });
    });

    it('updateOne keeps only title, slugId, parentPageId and icon, and only the pages entity', async () => {
      const h = harness();
      const out = await h.events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'updateOne',
        spaceId: SPACE,
        entity: ['pages'],
        id: PAGE,
        payload: { title: 'T', slugId: 's1', parentPageId: null, icon: 'i', content: 'x', isLocked: true },
      });
      expect(out!.event).toEqual({
        operation: 'updateOne',
        spaceId: SPACE,
        entity: ['pages'],
        id: PAGE,
        payload: { title: 'T', slugId: 's1', parentPageId: null, icon: 'i' },
      });
      const other = { operation: 'updateOne', spaceId: SPACE, entity: ['comments'], id: PAGE, payload: { title: 'T' } };
      await expect(h.events.admitTreeEvent(socketOf(EDITOR), other)).resolves.toBeNull();
    });

    it('moveTreeNode keeps its payload fields', async () => {
      const payload = { id: PAGE, parentId: null, oldParentId: null, index: 1, position: 'a1', pageData: { id: PAGE, spaceId: SPACE } };
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), { operation: 'moveTreeNode', spaceId: SPACE, payload });
      expect(out!.event).toEqual({ operation: 'moveTreeNode', spaceId: SPACE, payload });
    });

    it(`a normalized event over ${TREE_RELAY_MAX_CHARS} chars is dropped before any read, logged reason=too_large`, async () => {
      const h = harness();
      const ev = addNode();
      (ev.payload as any).data.name = 'x'.repeat(TREE_RELAY_MAX_CHARS);
      await expect(h.events.admitTreeEvent(socketOf(EDITOR), ev)).resolves.toBeNull();
      expect(h.pageRepo.findById).not.toHaveBeenCalled();
      expect(String(warn.mock.calls[0][0])).toMatch(/^WS_EVENT_DROPPED reason=too_large op=addTreeNode chars=\d+/);
    });

    it('a big deleteTreeNode subtree is no reason to drop: the children are stripped before the bound', async () => {
      const children = Array.from({ length: 500 }, (_v, i) => ({ id: `c${i}`, name: 'child page title', children: [] }));
      const out = await harness().events.admitTreeEvent(socketOf(EDITOR), {
        operation: 'deleteTreeNode',
        spaceId: SPACE,
        payload: { node: { id: PAGE, spaceId: SPACE, children } },
      });
      expect(out).not.toBeNull();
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

describe('RealtimePageEvents.audienceFor: the page’s own lineage decides', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const lineage = (rows: unknown[] | Error) =>
    harness({
      respond: (q) => {
        if (!isLineage(q)) return [];
        if (rows instanceof Error) throw rows;
        return rows;
      },
    }).events;

  it('open (a root, no restriction on the walk) → the room', async () => {
    await expect(lineage([row(PAGE, 'p', 0), row('p', null, 1)]).audienceFor(PAGE)).resolves.toBe('room');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['itself', [row(PAGE, null, 0, true)]],
    ['through an ancestor', [row(PAGE, 'p', 0), row('p', null, 1, true)]],
  ])('restricted %s → grant holders only', async (_n, rows) => {
    await expect(lineage(rows).audienceFor(PAGE)).resolves.toBe('grant_holders');
  });

  it('a walk that stopped early → no one, logged reason=lineage_unknown', async () => {
    await expect(lineage([row(PAGE, 'gone', 0)]).audienceFor(PAGE)).resolves.toBe('none');
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=lineage_unknown page=${PAGE}`))]),
    );
  });

  it('no row → no one', async () => {
    await expect(lineage([]).audienceFor(PAGE)).resolves.toBe('none');
  });

  it('a failed lineage read → no one, logged reason=unreadable', async () => {
    await expect(lineage(new Error('db down')).audienceFor(PAGE)).resolves.toBe('none');
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(new RegExp(`^WS_EVENT_DROPPED reason=unreadable page=${PAGE}`)),
    ]);
  });
});

describe('RealtimePageEvents.grantHolders', () => {
  afterEach(() => jest.restoreAllMocks());

  it('the fork’s grant rows answer; no candidates reads nothing', async () => {
    const h = harness({ respond: (q) => (isGrantRead(q) ? [{ user_id: EDITOR }] : []) });
    await expect(h.events.grantHolders(PAGE, [EDITOR, READER])).resolves.toEqual([EDITOR]);
    await expect(h.events.grantHolders(PAGE, [])).resolves.toEqual([]);
    expect(h.spy.calls.filter(isGrantRead)).toHaveLength(1);
  });

  it('a failed grant read is no one (logged reason=unreadable), never the candidates', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness({
      respond: () => {
        throw new Error('db down');
      },
    });
    await expect(h.events.grantHolders(PAGE, [EDITOR])).resolves.toEqual([]);
    expect(String(warn.mock.calls[0][0])).toMatch(new RegExp(`^WS_EVENT_DROPPED reason=unreadable page=${PAGE} candidates=1`));
  });
});
