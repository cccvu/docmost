import * as fs from 'fs';
import * as path from 'path';

// The revalidator only uses the two gateways as constructor TYPES, but Nest emits their runtime require for DI
// metadata, which would pull the collab (lib0 ESM) and socket.io stacks into jest. Stub them; tests inject fakes.
jest.mock('../../collaboration/collaboration.gateway', () => ({
  CollaborationGateway: class {},
}));
jest.mock('../../ws/ws.gateway', () => ({ WsGateway: class {} }));

import { Logger } from '@nestjs/common';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import {
  ABANDONED_READ_FORGET_MS,
  LiveAccessRevalidator,
  MAX_ABANDONED_READS,
  PASS_DEADLINE_MS,
  nextCursor,
  READ_TIMEOUT_MS,
  UNKNOWN_CAP,
  UNKNOWN_GRACE_MS,
} from './live-access.revalidator';

/**
 * CCC authorization integration test (#501).
 *
 * The live-connection revalidator narrows every live connection that lost access, and ONLY narrows:
 *   - collab: `deny`, and `read` on a writable connection, close it; `write`/`read`-on-read-only are no-ops;
 *   - socket.io: a space room whose `view` is now false is left; a missing/disabled user is disconnected;
 *   - a PDP/DB failure is `unknown` → no action, until UNKNOWN_CAP consecutive unknowns spanning
 *     UNKNOWN_GRACE_MS, then it narrows and logs LIVE_ACCESS_REVALIDATE_FAILED;
 *   - it never sets `readOnly = false` and never joins a room;
 *   - #524: a page the PDP has not placed (no view, not locked) is judged by the fork's own lineage, like connect;
 *   - wiki-v2 #751: each connection's wiki session is re-read (`isSessionLive`); a dead one closes the collab
 *     connection and disconnects the socket, a failed or hung read is unknown under the same cap and grace, and
 *     every DB read of a pass is bounded (READ_TIMEOUT_MS, PASS_DEADLINE_MS).
 */

const U1 = 'u1';
const WS = 'ws1';
const S1 = 's1';

type Conn = {
  readOnly: boolean;
  context: { user: { id: string; workspaceId: string }; sessionId?: string };
  close: jest.Mock;
};
/** wiki-v2 #751: every authenticated connection carries its session; `sid-<userId>` is live by default (see build). */
const conn = (
  readOnly = false,
  userId = U1,
  sessionId = `sid-${userId}`,
): Conn => ({
  readOnly,
  context: { user: { id: userId, workspaceId: WS }, sessionId },
  close: jest.fn(),
});
const doc = (pageId: string, conns: Conn[]) => ({
  name: `page.${pageId}`,
  getConnections: () => conns,
});

type Sock = {
  data: { userId?: string; workspaceId?: string; sessionId?: string };
  rooms: Set<string>;
  leave: jest.Mock;
  disconnect: jest.Mock;
};
const sock = (
  userId: string,
  rooms: string[],
  sessionId = `sid-${userId}`,
): Sock => ({
  data: { userId, workspaceId: WS, sessionId },
  rooms: new Set([`user-${userId}`, `workspace-${WS}`, ...rooms]),
  leave: jest.fn(),
  disconnect: jest.fn(),
});

/** A PDP answering per (resourceType:resourceId:permission). A key missing from `grants` is false. */
function pdp(grants: Record<string, boolean>, opts: { fail?: boolean } = {}) {
  return {
    tryCheckBulk: jest.fn(
      async (
        _s: unknown,
        items: {
          permission: string;
          resourceType: string;
          resourceId: string;
        }[],
      ) =>
        opts.fail
          ? null
          : items.map(
              (i) =>
                grants[`${i.resourceType}:${i.resourceId}:${i.permission}`] ??
                false,
            ),
    ),
  };
}

function build(opts: {
  docs?: ReturnType<typeof doc>[];
  sockets?: Sock[];
  grants?: Record<string, boolean>;
  pdpFail?: boolean;
  user?: Record<string, unknown> | null | 'throw';
  pages?: Record<string, Record<string, unknown> | null>;
  /** #524: the fork's own lineage for every page (default: an unrestricted root). */
  lineage?: 'open' | 'restricted' | 'throw';
  /** wiki-v2 #751: the session row read. Default: `sid-<userId>` is a live row of that user in WS, anything else absent. */
  session?: (id: string) => Promise<unknown>;
}) {
  const collab = { getResidentDocuments: () => (opts.docs ?? []).values() };
  const ws = {
    server: {
      of: () => ({
        sockets: new Map((opts.sockets ?? []).map((s, i) => [String(i), s])),
      }),
    },
  };
  const userRepo = {
    findById: jest.fn(async () => {
      if (opts.user === 'throw') throw new Error('db down');
      return opts.user === undefined
        ? { id: U1, deactivatedAt: null, deletedAt: null }
        : opts.user;
    }),
  };
  // The revalidator reads a user's pages with ONE findManyByIds and its sessions with ONE findActiveByUser. Both are
  // modelled over a per-id fixture (`findById`, `findActiveById`: the jest fns tests set or count), read one id after
  // another, so a per-id failure or hang fails or hangs the whole batch, as one real query would.
  const pageRepo = {
    findById: jest.fn(async (id: string) =>
      opts.pages && id in opts.pages
        ? opts.pages[id]
        : { id, spaceId: S1, deletedAt: null },
    ),
    findManyByIds: jest.fn(async (ids: string[]) => {
      const rows: unknown[] = [];
      for (const id of ids) rows.push(await pageRepo.findById(id));
      return rows.filter(Boolean);
    }),
  };
  const knownSessions = (userId: string) => [
    ...new Set(
      [
        ...(opts.docs ?? []).flatMap((d) => d.getConnections()).filter((c) => c.context.user.id === userId).map((c) => c.context.sessionId),
        ...(opts.sockets ?? []).filter((x) => x.data.userId === userId).map((x) => x.data.sessionId),
      ].filter((id): id is string => !!id),
    ),
  ];
  const sessionRepo = {
    findActiveById: jest.fn(
      opts.session ??
        (async (id: string) =>
          id.startsWith('sid-')
            ? { id, userId: id.slice('sid-'.length), workspaceId: WS }
            : undefined),
    ),
    findActiveByUser: jest.fn(async (userId: string, workspaceId: string) => {
      const rows: any[] = [];
      for (const id of knownSessions(userId)) rows.push(await sessionRepo.findActiveById(id));
      return rows.filter((r) => r && r.userId === userId && r.workspaceId === workspaceId);
    }),
  };
  const authz = pdp(opts.grants ?? {}, { fail: opts.pdpFail });
  const lineageDb = spyKysely((q) => {
    if (opts.lineage === 'throw') throw new Error('db down');
    return [
      {
        id: q.parameters[0],
        parent_page_id: null,
        depth: 0,
        restricted: opts.lineage === 'restricted',
      },
    ];
  });
  const svc = new LiveAccessRevalidator(
    collab as any,
    ws as any,
    userRepo as any,
    pageRepo as any,
    sessionRepo as any,
    authz as any,
    'remote',
    lineageDb.db,
  );
  return { svc, authz, userRepo, pageRepo, sessionRepo, lineageDb };
}

