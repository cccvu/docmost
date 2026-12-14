import { WsService } from '../../ws/ws.service';
import { WS_SPACE_RESTRICTION_CACHE_PREFIX, getSpaceRoomName } from '../../ws/ws.utils';

/**
 * #540: `WsService`'s "does this space have any restriction" cache (shared Redis, 30 s) decides whether a page
 * event may go to the whole space room. It is positive-only: a cached `true` is trusted (a stale one only adds the
 * live per-page check), a `false` is never cached and a cached `false` is never trusted, because a reader that read
 * before a restrict committed can write it after the restrict's post-commit `del`.
 */
const SPACE = '0198c2a1-0000-7000-8000-00000000000a';
const PAGE = '0198c2a1-0000-7000-8000-0000000000aa';
const KEY = `${WS_SPACE_RESTRICTION_CACHE_PREFIX}${SPACE}`;
const ROOM = getSpaceRoomName(SPACE);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function harness() {
  const store = new Map<string, unknown>();
  const cache = {
    get: jest.fn(async (k: string) => store.get(k)),
    set: jest.fn(async (k: string, v: unknown) => void store.set(k, v)),
    del: jest.fn(async (k: string) => void store.delete(k)),
  };
  const repo = {
    hasRestrictedPagesInSpace: jest.fn(async (): Promise<boolean> => false),
    hasRestrictedAncestor: jest.fn(async (): Promise<boolean> => true),
    getUserIdsWithPageAccess: jest.fn(async (): Promise<string[]> => ['granted']),
  };
  const roomEmit = jest.fn();
  const socketOf = (id: string, userId: string) => ({ id, data: { userId }, emit: jest.fn() });
  const sockets = [socketOf('s-granted', 'granted'), socketOf('s-other', 'other')];
  const server = {
    to: jest.fn(() => ({ emit: roomEmit })),
    in: jest.fn(() => ({ fetchSockets: async () => sockets })),
  };
  const client = { id: 'origin', rooms: new Set([ROOM]), broadcast: { to: jest.fn(() => ({ emit: roomEmit })) } };
  const ws = new WsService(repo as never, cache as never);
  ws.setServer(server as never);
  const treeEvent = { operation: 'addTreeNode', spaceId: SPACE, payload: { data: { id: PAGE } } };
  return { ws, store, cache, repo, roomEmit, sockets, client, treeEvent };
}

describe('WsService space-restriction cache is positive-only (#540)', () => {
  it('a `false` answer is not cached, and a cached `false` is ignored: the repo is read every time', async () => {
    const h = harness();
    await h.ws.emitCommentEvent(SPACE, PAGE, { c: 1 });
    expect(h.cache.set).not.toHaveBeenCalled();
    h.store.set(KEY, false); // e.g. written by an older task sharing the Redis
    await h.ws.emitCommentEvent(SPACE, PAGE, { c: 2 });
    expect(h.repo.hasRestrictedPagesInSpace).toHaveBeenCalledTimes(2);
    expect(h.cache.set).not.toHaveBeenCalled();
  });

  it('a `true` answer is cached and then served from the cache', async () => {
    const h = harness();
    h.repo.hasRestrictedPagesInSpace.mockResolvedValue(true);
    await h.ws.emitCommentEvent(SPACE, PAGE, { c: 1 });
    expect(h.store.get(KEY)).toBe(true);
    await h.ws.emitCommentEvent(SPACE, PAGE, { c: 2 });
    expect(h.repo.hasRestrictedPagesInSpace).toHaveBeenCalledTimes(1);
    expect(h.repo.hasRestrictedAncestor).toHaveBeenCalledTimes(2);
  });

  it('a reader that read `false` before a restrict committed cannot make the next event go room-wide', async () => {
    const h = harness();
    let restricted = false;
    const preCommit = deferred<boolean>();
    h.repo.hasRestrictedPagesInSpace
      .mockImplementationOnce(() => preCommit.promise) // the reader's EXISTS, answered from before the commit
      .mockImplementation(async () => restricted);

    const reader = h.ws.handleTreeEvent(h.client as never, { ...h.treeEvent, payload: { data: { id: 'other-page' } } });
    await Promise.resolve();
    expect(h.repo.hasRestrictedPagesInSpace).toHaveBeenCalledTimes(1);

    restricted = true; // the restrict commits …
    await h.ws.invalidateSpaceRestrictionCache(SPACE); // … and drops the entry after its commit
    preCommit.resolve(false);
    await reader; // its event is ordered before the restriction: room-wide is correct for it
    expect(h.roomEmit).toHaveBeenCalledTimes(1);
    h.roomEmit.mockClear();

    await h.ws.handleTreeEvent(h.client as never, h.treeEvent);
    await h.ws.emitCommentEvent(SPACE, PAGE, { c: 1 });
    expect(h.roomEmit).not.toHaveBeenCalled();
    expect(h.repo.hasRestrictedAncestor).toHaveBeenCalledWith(PAGE);
    expect(h.repo.getUserIdsWithPageAccess).toHaveBeenCalledWith(PAGE, ['granted', 'other']);
    const [granted, other] = h.sockets;
    expect(granted.emit).toHaveBeenCalledTimes(2);
    expect(other.emit).not.toHaveBeenCalled();
  });
});