/** A controllable clock: the unknown cap is time-bounded. wiki-v2 #736: the monotonic one (`performance.now`). */
let clock = 1_000_000;
beforeEach(() => {
  clock = 1_000_000;
  jest.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

const writer = (pageId: string) => ({
  [`space:${S1}:edit`]: true,
  [`space:${S1}:view`]: true,
  [`page:${pageId}:view`]: true,
  [`page:${pageId}:edit`]: true,
});

/**
 * A space writer on a page the PDP has not placed: no page view, not locked. A trashed page keeps its #space/#parent
 * edges (ADR 0027 Release B, #493), so in production this is a new or re-parented page not projected yet; the
 * trashed fixture below still models the defensive case (an unplaced page that is also trashed).
 */
const unplacedWriter = {
  [`space:${S1}:edit`]: true,
  [`space:${S1}:view`]: true,
};
const trashed = { p1: { id: 'p1', spaceId: S1, deletedAt: new Date() } };

describe('LiveAccessRevalidator — #524 pages the PDP has not placed', () => {
  it('closes even a READ-ONLY connection on a trashed page in a restricted section', async () => {
    const c = conn(true);
    const { svc, lineageDb } = build({
      docs: [doc('p1', [c])],
      grants: unplacedWriter,
      pages: trashed,
      lineage: 'restricted',
    });
    const s = await svc.request('signal');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ checked: 1, closed: 1, unknown: 0 });
    expect(lineageDb.calls).toHaveLength(1);
  });

  it('closes a writable connection on a live page not projected yet under a restriction', async () => {
    const c = conn(false);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: unplacedWriter,
      lineage: 'restricted',
    });
    await svc.request('signal');
    expect(c.close).toHaveBeenCalledTimes(1);
  });

  it('control: leaves a read-only connection on a trashed page with an unrestricted lineage alone', async () => {
    const c = conn(true);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: unplacedWriter,
      pages: trashed,
      lineage: 'open',
    });
    const s = await svc.request('signal');
    expect(c.close).not.toHaveBeenCalled();
    expect(s.unknown).toBe(0);
  });

  it('a failed lineage read is unknown (no action this pass), never a deny', async () => {
    const c = conn(true);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: unplacedWriter,
      pages: trashed,
      lineage: 'throw',
    });
    const s = await svc.request('signal');
    expect(c.close).not.toHaveBeenCalled();
    expect(s.unknown).toBe(1);
  });

  it('never reads the lineage for a page the PDP places, and reads it once per page per pass', async () => {
    const placed = build({
      docs: [doc('p1', [conn(false)])],
      grants: writer('p1'),
      lineage: 'throw',
    });
    expect((await placed.svc.request('signal')).unknown).toBe(0);
    expect(placed.lineageDb.calls).toHaveLength(0);

    const shared = build({
      docs: [doc('p1', [conn(true, 'u1'), conn(true, 'u2')])],
      grants: unplacedWriter,
      pages: trashed,
    });
    await shared.svc.request('signal');
    expect(shared.lineageDb.calls).toHaveLength(1);
  });
});

describe('LiveAccessRevalidator — collab plane', () => {
  it('leaves a still-authorized writer alone', async () => {
    const c = conn(false);
    const { svc } = build({ docs: [doc('p1', [c])], grants: writer('p1') });
    const s = await svc.request('signal');
    expect(c.close).not.toHaveBeenCalled();
    expect(s).toMatchObject({ checked: 1, closed: 0 });
  });

  it('closes a connection whose user lost space membership (deny)', async () => {
    const c = conn(false);
    const { svc } = build({ docs: [doc('p1', [c])], grants: {} });
    const s = await svc.request('signal');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(s.closed).toBe(1);
  });

  it('closes a WRITABLE connection whose user was demoted to reader (it reconnects read-only)', async () => {
    const c = conn(false);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: { [`space:${S1}:view`]: true, [`page:p1:view`]: true },
    });
    await svc.request('signal');
    expect(c.close).toHaveBeenCalledTimes(1);
  });

  it('leaves an already read-only connection alone when the decision is read', async () => {
    const c = conn(true);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: { [`space:${S1}:view`]: true, [`page:p1:view`]: true },
    });
    await svc.request('signal');
    expect(c.close).not.toHaveBeenCalled();
  });

  it('closes a connection on a page that was restricted away from the user (locked, no view)', async () => {
    const c = conn(false);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: {
        [`space:${S1}:edit`]: true,
        [`space:${S1}:view`]: true,
        [`page:p1:locked`]: true,
      },
    });
    await svc.request('signal');
    expect(c.close).toHaveBeenCalledTimes(1);
  });

  it('closes a connection whose user was disabled or deleted, and one whose page is gone', async () => {
    const a = conn(false);
    const disabled = build({
      docs: [doc('p1', [a])],
      grants: writer('p1'),
      user: { id: U1, deactivatedAt: new Date() },
    });
    await disabled.svc.request('signal');
    expect(a.close).toHaveBeenCalled();

    const b = conn(false);
    const gone = build({
      docs: [doc('p1', [b])],
      grants: writer('p1'),
      pages: { p1: null },
    });
    await gone.svc.request('signal');
    expect(b.close).toHaveBeenCalled();
  });

  it('does nothing on a PDP failure (unknown), then narrows after UNKNOWN_CAP passes spanning UNKNOWN_GRACE_MS, and alarms', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const c = conn(false);
    const { svc } = build({ docs: [doc('p1', [c])], pdpFail: true });
    for (let i = 1; i < UNKNOWN_CAP; i++) {
      const s = await svc.request('sweep');
      expect(s.unknown).toBe(1);
      expect(c.close).not.toHaveBeenCalled();
      clock += UNKNOWN_GRACE_MS / 2;
    }
    const s = await svc.request('sweep');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(s.unknownClosed).toBe(1);
    // The I/O failure path is what the LIVE_ACCESS_REVALIDATE_FAILED alarm is for (a pass never throws on it).
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('LIVE_ACCESS_REVALIDATE_FAILED'),
    );
  });

  it('wiki-v2 #736 review: the first failure is logged inside the process\'s first minute (the monotonic clock starts near 0)', async () => {
    clock = 5_000; // performance.now() a few seconds after boot: under FAILED_LOG_THROTTLE_MS
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { svc } = build({ docs: [] });
    (svc as any).collab = {
      getResidentDocuments: () => {
        throw new Error('collab down');
      },
    };
    await expect(svc.request('sweep')).rejects.toThrow('collab down');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('LIVE_ACCESS_REVALIDATE_FAILED'),
    );
    clock += 1_000; // still throttled: a second failure inside the window is not logged again
    await expect(svc.request('sweep')).rejects.toThrow('collab down');
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('a burst of fast-path passes during a PDP blip never narrows before UNKNOWN_GRACE_MS (#501 review)', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const c = conn(false);
    const room = sock(U1, ['space-s1']);
    const { svc } = build({
      docs: [doc('p1', [c])],
      sockets: [room],
      pdpFail: true,
    });
    for (let i = 0; i < UNKNOWN_CAP * 4; i++) {
      await svc.request('signal'); // passes ~250 ms to 2 s apart, far more than UNKNOWN_CAP of them
      clock += 2000;
    }
    expect(c.close).not.toHaveBeenCalled();
    expect(room.leave).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled(); // and no alarm for a blip
  });

  it('wiki-v2 #736: the unknown grace is monotonic: wall-clock steps forward never narrow early', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    let wall = 0;
    const realNow = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + wall);
    const c = conn(false);
    const { svc } = build({ docs: [doc('p1', [c])], pdpFail: true });
    for (let i = 0; i < UNKNOWN_CAP * 2; i++) {
      await svc.request('sweep');
      wall += UNKNOWN_GRACE_MS; // NTP steps the wall clock forward a whole grace between passes
      clock += 1_000; // the monotonic clock: well under the grace in all
    }
    expect(c.close).not.toHaveBeenCalled(); // on the wall clock the forward steps would have spanned the grace
    expect(error).not.toHaveBeenCalled();
  });

  it('a decided pass resets the unknown run (only CONSECUTIVE unknowns count)', async () => {
    const c = conn(false);
    const failing = build({ docs: [doc('p1', [c])], pdpFail: true });
    const healthy = build({ docs: [doc('p1', [c])], grants: writer('p1') });
    // Same revalidator instance must carry the run; swap its PDP between passes.
    const svc = failing.svc as any;
    await svc.request('sweep'); // unknown #1
    clock += UNKNOWN_GRACE_MS;
    svc.authz = healthy.authz; // the PDP recovers
    await svc.request('sweep'); // decided: write → resets
    svc.authz = failing.authz;
    for (let i = 0; i < UNKNOWN_CAP - 1; i++) {
      await svc.request('sweep');
      clock += UNKNOWN_GRACE_MS;
    }
    expect(c.close).not.toHaveBeenCalled(); // UNKNOWN_CAP-1 new unknowns: not enough, even over a long time
  });

  it('a user-read failure is unknown, never a deny', async () => {
    const c = conn(false);
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: writer('p1'),
      user: 'throw',
    });
    const s = await svc.request('sweep');
    expect(c.close).not.toHaveBeenCalled();
    expect(s.unknown).toBe(1);
  });

  it('batches one bulk check per user, deduplicating space checks, and chunks at <=128 items', async () => {
    const pages = Array.from({ length: 50 }, (_, i) => `p${i}`); // 50 pages x 3 + 3 space checks = 153 items
    const grants: Record<string, boolean> = {
      [`space:${S1}:edit`]: true,
      [`space:${S1}:view`]: true,
    };
    for (const p of pages)
      Object.assign(grants, {
        [`page:${p}:view`]: true,
        [`page:${p}:edit`]: true,
      });
    const conns = pages.map(() => conn(false));
    const { svc, authz } = build({
      docs: pages.map((p, i) => doc(p, [conns[i]])),
      grants,
    });
    await svc.request('signal');
    expect(authz.tryCheckBulk).toHaveBeenCalledTimes(2);
    for (const call of authz.tryCheckBulk.mock.calls)
      expect((call[1] as unknown[]).length).toBeLessThanOrEqual(128);
    expect(conns.every((c) => c.close.mock.calls.length === 0)).toBe(true);
  });

  it('skips connections that have not authenticated yet (no context.user)', async () => {
    const c = { readOnly: false, context: {}, close: jest.fn() };
    const { svc, authz } = build({ docs: [doc('p1', [c as any])] });
    const s = await svc.request('signal');
    expect(s.checked).toBe(0);
    expect(authz.tryCheckBulk).not.toHaveBeenCalled();
  });
});

describe('LiveAccessRevalidator — socket.io plane', () => {
  it('leaves only the space rooms the user can no longer view', async () => {
    const s1 = sock(U1, ['space-s1', 'space-s2']);
    const { svc } = build({ sockets: [s1], grants: { 'space:s1:view': true } });
    const s = await svc.request('signal');
    expect(s1.leave).toHaveBeenCalledTimes(1);
    expect(s1.leave).toHaveBeenCalledWith('space-s2');
    expect(s.left).toBe(1);
  });

  it('disconnects the sockets of a disabled user', async () => {
    const s1 = sock(U1, ['space-s1']);
    const { svc } = build({
      sockets: [s1],
      user: { id: U1, deactivatedAt: new Date() },
    });
    const s = await svc.request('signal');
    expect(s1.disconnect).toHaveBeenCalledWith(true);
    expect(s.disconnected).toBe(1);
  });

  it('keeps rooms on a PDP failure until the unknown cap, then leaves', async () => {
    const s1 = sock(U1, ['space-s1']);
    const { svc } = build({ sockets: [s1], pdpFail: true });
    for (let i = 1; i < UNKNOWN_CAP; i++) {
      await svc.request('sweep');
      expect(s1.leave).not.toHaveBeenCalled();
      clock += UNKNOWN_GRACE_MS / 2;
    }
    await svc.request('sweep');
    expect(s1.leave).toHaveBeenCalledWith('space-s1');
  });
});

describe('LiveAccessRevalidator — wiki-v2 #751 session liveness', () => {
  const live = { id: 'sid-u1', userId: U1, workspaceId: WS };

  it.each([
    ['revoked or expired (no active row)', async () => undefined],
    ["another user's row", async () => ({ ...live, userId: 'other-user' })],
    ["another workspace's row", async () => ({ ...live, workspaceId: 'other-ws' })],
  ] as Array<[string, () => Promise<unknown>]>)(
    'closes a still-authorized writer whose session is %s',
    async (_n, session) => {
      const c = conn(false);
      const { svc, sessionRepo } = build({ docs: [doc('p1', [c])], grants: writer('p1'), session });
      const s = await svc.request('sweep');
      expect(sessionRepo.findActiveByUser).toHaveBeenCalledWith(U1, WS);
      expect(sessionRepo.findActiveById).toHaveBeenCalledWith('sid-u1');
      expect(c.close).toHaveBeenCalledTimes(1);
      expect(s).toMatchObject({ checked: 1, closed: 1, unknown: 0, unknownClosed: 0, sessionEnded: 1 });
    },
  );

  it('control: a live row of the same user and workspace leaves the writer alone', async () => {
    const c = conn(false);
    const { svc } = build({ docs: [doc('p1', [c])], grants: writer('p1'), session: async () => live });
    const s = await svc.request('sweep');
    expect(c.close).not.toHaveBeenCalled();
    expect(s).toMatchObject({ checked: 1, closed: 0, unknown: 0 });
  });

  it('a connection that carries no sessionId is closed without a read (isSessionLive: no session → not live)', async () => {
    const c = conn(false);
    delete c.context.sessionId;
    const { svc, sessionRepo } = build({ docs: [doc('p1', [c])], grants: writer('p1') });
    await svc.request('sweep');
    expect(sessionRepo.findActiveByUser).not.toHaveBeenCalled();
    expect(c.close).toHaveBeenCalledTimes(1);
  });

  it('a dead session closes the connection even when the user and page reads fail that pass', async () => {
    const c = conn(false);
    const { svc } = build({
      docs: [doc('p1', [c])],
      user: 'throw',
      session: async () => undefined,
    });
    (svc as any).pageRepo = { findManyByIds: async () => { throw new Error('db down'); } };
    const s = await svc.request('sweep');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ closed: 1, unknown: 0 });
  });

  it('a read that failed in the collab plane is asked again by the socket plane (failures are not cached)', async () => {
    const c = conn(false);
    const room = sock(U1, ['space-s1']);
    const { svc, userRepo } = build({
      docs: [doc('p1', [c])],
      sockets: [room],
      grants: { ...writer('p1'), 'space:s1:view': true },
    });
    userRepo.findById.mockImplementationOnce(async () => {
      throw new Error('db blip');
    });
    const s = await svc.request('sweep');
    expect(userRepo.findById).toHaveBeenCalledTimes(2);
    expect(s.unknown).toBe(1); // the collab connection only; the socket's room was decided
    expect(room.leave).not.toHaveBeenCalled();
  });

  it('a failed session read is unknown, never a deny, until UNKNOWN_CAP passes spanning UNKNOWN_GRACE_MS, then closes', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const c = conn(true); // read-only on a read decision: only the session can close it
    const { svc } = build({
      docs: [doc('p1', [c])],
      grants: { [`space:${S1}:view`]: true, [`page:p1:view`]: true },
      session: async () => {
        throw new Error('db down');
      },
    });
    for (let i = 1; i < UNKNOWN_CAP; i++) {
      const s = await svc.request('sweep');
      expect(s).toMatchObject({ unknown: 1, closed: 0 });
      expect(c.close).not.toHaveBeenCalled();
      clock += UNKNOWN_GRACE_MS / 2;
    }
    const s = await svc.request('sweep');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ closed: 1, unknownClosed: 1 });
  });

  it('a failed session read never delays a permission narrowing: a WRITABLE connection the PDP made read-only closes that pass', async () => {
    const failing = async () => {
      throw new Error('db down');
    };
    const readerGrants = { [`space:${S1}:view`]: true, [`page:p1:view`]: true };
    const w = conn(false);
    const { svc } = build({ docs: [doc('p1', [w])], grants: readerGrants, session: failing });
    const s = await svc.request('sweep');
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ checked: 1, closed: 1, unknown: 0, unknownClosed: 0 });

    // the same for a writer whose page was trashed (always read-only)
    const t = conn(false);
    const trashedRun = build({ docs: [doc('p1', [t])], grants: writer('p1'), pages: trashed, session: failing });
    expect(await trashedRun.svc.request('sweep')).toMatchObject({ closed: 1, unknown: 0 });
    expect(t.close).toHaveBeenCalledTimes(1);

    // control: a writer the PDP still lets write stays unknown (only the session could close it), and so does an
    // already read-only connection (the cap test above closes it at cap + grace)
    const still = conn(false);
    const ro = conn(true);
    const control = build({ docs: [doc('p1', [still]), doc('p2', [ro])], grants: { ...writer('p1'), ...readerGrants, [`page:p2:view`]: true }, session: failing });
    expect(await control.svc.request('sweep')).toMatchObject({ closed: 0, unknown: 2 });
    expect(still.close).not.toHaveBeenCalled();
    expect(ro.close).not.toHaveBeenCalled();
  });

  it("reads a user's sessions with ONE query per pass, shared by the collab and socket.io planes", async () => {
    const a1 = conn(false, U1, 'sA');
    const a2 = conn(false, U1, 'sA');
    const b = conn(false, U1, 'sB');
    const socket = sock(U1, ['space-s1'], 'sA');
    const grants = { ...writer('p1'), ...writer('p2'), 'space:s1:view': true };
    const { svc, sessionRepo } = build({
      docs: [doc('p1', [a1, b]), doc('p2', [a2])],
      sockets: [socket],
      grants,
      session: async (id) => ({ id, userId: U1, workspaceId: WS }),
    });
    const s = await svc.request('sweep');
    expect(sessionRepo.findActiveByUser).toHaveBeenCalledTimes(1);
    expect(sessionRepo.findActiveByUser).toHaveBeenCalledWith(U1, WS);
    expect(sessionRepo.findActiveById.mock.calls.map((c) => c[0]).sort()).toEqual(['sA', 'sB']);
    expect(s).toMatchObject({ closed: 0, disconnected: 0, left: 0, unknown: 0 });
  });

  it('socket.io: a socket whose session is dead is disconnected; a live one is untouched', async () => {
    const dead = sock(U1, ['space-s1'], 'sid-dead');
    const alive = sock(U1, ['space-s1']);
    const { svc } = build({
      sockets: [dead, alive],
      grants: { 'space:s1:view': true },
      session: async (id) => (id === 'sid-u1' ? live : undefined),
    });
    const s = await svc.request('sweep');
    expect(dead.disconnect).toHaveBeenCalledWith(true);
    expect(alive.disconnect).not.toHaveBeenCalled();
    expect(alive.leave).not.toHaveBeenCalled();
    expect(s).toMatchObject({ disconnected: 1, left: 0, unknown: 0, sessionEnded: 1 });
  });

  it('LIVE_ACCESS_REVOKED says how many closes were an ended session, so a sign-out is not read as a missed change', async () => {
    const lines: string[] = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => void lines.push(String(m)));
    const ended = conn(false, U1, 'sid-gone');
    const demoted = conn(false, U1);
    const socket = sock(U1, [], 'sid-gone');
    const { svc } = build({
      docs: [doc('p1', [ended]), doc('p2', [demoted])],
      sockets: [socket],
      grants: { ...writer('p1'), [`page:p2:view`]: true, [`page:p2:locked`]: true }, // p2: restricted, view only now
      session: async (id) => (id === 'sid-u1' ? live : undefined),
    });
    const s = await svc.request('sweep');
    expect(s).toMatchObject({ closed: 2, disconnected: 1, sessionEnded: 2, unknownClosed: 0 });
    const line = lines.find((l) => l.startsWith('LIVE_ACCESS_REVOKED '));
    expect(line).toMatch(/ closed=2 left=0 disconnected=1 sessionEnded=2 unknownClosed=0 /);
  });

  it('a permission or unknown-cap close is never counted as an ended session', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const demoted = conn(false);
    const { svc } = build({ docs: [doc('p1', [demoted])], grants: { [`space:${S1}:view`]: true, [`page:p1:view`]: true } });
    expect(await svc.request('sweep')).toMatchObject({ closed: 1, sessionEnded: 0 });
    const ro = conn(true);
    const failing = build({
      docs: [doc('p1', [ro])],
      grants: { [`space:${S1}:view`]: true, [`page:p1:view`]: true },
      session: async () => {
        throw new Error('db down');
      },
    });
    let last;
    for (let i = 0; i < UNKNOWN_CAP; i++) {
      last = await failing.svc.request('sweep');
      clock += UNKNOWN_GRACE_MS;
    }
    expect(last).toMatchObject({ closed: 1, unknownClosed: 1, sessionEnded: 0 });
  });

  it('socket.io: a socket with only its user and workspace rooms is disconnected when its session fails to read past the cap and grace', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const socket = sock(U1, []);
    const { svc } = build({
      sockets: [socket],
      session: async () => {
        throw new Error('db down');
      },
    });
    for (let i = 1; i < UNKNOWN_CAP; i++) {
      const s = await svc.request('sweep');
      expect(s).toMatchObject({ unknown: 1, disconnected: 0 });
      expect(socket.disconnect).not.toHaveBeenCalled();
      clock += UNKNOWN_GRACE_MS / 2;
    }
    const s = await svc.request('sweep');
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(socket.leave).not.toHaveBeenCalled(); // a disconnect, not a room narrowing
    expect(s).toMatchObject({ disconnected: 1, unknownClosed: 1 });
  });

  it('interleaved success: the first successful read of a dead session closes at once, without waiting out the cap', async () => {
    let mode: 'fail' | 'revoked' = 'fail';
    const c = conn(false);
    const socket = sock(U1, []);
    const { svc } = build({
      docs: [doc('p1', [c])],
      sockets: [socket],
      grants: writer('p1'),
      session: async () => {
        if (mode === 'fail') throw new Error('db down');
        return undefined;
      },
    });
    for (let i = 0; i < UNKNOWN_CAP - 1; i++) {
      const s = await svc.request('sweep');
      expect(s.unknown).toBe(2);
    }
    expect(c.close).not.toHaveBeenCalled();
    expect(socket.disconnect).not.toHaveBeenCalled();
    mode = 'revoked'; // the DB answers again: the row is gone
    const s = await svc.request('sweep');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(s).toMatchObject({ closed: 1, disconnected: 1, unknown: 0, unknownClosed: 0 });
  });
});

describe('LiveAccessRevalidator — wiki-v2 #751 pass deadline (fake timers)', () => {
  const never = () => new Promise<never>(() => undefined);
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['performance'] }));
  afterEach(() => {
    jest.useRealTimers();
    delete process.env.LIVE_ACCESS_SWEEP_INTERVAL_MS;
  });
  /** Moves the mocked monotonic clock and the fake timers together. */
  async function advance(ms: number, step = 250): Promise<void> {
    for (let t = 0; t < ms; t += step) {
      const d = Math.min(step, ms - t);
      clock += d;
      await jest.advanceTimersByTimeAsync(d);
    }
  }
  // Each plane has its own budget, and a failed read is asked again by the socket plane: two timeouts per pass.
  async function pass(svc: LiveAccessRevalidator, ms = 2 * READ_TIMEOUT_MS + 500) {
    const p = svc.request('sweep');
    await advance(ms);
    return p;
  }

  it('a HUNG session read closes the collab connection and disconnects a socket with only user/workspace rooms, at cap+grace', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const c = conn(false);
    const socket = sock(U1, []);
    const { svc } = build({
      docs: [doc('p1', [c])],
      sockets: [socket],
      grants: writer('p1'),
      session: never,
    });
    for (let i = 1; i < UNKNOWN_CAP; i++) {
      const s = await pass(svc);
      expect(s).toMatchObject({ unknown: 2, closed: 0, disconnected: 0 });
      clock += UNKNOWN_GRACE_MS / 2;
    }
    expect(c.close).not.toHaveBeenCalled();
    expect(socket.disconnect).not.toHaveBeenCalled();
    const s = await pass(svc);
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(s).toMatchObject({ closed: 1, disconnected: 1, unknownClosed: 2 });
  });

  it('a hung DB ends the pass by PASS_DEADLINE_MS, every read after it answers at once, and a timeout is unknown, never a deny', async () => {
    const users = Array.from({ length: 12 }, (_, i) => `u${i}`); // 3 rounds of 4 users x (user, session, page) reads
    const conns = users.map((u) => conn(false, u));
    const { svc, userRepo } = build({
      docs: users.map((u, i) => doc(`p${i}`, [conns[i]])),
      session: never,
    });
    userRepo.findById.mockImplementation(never);
    (svc as any).pageRepo = { findManyByIds: jest.fn(never) };
    let done = false;
    const p = svc.request('sweep').then((s) => ((done = true), s));
    await advance(2 * READ_TIMEOUT_MS);
    expect(done).toBe(false); // the reads really do hang (not vacuous)
    await advance(PASS_DEADLINE_MS - 2 * READ_TIMEOUT_MS + 250);
    expect(done).toBe(true);
    const s = await p;
    expect(s).toMatchObject({ checked: 12, unknown: 12, closed: 0 });
    expect(conns.every((c) => c.close.mock.calls.length === 0)).toBe(true);
    expect(userRepo.findById.mock.calls.length).toBeLessThan(users.length); // later users were never read
  });

  it('a hung DB holds about MAX_ABANDONED_READS of each read kind; they count until they settle, a read of their kind succeeds, or they are forgotten', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const pending: Array<() => void> = [];
    const hang = () => new Promise<any>((r) => pending.push(() => r(undefined)));
    const users = Array.from({ length: 12 }, (_, i) => `u${String(i).padStart(2, '0')}`);
    const conns = users.map((u) => conn(false, u));
    const { svc, userRepo, sessionRepo } = build({
      docs: users.map((u, i) => doc(`p${i}`, [conns[i]])),
      session: hang,
    });
    userRepo.findById.mockImplementation(hang);
    const pageRepo = { findManyByIds: jest.fn(hang) };
    (svc as any).pageRepo = pageRepo;
    sessionRepo.findActiveByUser.mockImplementation(hang);
    const issued = () => ({
      user: userRepo.findById.mock.calls.length,
      session: sessionRepo.findActiveByUser.mock.calls.length,
      page: pageRepo.findManyByIds.mock.calls.length,
    });
    const delta = (a: ReturnType<typeof issued>, b: ReturnType<typeof issued>) => ({
      user: b.user - a.user,
      session: b.session - a.session,
      page: b.page - a.page,
    });
    // The first USER_CONCURRENCY (4) groups' reads of each kind time out and fill that kind's cap; after that each kind
    // issues only its canary per plane per pass and answers the rest unknown at once.
    // (USER_CONCURRENCY - 1 groups already past the check when a kind's cap filled add one read each, and the canary one)
    const capped = (n: number) => n >= 1 && n <= MAX_ABANDONED_READS + 4;
    let before = issued();
    expect(await pass(svc, PASS_DEADLINE_MS + 500)).toMatchObject({ checked: 12, unknown: 12, closed: 0 });
    const first = delta(before, issued());
    expect(capped(first.user) && capped(first.session) && capped(first.page)).toBe(true);
    expect(first.user).toBeLessThan(users.length); // later users never reached the DB
    for (let i = 0; i < 2; i++) {
      before = issued();
      expect(await pass(svc, PASS_DEADLINE_MS + 500)).toMatchObject({ checked: 12, unknown: 12, closed: 0 });
      const d = delta(before, issued());
      expect(d.user + d.session + d.page).toBeLessThanOrEqual(3); // at most its canary per kind
      expect(d.user).toBeLessThanOrEqual(1);
    }

    // the DB answers again: the abandoned reads settle, their kinds clear, and the next pass reads again
    for (const release of pending.splice(0)) release();
    await advance(250);
    before = issued();
    await pass(svc, PASS_DEADLINE_MS + 500);
    expect(delta(before, issued()).user).toBeGreaterThan(1);

    // reads that never settle stop counting after ABANDONED_READ_FORGET_MS
    await pass(svc, PASS_DEADLINE_MS + 500); // the pile refills
    before = issued();
    await pass(svc, PASS_DEADLINE_MS + 500);
    expect(delta(before, issued()).user).toBeLessThanOrEqual(1);
    await advance(ABANDONED_READ_FORGET_MS);
    before = issued();
    await pass(svc, PASS_DEADLINE_MS + 500);
    expect(delta(before, issued()).user).toBeGreaterThan(1);
  });

  it('N2: one hung table caps only its own reads: the others keep succeeding and never let its pile grow', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const users = Array.from({ length: 40 }, (_, i) => `n${String(i).padStart(2, '0')}`);
    const conns = users.map((u) => conn(false, u));
    const grants: Record<string, boolean> = {};
    users.forEach((_, i) => Object.assign(grants, writer(`p${i}`)));
    const { svc, userRepo, sessionRepo, pageRepo } = build({ docs: users.map((u, i) => doc(`p${i}`, [conns[i]])), grants });
    sessionRepo.findActiveByUser.mockImplementation((() => new Promise(() => undefined)) as any); // user_sessions is locked
    const counts: number[] = [];
    for (let i = 0; i < 5; i++) {
      await pass(svc, PASS_DEADLINE_MS + 500);
      counts.push(sessionRepo.findActiveByUser.mock.calls.length);
      clock += 60_000;
    }
    expect(counts[0]).toBeLessThanOrEqual(MAX_ABANDONED_READS + 4); // the cap, the groups already past it, the canary
    expect(counts[4] - counts[0]).toBeLessThanOrEqual(4); // one canary per later pass, never a batch
    expect(userRepo.findById.mock.calls.length).toBe(5 * users.length); // the other kinds keep flowing
    expect(pageRepo.findManyByIds.mock.calls.length).toBe(5 * users.length);
  });

  it('N1: reads lost with a connection that died silently never keep the sweep blind once the DB is back', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const never = () => new Promise<any>(() => undefined); // a query on a dead connection: it never settles
    const users = Array.from({ length: 12 }, (_, i) => `e${String(i).padStart(2, '0')}`);
    const conns = users.map((u) => conn(false, u));
    const grants: Record<string, boolean> = {};
    users.forEach((_, i) => Object.assign(grants, writer(`p${i}`)));
    const { svc, userRepo } = build({ docs: users.map((u, i) => doc(`p${i}`, [conns[i]])), grants });
    const recoverAt = clock + 100_000; // a 100 s outage: shorter than UNKNOWN_GRACE_MS
    userRepo.findById.mockImplementation((async (id: string) =>
      clock < recoverAt ? never() : { id, deactivatedAt: null, deletedAt: null }) as any);
    const runs: Array<{ closed: number; unknown: number }> = [];
    for (let i = 0; i < 6; i++) {
      runs.push(await pass(svc, PASS_DEADLINE_MS + 500));
      clock += 60_000; // the sweep interval
    }
    expect(runs[0].unknown).toBe(12); // the outage really cut every read (not vacuous)
    const afterRecovery = runs.filter((_, i) => i >= 2);
    expect(afterRecovery.every((r) => r.unknown === 0)).toBe(true); // the canary read the recovered DB
    expect(conns.every((c) => c.close.mock.calls.length === 0)).toBe(true);
  });

  /**
   * A merely SLOW but healthy DB: every read answers, but 2 s late. One pass then covers about half of the collab users
   * (each costs a user, a session and a page read: 6 s, four at a time, so 12 of 24 inside PASS_DEADLINE_MS) and two
   * thirds of the socket-only users (user + session: 4 s, so 16 of 24).
   */
  const slow = <V>(v: V, ms = 2_000) => new Promise<V>((r) => setTimeout(() => r(v), ms));
  const pad = (i: number) => String(i).padStart(2, '0');
  function slowHealthy(opts: { sockets?: boolean; heavy?: number } = {}) {
    const editors = Array.from({ length: 24 }, (_, i) => `c${pad(i)}`);
    const conns = editors.map((u) => conn(false, u));
    const socks = opts.sockets
      ? Array.from({ length: 24 }, (_, i) => sock(`s${pad(i)}`, []))
      : [];
    const grants: Record<string, boolean> = {};
    editors.forEach((_, i) => Object.assign(grants, writer(`p${pad(i)}`)));
    // One user (`a00`, first in the walk order) holding `heavy` connections, each on its own page.
    const heavyConns = Array.from({ length: opts.heavy ?? 0 }, () => conn(false, 'a00'));
    heavyConns.forEach((_, i) => Object.assign(grants, writer(`h${pad(i)}`)));
    const t = build({
      docs: [
        ...editors.map((_, i) => doc(`p${pad(i)}`, [conns[i]])),
        ...heavyConns.map((c, i) => doc(`h${pad(i)}`, [c])),
      ],
      sockets: socks,
      grants,
      session: (id) =>
        slow({ id, userId: id.slice('sid-'.length), workspaceId: WS }),
    });
    t.userRepo.findById.mockImplementation(((id: string) =>
      slow({ id, deactivatedAt: null, deletedAt: null })) as any);
    t.pageRepo.findById.mockImplementation(((id: string) =>
      slow({ id, spaceId: S1, deletedAt: null })) as any);
    // One batched query is ONE slow read, however many ids it carries (the per-id model above would sum them).
    t.pageRepo.findManyByIds.mockImplementation(((ids: string[]) =>
      slow(ids.map((id) => ({ id, spaceId: S1, deletedAt: null })))) as any);
    t.sessionRepo.findActiveByUser.mockImplementation(((userId: string) =>
      slow([{ id: `sid-${userId}`, userId, workspaceId: WS }])) as any);
    return { ...t, conns, socks, heavyConns };
  }

  it('slow but healthy DB: the deadline cut rotates, so no connection or socket is ever closed falsely', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { svc, conns, socks } = slowHealthy({ sockets: true });
    const span0 = clock;
    for (let i = 0; i < 10; i++) {
      const s = await pass(svc, 2 * PASS_DEADLINE_MS + 1_000);
      expect(s.unknown).toBeGreaterThan(0); // every pass really is cut (not vacuous)
      expect(s).toMatchObject({ closed: 0, disconnected: 0, unknownClosed: 0 });
      clock += 60_000; // the sweep interval
    }
    expect(clock - span0).toBeGreaterThan(5 * UNKNOWN_GRACE_MS); // cap+grace was passed several times over
    expect(conns.every((c) => c.close.mock.calls.length === 0)).toBe(true);
    expect(socks.every((k) => k.disconnect.mock.calls.length === 0)).toBe(true);
  });

  it('C3: a user holding many connections costs three reads, so on a slow DB it neither pins the cursor nor closes anyone falsely', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { svc, conns, heavyConns, pageRepo, sessionRepo } = slowHealthy({ heavy: 12 });
    for (let i = 0; i < 8; i++) {
      pageRepo.findManyByIds.mockClear();
      sessionRepo.findActiveByUser.mockClear();
      const s = await pass(svc, 2 * PASS_DEADLINE_MS + 1_000);
      expect(s.unknown).toBeGreaterThan(0); // every pass really is cut (not vacuous)
      expect(s).toMatchObject({ closed: 0, unknownClosed: 0 });
      const heavyPages = pageRepo.findManyByIds.mock.calls.find((c) => (c[0] as string[]).length > 1);
      if (heavyPages) expect(heavyPages[0]).toHaveLength(12); // one read for all twelve pages
      expect(sessionRepo.findActiveByUser.mock.calls.filter((c) => c[0] === 'a00').length).toBeLessThanOrEqual(1);
      clock += 60_000;
    }
    expect([...conns, ...heavyConns].every((c) => c.close.mock.calls.length === 0)).toBe(true);
  });

  it('C3: the next pass never starts where this one did: a late first group moves to the back', () => {
    const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    expect(nextCursor(order, [])).toBeNull(); // finished in time
    expect(nextCursor(order, [5, 3, 6])).toBe('d'); // the first late group
    expect(nextCursor(order, [6, 0, 4])).toBe('e'); // position 0 was late: the next late one instead
    expect(nextCursor(order, [0])).toBe('b'); // only the first was late: start right after it
    expect(nextCursor(['a'], [0])).toBe('a');
    expect(nextCursor([], [0])).toBeNull();
  });

  it('the next pass starts at the user the deadline cut into, and a pass that finishes resets the cursor', async () => {
    const { svc, userRepo, pageRepo, sessionRepo } = slowHealthy();
    await pass(svc, PASS_DEADLINE_MS + 1_000);
    expect((svc as any).cursors.collab).toBe('c12'); // c00..c11 were answered in time
    userRepo.findById.mockClear();
    const second = svc.request('sweep');
    await advance(10);
    expect((userRepo.findById.mock.calls[0] as unknown[])[0]).toBe('c12'); // starts at the cut
    await advance(PASS_DEADLINE_MS + 1_000);
    await second;
    expect((svc as any).cursors.collab).toBe('c00'); // c12..c23 covered: wrapped around to the start
    // a fast DB: the pass finishes inside its budget and the cursor resets
    userRepo.findById.mockImplementation((async (id: string) => ({ id, deactivatedAt: null, deletedAt: null })) as any);
    pageRepo.findManyByIds.mockImplementation((async (ids: string[]) => ids.map((id) => ({ id, spaceId: S1, deletedAt: null }))) as any);
    sessionRepo.findActiveByUser.mockImplementation((async (userId: string) => [{ id: `sid-${userId}`, userId, workspaceId: WS }]) as any);
    await pass(svc, 500);
    expect((svc as any).cursors.collab).toBeNull();
  });

  it('a hung DB does not stop the sweep: the next sweep still runs', async () => {
    process.env.LIVE_ACCESS_SWEEP_INTERVAL_MS = '1000';
    const { svc, userRepo } = build({ docs: [doc('p1', [conn(false)])], session: never });
    userRepo.findById.mockImplementation(never);
    const request = jest.spyOn(svc, 'request');
    svc.onModuleInit();
    await advance(1_200); // the first sweep starts, and hangs on its reads
    expect(request).toHaveBeenCalledTimes(1);
    await advance(PASS_DEADLINE_MS + 1_200); // it ends by its deadline, and the sweep re-arms
    expect(request).toHaveBeenCalledTimes(2);
    svc.onModuleDestroy();
  });
});

describe('LiveAccessRevalidator — scheduling', () => {
  it('a caller always gets a pass that started after its call; concurrent callers share the queued pass', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const userRepo = {
      findById: jest.fn(async () => {
        await gate;
        return { id: U1, deactivatedAt: null, deletedAt: null };
      }),
    };
    const c = conn(false);
    const svc = new LiveAccessRevalidator(
      { getResidentDocuments: () => [doc('p1', [c])].values() } as any,
      { server: undefined } as any,
      userRepo as any,
      { findManyByIds: async (ids: string[]) => ids.map((id) => ({ id, spaceId: S1 })) } as any,
      { findActiveByUser: async () => [{ id: `sid-${U1}`, userId: U1, workspaceId: WS }] } as any,
      pdp(writer('p1')) as any,
      'remote',
      {} as any,
    );
    const first = svc.request('signal');
    const second = svc.request('signal');
    const third = svc.request('signal');
    expect(second).toBe(third); // one queued pass for everyone who arrived during the running one
    release();
    await Promise.all([first, second]);
    expect(userRepo.findById).toHaveBeenCalledTimes(2); // exactly two passes
  });

  it('does not arm a sweep outside remote mode, and stops cleanly', () => {
    const native = new LiveAccessRevalidator(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      'native',
      {} as any,
    );
    native.onModuleInit();
    expect((native as any).sweepTimer).toBeNull();
    const remote = build({}).svc;
    remote.onModuleInit();
    expect((remote as any).sweepTimer).not.toBeNull();
    remote.onModuleDestroy();
  });
});

describe('LiveAccessRevalidator — trailing pass after a signal (#540, fake timers)', () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['performance'] }));
  afterEach(() => jest.useRealTimers());
  const T0 = 1_000_000; // the mocked monotonic clock's start (top-level beforeEach)

  /** Drive `svc` from T0 to `until` (ms), signalling at each `signals` offset; answers the trailing passes' offsets. */
  async function trailingPasses(signals: number[], until: number): Promise<number[]> {
    const { svc } = build({});
    const at: number[] = [];
    const request = svc.request.bind(svc);
    jest.spyOn(svc, 'request').mockImplementation((source) => {
      if (source === 'trailing') at.push(clock - T0);
      return request(source);
    });
    for (let t = 0; t <= until; t += 100) {
      if (t > 0) {
        clock += 100;
        await jest.advanceTimersByTimeAsync(100);
      }
      if (signals.includes(t)) void svc.signal('signal');
    }
    svc.onModuleDestroy();
    return at;
  }

  it('signals at 0 and 1900 ms get trailing passes at 2000 and 3900 ms (never one early for the later signal)', async () => {
    expect(await trailingPasses([0, 1900], 6000)).toEqual([2000, 3900]);
  });

  it('a signal every second for 10 s: every signal gets a pass 2-4 s later, passes come every <=2 s, then they stop', async () => {
    const signals = Array.from({ length: 11 }, (_, i) => i * 1000);
    const at = await trailingPasses(signals, 16_000);
    for (const s of signals) expect(at.some((t) => t >= s + 2000 && t <= s + 4000)).toBe(true);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeLessThanOrEqual(2000);
    expect(at[0]).toBe(2000);
    expect(at[at.length - 1]).toBe(12_000);
  });
});

describe('LiveAccessRevalidator — the lineage is re-read every pass (#546)', () => {
  it('a connection on an unplaced page stays while its lineage is open, and closes the pass after it turns restricted', async () => {
    const c = conn(true);
    const opts: Parameters<typeof build>[0] = {
      docs: [doc('p1', [c])],
      grants: unplacedWriter,
      lineage: 'open',
    };
    const { svc, lineageDb } = build(opts);
    await svc.request('signal');
    expect(c.close).not.toHaveBeenCalled();
    opts.lineage = 'restricted';
    const s = await svc.request('signal');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ closed: 1, unknown: 0 });
    expect(lineageDb.calls).toHaveLength(2);
  });
});

describe('LiveAccessRevalidator never widens (static)', () => {
  // Code only: the doc comments state the invariant in the same words.
  const src = fs
    .readFileSync(path.join(__dirname, 'live-access.revalidator.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  it('never sets readOnly to false', () => {
    expect(src).not.toMatch(/readOnly\s*=\s*false/);
  });
  it('never joins a room', () => {
    expect(src).not.toMatch(/\.join\(|socketsJoin/);
  });
});
