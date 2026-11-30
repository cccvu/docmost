import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { CollaborationGateway } from '../../collaboration/collaboration.gateway';
import { WsGateway } from '../../ws/ws.gateway';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import { AuthzCheckItem, HttpAuthzClient } from '../http-authz.client';
import {
  CollabAccess,
  decideOpenCollabAccess,
  PagePermissions,
  SpacePermissions,
} from './collab-access.decision';
import {
  lineageRestricted,
  readPageLineage,
} from '../../service-bridge/page-lineage';
import { isSessionLive } from '../ws-connection/ws-connection-live';

/**
 * CCC authorization integration — NOT upstream Docmost code (#501).
 *
 * Re-checks every LIVE realtime connection on this node against the PDP and narrows the ones that lost access.
 * Upstream authorizes a collab socket and a notifications socket once, at connect; before this, a narrowing
 * change (restrict, member removal or demotion, space archive, group-grant removal, a role-binding revoke) left
 * an open editor syncing and an open notifications socket receiving the space's tree titles and comment bodies
 * until it happened to reconnect.
 *
 * Two triggers, one pass:
 *   - the fast path: the platform signals `POST /api/collab/revalidate` right after it projects a narrowing
 *     change (the relay, the reconciler, admin demote); a trailing pass 2 s later catches a connection whose
 *     connect-time decision raced the projection;
 *   - the sweep: every `LIVE_ACCESS_SWEEP_INTERVAL_MS` (default 60 s, 0 = off), on EVERY node. It is the
 *     bound for anything the fast path missed (a lost signal, a dead-lettered event later repaired, another
 *     node's documents, a native deactivate that emits no event).
 *
 * What it does, per connection:
 *   - collab: `decideOpenCollabAccess` over `decideCollabAccess` (a mirror of `onAuthenticate`, including the #524 lineage read for a page the
 *     PDP has not placed — read only for those pages, once per pass). `deny`, or `read` on a writable
 *     connection, closes it (`connection.close()`, the #455 pattern). Closing rather than flipping `readOnly`
 *     is deliberate: the client re-authenticates on reconnect, so a transient decision (e.g. between the
 *     delete and the insert of a non-atomic re-grant) heals itself instead of silently dropping the user's
 *     edits for the rest of the session.
 *   - socket.io: every joined `space-<id>` room is re-checked for space `view`; `false` leaves the room. A
 *     missing or disabled user is disconnected.
 *   - wiki-v2 #751, the session: each connection's wiki session (the `sessionId` `onAuthenticate` returns into the
 *     collab connection context, and `socket.data.sessionId` from `ws.gateway`) is re-read with `isSessionLive`,
 *     the rule connect uses, once per distinct session per pass. A dead row (signed out, revoked on its device or
 *     with revoke-all, expired, or another user's or workspace's) closes the collab connection (`sessionLive:
 *     false` is a deny) and DISCONNECTS the socket: leaving its space rooms would not do, because a socket also
 *     sits in its `user-`/`workspace-` rooms. A row is revoked monotonically, so any one successful read decides.
 *     A failed read is unknown, never a deny; for a socket it runs its own per-socket unknown run, which ends in a
 *     disconnect. So a signed-out session's connections close within one sweep (about 60 s plus one pass) while the
 *     fork DB answers, and within the unknown cap and grace while it does not. Native mode arms no sweep, so there
 *     the session is checked at connect only.
 *   - `unknown` (the PDP or the DB failed) does nothing, so a blip never mass-evicts. A connection that stays
 *     unknown for at least UNKNOWN_CAP consecutive passes AND UNKNOWN_GRACE_MS is narrowed anyway (fail closed,
 *     bounded) and `LIVE_ACCESS_REVALIDATE_FAILED` is logged. Both bounds are needed: fast-path passes run
 *     250 ms to 2 s apart during a burst of signals, so a pass count alone would turn a few seconds of PDP
 *     slowness into closing every editor on the node.
 *   - wiki-v2 #751, the pass deadline: every fork DB read of a pass (user, session, page, lineage) goes through
 *     `boundedRead`. A read answers 'error' (unknown) after READ_TIMEOUT_MS, and once a PLANE of the pass (collab,
 *     then socket.io: each has its own budget, so a slow collab plane never starves the sockets) is
 *     PASS_DEADLINE_MS old, every read it still makes answers 'error' at once. postgres.js sets no query timeout,
 *     and the sweep re-arms only when a pass ends, so before this one hung (not erroring) query stalled that pass
 *     and every later sweep, with no bound at all. A timeout is unknown, never a deny. PDP calls are bounded by
 *     their own client (1.5 s). A read that failed is not cached, so the other plane asks again.
 *   - wiki-v2 #751, round-robin under the deadline: each plane walks its users in a fixed order (by userId) starting
 *     at a per-plane cursor, the first user the previous pass's deadline cut into (never the pass's own first user:
 *     see `nextCursor`), and wrapping. A pass that finishes inside its budget resets the cursor. Each user costs
 *     three reads (user, its sessions, its pages) however many connections it holds. So on a merely SLOW but healthy DB the cut-off tail is not the
 *     same users every pass: each user is answered at least every ceil(1/coverage) passes, and that known answer
 *     ends its unknown run, so the cap and grace never close a healthy connection while a pass covers at least about
 *     a third of its users. A hung or failing DB still answers unknown for everyone, so the cap-and-grace close holds.
 *
 * It NEVER widens: it never sets `readOnly = false`, never joins a room (a static spec pins both). Only the
 * decision API that reports failure (`tryCheckBulk`) is used; the fail-closed repos would read a PDP error as
 * a deny and evict everyone.
 *
 * NODE-LOCAL: it sees this node's resident documents and sockets. A RedisSync-proxied collab client lives on
 * the node that owns the document, so every node sweeping its own connections covers the cluster (#479).
 */
export interface LiveAccessSummary {
  /** Connections (collab) + joined space rooms (socket.io) examined. */
  checked: number;
  /** Collab connections closed. */
  closed: number;
  /** socket.io space rooms left. */
  left: number;
  /** socket.io sockets disconnected (user missing or disabled, session dead, or session unknown past the cap). */
  disconnected: number;
  /** Decisions that came back unknown this pass. */
  unknown: number;
  /** Narrowed only because the unknown cap was reached. */
  unknownClosed: number;
  /**
   * wiki-v2 #751: of `closed` + `disconnected`, the ones closed because their wiki session ended (signed out, revoked,
   * expired). Every sign-out with an open tab produces these, so they are not the fast path missing a change.
   */
  sessionEnded: number;
}

/** A resident Hocuspocus connection, structurally (keeps this file off the Hocuspocus/lib0 import graph). */
export interface LiveCollabConnection {
  readonly readOnly: boolean;
  /** `user` and (wiki-v2 #751) `sessionId`: what `AuthenticationExtension.onAuthenticate` returned at connect. */
  readonly context?: {
    user?: { id?: string; workspaceId?: string };
    sessionId?: string;
  };
  close(): void;
}

export interface LiveCollabDocument {
  readonly name: string;
  getConnections(): Iterable<LiveCollabConnection>;
}

/** A local socket.io socket, structurally. */
export interface LiveSocket {
  /** Set by `ws.gateway` `handleConnection` once the connect is live (`sessionId` since wiki-v2 #751). */
  readonly data: { userId?: string; workspaceId?: string; sessionId?: string };
  readonly rooms: Set<string>;
  leave(room: string): unknown;
  disconnect(close?: boolean): unknown;
}

export type RevalidateSource = 'signal' | 'narrowing' | 'trailing' | 'sweep';

/** The platform caps a bulk check at 256 items; stay well under it (issue 492 used 128 too). */
const CHECK_CHUNK = 128;
/** Consecutive unknown passes before a connection is narrowed anyway... */
export const UNKNOWN_CAP = 3;
/** ...and for at least this long since its first unknown (a pass count alone collapses to seconds under a
 *  burst of fast-path signals). Two default sweep intervals. */
export const UNKNOWN_GRACE_MS = 120_000;
/** wiki-v2 #751: one fork DB read of a pass answers 'error' (unknown) after this long... */
export const READ_TIMEOUT_MS = 5_000;
/** ...and once a plane of a pass (collab, then socket.io) is this old, every read it still makes answers 'error' at
 *  once, so a hung DB ends each plane by here (plus at most one PDP call per user group already in flight) and the
 *  next sweep still runs. */
export const PASS_DEADLINE_MS = 20_000;
/**
 * wiki-v2 #751: a read that timed out is abandoned, not cancelled (postgres.js has no per-query cancel here, and the
 * pool sets no statement timeout), so on a hung DB it stays queued and runs when the DB answers again. While this
 * many abandoned reads OF ONE KIND (user, session, page, lineage: each reads its own table) are still counted, each
 * plane of a pass issues ONE read of that kind (its canary) and answers every other read of it 'error' at once
 * (unknown). Kinds are counted apart, so one locked table (a migration holding `pages`) caps only its own reads while
 * the others keep flowing, and a success of one kind never lets another kind's pile grow. While a kind stays hung the
 * sweep adds at most one canary of it per plane per pass to the queries postgres.js holds for it, instead of one batch
 * more per pass; the count only decides what is issued, and a forgotten read stays queued until the DB answers or its
 * connection drops. A successful read of a kind (its canary once that table answers again) clears that kind...
 */
export const MAX_ABANDONED_READS = 4;
/** ...and an abandoned read stops counting after this long even if it never settles and no read of its kind succeeds. */
export const ABANDONED_READ_FORGET_MS = 5 * 60_000;
/** Minimum gap between two passes; bursts of signals collapse into the one queued pass. */
const MIN_GAP_MS = 250;

/**
 * wiki-v2 #736: the pass spacing, the unknown-run grace and the log throttle are in-process durations on the MONOTONIC
 * clock (never logged as instants, stored or compared with a timestamp). On the wall clock a step back stalled the next
 * pass by the step (a revocation reaching open sessions an hour late) and delayed the unknown-run narrowing; a step
 * forward narrowed early. The global `performance` is read, so jest's fake timers and spies drive it.
 */
const monotonicNow = (): number => performance.now();
/** The trailing pass after a signal: covers a connection that authenticated before the projection landed. */
const TRAILING_PASS_MS = 2000;
/** Users processed concurrently within one pass (each is one user read, its page reads and one bulk check). */
const USER_CONCURRENCY = 4;
const SPACE_ROOM_PREFIX = 'space-';
const FAILED_LOG_THROTTLE_MS = 60_000;

function sweepIntervalMs(): number {
  const n = Number.parseInt(
    process.env.LIVE_ACCESS_SWEEP_INTERVAL_MS ?? '',
    10,
  );
  return Number.isFinite(n) && n >= 0 ? n : 60_000;
}

/** `page.<id>` → `<id>`. Re-implemented here: `collaboration.util` pulls in the tiptap/yjs graph. */
function pageKeyOf(documentName: string): string | null {
  const key = documentName.split('.')[1];
  return key ? key : null;
}

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    (t as unknown as { unref?: () => void }).unref?.();
  });

@Injectable()
export class LiveAccessRevalidator implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveAccessRevalidator.name);
  private current: Promise<LiveAccessSummary> | null = null;
  private queued: Promise<LiveAccessSummary> | null = null;
  /** -Infinity, never 0: the monotonic clock starts near 0 at process start (wiki-v2 #736 review). */
  private lastPassEndedAt = Number.NEGATIVE_INFINITY;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private trailingTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** -Infinity, never 0: `performance.now()` starts near 0, so a 0 here silenced every LIVE_ACCESS_REVALIDATE_FAILED
   *  (an alarmed token) in a process's first FAILED_LOG_THROTTLE_MS (wiki-v2 #736 review). */
  private lastFailedLogAt = Number.NEGATIVE_INFINITY;
  /** Consecutive unknown decisions (and when the run began), per collab connection / per socket+room. Weak: a
   *  closed connection frees it. */
  private readonly unknownCollab = new WeakMap<object, UnknownRun>();
  private readonly unknownRooms = new WeakMap<
    object,
    Map<string, UnknownRun>
  >();
  /** wiki-v2 #751: a socket's own run of unknown SESSION reads; past the cap it is disconnected, not narrowed by room. */
  private readonly unknownSessions = new WeakMap<object, UnknownRun>();
  /** wiki-v2 #751: per plane, the userId the previous pass's deadline cut into (null = that pass finished in time). */
  private readonly cursors: Record<Plane, string | null> = {
    collab: null,
    socket: null,
  };
  /** wiki-v2 #751: per read kind, the reads a hung DB still holds (timed out, not settled); see MAX_ABANDONED_READS. */
  private readonly abandonedReads: Record<ReadKind, AbandonedReads> = {
    user: { count: 0, generation: 0 },
    session: { count: 0, generation: 0 },
    page: { count: 0, generation: 0 },
    lineage: { count: 0, generation: 0 },
  };

  constructor(
    private readonly collab: CollaborationGateway,
    private readonly ws: WsGateway,
    private readonly userRepo: UserRepo,
    private readonly pageRepo: PageRepo,
    private readonly userSessionRepo: UserSessionRepo,
    private readonly authz: HttpAuthzClient,
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
    @InjectKysely() private readonly db: KyselyDB,
  ) {}

  onModuleInit(): void {
    if (this.mode !== 'remote') return; // native mode: the fork's own repos decide at connect; no PDP to track
    this.armSweep();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    if (this.trailingTimer) clearTimeout(this.trailingTimer);
  }

  /**
   * Resolve with the summary of a pass that STARTS after this call (so a caller that just changed access is
   * guaranteed a pass that sees it). Concurrent callers share passes: at most one runs and one is queued.
   */
  request(source: RevalidateSource): Promise<LiveAccessSummary> {
    if (!this.current) return this.start(source);
    if (!this.queued) {
      this.queued = this.current
        .catch(() => undefined)
        .then(async () => {
          const gap = Math.min(MIN_GAP_MS, MIN_GAP_MS - (monotonicNow() - this.lastPassEndedAt)); // never above MIN_GAP_MS
          if (gap > 0) await sleep(gap);
          this.queued = null;
          return this.current ?? this.start(source);
        });
    }
    return this.queued;
  }

  /** A fast-path signal: a pass now, and a trailing pass shortly after (one pending trailing timer at most). */
  signal(source: RevalidateSource): Promise<LiveAccessSummary> {
    if (!this.trailingTimer && !this.stopped) {
      this.trailingTimer = setTimeout(() => {
        this.trailingTimer = null;
        void this.request('trailing').catch(() => undefined);
      }, TRAILING_PASS_MS);
      (this.trailingTimer as unknown as { unref?: () => void }).unref?.();
    }
    return this.request(source);
  }

  private start(source: RevalidateSource): Promise<LiveAccessSummary> {
    const run = this.runPass(source).finally(() => {
      this.lastPassEndedAt = monotonicNow();
      if (this.current === run) this.current = null;
    });
    this.current = run;
    return run;
  }

  private armSweep(): void {
    const interval = sweepIntervalMs();
    if (interval <= 0 || this.stopped) return;
    const jitter = interval * 0.1 * (Math.random() * 2 - 1);
    this.sweepTimer = setTimeout(
      async () => {
        this.sweepTimer = null;
        try {
          await this.request('sweep');
        } catch {
          /* runPass already logged */
        }
        this.armSweep();
      },
      Math.max(1000, interval + jitter),
    );
    (this.sweepTimer as unknown as { unref?: () => void }).unref?.();
  }

  private async runPass(source: RevalidateSource): Promise<LiveAccessSummary> {
    const t0 = monotonicNow();
    const s: LiveAccessSummary = {
      checked: 0,
      closed: 0,
      left: 0,
      disconnected: 0,
      unknown: 0,
      unknownClosed: 0,
      sessionEnded: 0,
    };
    try {
      // wiki-v2 #751: every DB read is bounded by its plane's deadline (forEachUser starts each plane's clock).
      const users = new UserCache(this.userRepo);
      const sessions = new SessionCache(this.userSessionRepo);
      await this.revalidateCollab(s, users, sessions, new LineageCache(this.db));
      await this.revalidateSockets(s, users, sessions);
    } catch (e) {
      this.logFailed(
        `source=${source} live connections were not re-checked this pass (the next signal or sweep retries): ${(e as Error).message}`,
      );
      throw e;
    }
    if (s.unknownClosed > 0) {
      // The I/O failure path: the PDP or the fork DB did not answer for these connections for at least
      // UNKNOWN_GRACE_MS, so they were narrowed without a decision (fail closed). Operator-worthy.
      this.logFailed(
        `source=${source} unknownClosed=${s.unknownClosed} unknown=${s.unknown} the PDP or the fork DB could not answer for these connections for ${UNKNOWN_GRACE_MS / 1000}s+; they were narrowed without a decision (fail closed)`,
      );
    }
    if (s.closed + s.left + s.disconnected > 0) {
      this.logger.log(
        `LIVE_ACCESS_REVOKED source=${source} closed=${s.closed} left=${s.left} disconnected=${s.disconnected} sessionEnded=${s.sessionEnded} unknownClosed=${s.unknownClosed} checked=${s.checked} unknown=${s.unknown} ms=${Math.round(monotonicNow() - t0)}`,
      );
    }
    return s;
  }

  private logFailed(detail: string): void {
    const now = monotonicNow();
    if (now - this.lastFailedLogAt < FAILED_LOG_THROTTLE_MS) return;
    this.lastFailedLogAt = now;
    this.logger.error(`LIVE_ACCESS_REVALIDATE_FAILED ${detail}`);
  }

  // ── collab ────────────────────────────────────────────────────────────────────────────────────────
  private async revalidateCollab(
    s: LiveAccessSummary,
    users: UserCache,
    sessions: SessionCache,
    lineages: LineageCache,
  ): Promise<void> {
    // Snapshot first: closing a connection (or its document unloading) mutates the live maps.
    const entries: {
      conn: LiveCollabConnection;
      userId: string;
      workspaceId: string;
      sessionId: string | undefined;
      pageKey: string;
    }[] = [];
    for (const doc of this.collab.getResidentDocuments() as Iterable<LiveCollabDocument>) {
      const pageKey = pageKeyOf(doc.name);
      if (!pageKey) continue;
      for (const conn of doc.getConnections()) {
        const userId = conn.context?.user?.id;
        const workspaceId = conn.context?.user?.workspaceId;
        if (!userId || !workspaceId) continue; // not authenticated yet: onAuthenticate still decides it
        const sessionId = conn.context?.sessionId;
        entries.push({ conn, userId, workspaceId, sessionId, pageKey });
      }
    }
    if (entries.length === 0) return;

    await this.forEachUser(
      'collab',
      groupBy(entries, (e) => e.userId),
      async (group, read) => {
        const { userId, workspaceId } = group[0];
        const user = await users.get(userId, workspaceId, read);
        // One sessions read for the whole group (SessionCache), then one read for all of its pages: a user costs three
        // reads however many connections it holds.
        const live = new Map<LiveCollabConnection, boolean | 'error'>();
        for (const e of group) live.set(e.conn, await sessions.get(e, read));
        const pages = new Map<
          string,
          Awaited<ReturnType<PageRepo['findManyByIds']>>[number] | null | 'error'
        >();
        const keys = [...new Set(group.map((e) => e.pageKey))];
        const rows = await read('page', () => this.pageRepo.findManyByIds(keys));
        for (const key of keys)
          pages.set(
            key,
            rows === 'error' ? 'error' : (rows.find((p) => p.id === key) ?? null),
          );
        const checks = new CheckSet();
        for (const p of pages.values()) {
          if (!p || p === 'error') continue;
          checks.add('space', p.spaceId, ['administer', 'edit', 'view']);
          checks.add('page', p.id, ['view', 'edit', 'locked']);
        }
        const results =
          user === 'error' ? null : await checks.run(this.authz, userId);

        for (const e of group) {
          s.checked++;
          const page = pages.get(e.pageKey);
          const sessionLive = live.get(e.conn);
          let decision: CollabAccess;
          if (sessionLive === false) {
            // wiki-v2 #751: a dead session row is final (rows are revoked monotonically), so it closes the connection
            // even when the user or page read failed this pass.
            decision = 'deny';
            s.sessionEnded++;
          } else if (user === 'error' || page === 'error') {
            decision = 'unknown';
          } else {
            const space = page ? spacePerms(results, page.spaceId) : null;
            const pagePerms = page ? pagePermsOf(results, page.id) : null;
            // #524: only a page the PDP has not placed needs its lineage (the decision reads it only then).
            const lineage =
              page && pagePerms && !pagePerms.view && !pagePerms.locked
                ? await lineages.get(page.id, read)
                : undefined;
            const facts = {
              user,
              page,
              space,
              pagePerms,
              lineageRestricted: lineage,
              sessionLive: sessionLive === 'error' ? null : (sessionLive ?? null),
            };
            // A failed session read never delays what the permissions alone decide (decideOpenCollabAccess).
            decision = decideOpenCollabAccess(facts, e.conn);
          }
          this.actOnCollab(e.conn, decision, s);
        }
      },
    );
  }

  private actOnCollab(
    conn: LiveCollabConnection,
    decision: CollabAccess,
    s: LiveAccessSummary,
  ): void {
    if (decision === 'unknown') {
      s.unknown++;
      const run = bumpUnknown(this.unknownCollab.get(conn));
      this.unknownCollab.set(conn, run);
      if (!unknownExpired(run)) return;
      s.unknownClosed++;
    } else {
      this.unknownCollab.delete(conn);
      // Narrow only: `write` is a no-op, and so is `read` on a connection that is already read-only.
      if (decision === 'write' || (decision === 'read' && conn.readOnly))
        return;
    }
    conn.close(); // idempotent; the client re-authenticates on reconnect with a fresh decision
    s.closed++;
  }

  // ── socket.io (notifications / tree) ─────────────────────────────────────────────────────────────
  private async revalidateSockets(
    s: LiveAccessSummary,
    users: UserCache,
    sessions: SessionCache,
  ): Promise<void> {
    const sockets = this.ws.server?.of('/').sockets as
      | Map<string, LiveSocket>
      | undefined;
    if (!sockets || sockets.size === 0) return;
    const entries: {
      socket: LiveSocket;
      userId: string;
      workspaceId: string;
      sessionId: string | undefined;
      spaceIds: string[];
    }[] = [];
    for (const socket of sockets.values()) {
      const userId = socket.data?.userId;
      const workspaceId = socket.data?.workspaceId;
      if (!userId || !workspaceId) continue; // still connecting: handleConnection decides it
      const spaceIds = [...socket.rooms]
        .filter((r) => r.startsWith(SPACE_ROOM_PREFIX))
        .map((r) => r.slice(SPACE_ROOM_PREFIX.length));
      const sessionId = socket.data?.sessionId;
      entries.push({ socket, userId, workspaceId, sessionId, spaceIds });
    }
    if (entries.length === 0) return;

    await this.forEachUser(
      'socket',
      groupBy(entries, (e) => e.userId),
      async (group, read) => {
        const { userId, workspaceId } = group[0];
        const user = await users.get(userId, workspaceId, read);
        if (
          user !== 'error' &&
          (!user || user.deactivatedAt || user.deletedAt)
        ) {
          for (const e of group) {
            e.socket.disconnect(true);
            s.disconnected++;
          }
          return;
        }
        // wiki-v2 #751: the session first; a disconnected socket needs no room checks.
        const connected: typeof group = [];
        for (const e of group) {
          if (this.actOnSocketSession(e.socket, await sessions.get(e, read), s))
            connected.push(e);
        }
        const checks = new CheckSet();
        for (const e of connected)
          for (const id of e.spaceIds) checks.add('space', id, ['view']);
        const results =
          user === 'error' ? null : await checks.run(this.authz, userId);
        for (const e of connected) {
          for (const spaceId of e.spaceIds) {
            s.checked++;
            const view = results?.get(checkKey('space', spaceId, 'view'));
            this.actOnRoom(e.socket, spaceId, view ?? null, s);
          }
        }
      },
    );
  }

  /**
   * wiki-v2 #751: run one plane's user groups, USER_CONCURRENCY at a time, under that plane's own deadline, starting
   * at the plane's cursor in a fixed order (by userId) and wrapping, so a deadline cut falls on a different tail each
   * pass. Groups before the first one that ended at or after the deadline were answered in time; the next pass starts
   * at that first one (the other groups keep running beside a slow first one, so it does not pin the plane). A plane
   * that ends inside its budget resets the cursor.
   */
  private async forEachUser<T>(
    plane: Plane,
    byUser: Map<string, T[]>,
    fn: (group: T[], read: BoundedRead) => Promise<void>,
  ): Promise<void> {
    const start = monotonicNow();
    const deadline = start + PASS_DEADLINE_MS;
    const planeState: PlaneReadState = { canaries: new Map() };
    const read: BoundedRead = (kind, r) =>
      boundedRead(start, this.abandonedReads[kind], planeState, kind, r);
    const ids = [...byUser.keys()].sort();
    const cursor = this.cursors[plane];
    const at = cursor === null ? 0 : ids.findIndex((id) => id >= cursor);
    const order = at > 0 ? [...ids.slice(at), ...ids.slice(0, at)] : ids;
    const late: number[] = [];
    await forEachLimited(
      order.map((id, i) => [id, i] as const),
      USER_CONCURRENCY,
      async ([id, i]) => {
        await fn(byUser.get(id)!, read);
        if (monotonicNow() >= deadline) late.push(i);
      },
    );
    this.cursors[plane] = nextCursor(order, late);
  }

  /**
   * wiki-v2 #751: act on a socket's session fact. Returns whether the socket is still connected. A dead session
   * disconnects it; an unknown one bumps the socket's own run and disconnects it once the run is past the cap and
   * grace (fail closed, bounded). Disconnecting, not leaving rooms: the socket's `user-`/`workspace-` rooms carry
   * events too, and a socket in no space room would never be narrowed at all.
   */
  private actOnSocketSession(
    socket: LiveSocket,
    live: boolean | 'error',
    s: LiveAccessSummary,
  ): boolean {
    if (live === true) {
      this.unknownSessions.delete(socket);
      return true;
    }
    if (live === 'error') {
      s.unknown++;
      const run = bumpUnknown(this.unknownSessions.get(socket));
      this.unknownSessions.set(socket, run);
      if (!unknownExpired(run)) return true;
      s.unknownClosed++;
    } else {
      s.sessionEnded++;
    }
    this.unknownSessions.delete(socket);
    socket.disconnect(true);
    s.disconnected++;
    return false;
  }

  private actOnRoom(
    socket: LiveSocket,
    spaceId: string,
    view: boolean | null,
    s: LiveAccessSummary,
  ): void {
    let counts = this.unknownRooms.get(socket);
    if (view === true) {
      counts?.delete(spaceId);
      return;
    }
    if (view === null) {
      s.unknown++;
      if (!counts) this.unknownRooms.set(socket, (counts = new Map()));
      const run = bumpUnknown(counts.get(spaceId));
      counts.set(spaceId, run);
      if (!unknownExpired(run)) return;
      s.unknownClosed++;
    }
    counts?.delete(spaceId);
    socket.leave(`${SPACE_ROOM_PREFIX}${spaceId}`);
    s.left++;
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────

/** A run of consecutive unknown decisions for one connection (or socket room). */
interface UnknownRun {
  count: number;
  since: number;
}

const bumpUnknown = (run: UnknownRun | undefined): UnknownRun =>
  run
    ? { count: run.count + 1, since: run.since }
    : { count: 1, since: monotonicNow() };

/** Narrow only after BOTH bounds: enough passes, and enough time (see UNKNOWN_GRACE_MS). */
const unknownExpired = (run: UnknownRun): boolean =>
  run.count >= UNKNOWN_CAP && monotonicNow() - run.since >= UNKNOWN_GRACE_MS;

type Plane = 'collab' | 'socket';

/**
 * wiki-v2 #751: where a plane's next pass starts. `late` = the positions (in this pass's `order`) of the groups that
 * ended at or after the deadline; none means the pass finished in time (null: start at the beginning). Otherwise the
 * first late group, except when that is position 0, this pass's own start: a user slow enough to be late on its own
 * would then pin every pass to the same start and the same unanswered tail. So the next late group is taken instead
 * (or position 1 when there is none), and the slow user moves to the back of the next pass.
 */
export function nextCursor(order: readonly string[], late: readonly number[]): string | null {
  if (late.length === 0 || order.length === 0) return null;
  const sorted = [...late].sort((a, b) => a - b);
  const at = sorted[0] !== 0 ? sorted[0] : (sorted[1] ?? 1);
  return order[at % order.length];
}

/** What a bounded read reads (each its own table); abandoned reads are counted per kind (see MAX_ABANDONED_READS). */
export type ReadKind = 'user' | 'session' | 'page' | 'lineage';

/** A plane's bounded DB read: the value, or `'error'` when the read failed, timed out or came after the deadline. */
type BoundedRead = <T>(kind: ReadKind, read: () => Promise<T>) => Promise<T | 'error'>;

/**
 * One read kind's abandoned (timed-out, still outstanding) reads; see MAX_ABANDONED_READS. `generation` moves on when
 * a read of that kind succeeds (its table answers again): every read of it abandoned before that stops counting at
 * once, so a query lost with a connection that died silently never keeps the sweep blind after the DB recovered.
 */
export interface AbandonedReads {
  count: number;
  generation: number;
}

/**
 * One plane of one pass: per read kind, its single canary read (see boundedRead), as "did it answer in time". Reads of
 * a kind that come while its canary is out wait for it, so the groups running beside the canary are not answered
 * unknown in the very pass that finds the table back.
 */
export interface PlaneReadState {
  canaries: Map<ReadKind, Promise<boolean>>;
}

const unrefTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return timer;
};

/**
 * wiki-v2 #751: the ONE way a pass reads the fork DB. Resolves with the read's value, or `'error'` (unknown, never a
 * deny) when it rejects, throws, or has not settled after READ_TIMEOUT_MS. Once the plane that started at `passStart`
 * is PASS_DEADLINE_MS old it answers `'error'` without reading, and no read waits past that deadline either. A hung
 * read is abandoned, not cancelled (postgres.js has no per-query cancel here): its promise settles into nothing, and it
 * counts in `abandoned` (its kind's count) until it settles, ABANDONED_READ_FORGET_MS passes, or a read of its kind
 * succeeds. While MAX_ABANDONED_READS of a kind are outstanding a plane issues only ONE read of that kind per pass (its
 * canary, `plane.canaries`); the other reads of that kind wait for it (at most its own timeout). A canary that succeeds
 * proves its table answers and clears its kind, so the reads that waited, and the rest of the pass, read it normally
 * (PR 972 review N1); one that fails or hangs answers every read of that kind `'error'` for the rest of the pass and
 * adds a single read to the pile. Other kinds are untouched either way (N2). Monotonic clock
 * (wiki-v2 #736); the timers are unref'd, so they never hold the process open.
 */
function boundedRead<T>(
  passStart: number,
  abandoned: AbandonedReads,
  plane: PlaneReadState,
  kind: ReadKind,
  read: () => Promise<T>,
): Promise<T | 'error'> {
  const left = passStart + PASS_DEADLINE_MS - monotonicNow();
  if (left <= 0) return Promise.resolve('error');
  let reportCanary: ((answered: boolean) => void) | null = null;
  if (abandoned.count >= MAX_ABANDONED_READS) {
    const canary = plane.canaries.get(kind);
    if (canary)
      return canary.then((answered) =>
        answered && abandoned.count < MAX_ABANDONED_READS
          ? boundedRead(passStart, abandoned, plane, kind, read) // the table is back: an ordinary read
          : ('error' as const),
      );
    // this read is the plane's canary for its kind
    plane.canaries.set(kind, new Promise<boolean>((r) => (reportCanary = r)));
  }
  const report = (answered: boolean) => {
    reportCanary?.(answered);
    reportCanary = null;
  };
  return new Promise<T | 'error'>((resolve) => {
    let forget: (() => void) | null = null;
    const timer = unrefTimer(() => {
      abandoned.count++;
      const generation = abandoned.generation;
      let counted = true;
      const drop = unrefTimer(() => forget?.(), ABANDONED_READ_FORGET_MS);
      forget = () => {
        if (!counted) return;
        counted = false;
        clearTimeout(drop);
        if (abandoned.generation === generation) abandoned.count--; // a success may already have cleared it
      };
      report(false);
      resolve('error');
    }, Math.min(READ_TIMEOUT_MS, left));
    const settle = (v: T | 'error', ok: boolean) => {
      clearTimeout(timer);
      forget?.(); // an abandoned read that finally settled stops counting
      if (ok && abandoned.count > 0) {
        // this kind's table answers: whatever of it is still outstanding is on a connection that will never answer,
        // or answers late
        abandoned.count = 0;
        abandoned.generation++;
      }
      report(ok);
      resolve(v);
    };
    try {
      read().then(
        (v) => settle(v, true),
        () => settle('error', false),
      );
    } catch {
      settle('error', false);
    }
  });
}

type UserRow = Awaited<ReturnType<UserRepo['findById']>>;

/**
 * wiki-v2 #751: a per-pass cache of bounded reads, shared by both planes. A read in flight is shared; a read that
 * answered `'error'` is dropped once it settles, so a later caller (the other plane, with its own budget) asks again.
 */
function cachedRead<V>(
  rows: Map<string, Promise<V | 'error'>>,
  key: string,
  load: () => Promise<V | 'error'>,
): Promise<V | 'error'> {
  let p = rows.get(key);
  if (!p) {
    const q = load();
    rows.set(key, q);
    void q.then((v) => {
      if (v === 'error' && rows.get(key) === q) rows.delete(key);
    });
    p = q;
  }
  return p;
}

/** One user read per pass, shared by both planes. `'error'` = the read failed (unknown, never a deny). */
class UserCache {
  private readonly rows = new Map<string, Promise<UserRow | null | 'error'>>();
  constructor(private readonly repo: UserRepo) {}
  get(
    userId: string,
    workspaceId: string,
    read: BoundedRead,
  ): Promise<UserRow | null | 'error'> {
    return cachedRead(this.rows, userId, () =>
      read('user', () => this.repo.findById(userId, workspaceId)).then((u) =>
        u === 'error' ? u : (u ?? null),
      ),
    );
  }
}

type SessionRows = Awaited<ReturnType<UserSessionRepo['findActiveByUser']>>;

/**
 * wiki-v2 #751: the session fact, shared by both planes: `true` (live), `false` (dead), `'error'` (the read failed:
 * unknown, never a deny). It runs the shared `isSessionLive` rule, answering its `findActiveById(id)` from ONE read
 * per user and workspace per pass: `findActiveByUser`, whose active predicate (not expired, not revoked) is
 * `findActiveById`'s (`session-batch-parity.spec.ts` pins the two queries), restricted to the same user and
 * workspace that `isSessionLive` then checks anyway. So a user's cost is one query however many connections and
 * sessions it holds, and one slow user cannot spend a plane's deadline on its own reads. A failed read is asked
 * again (see `cachedRead`).
 */
class SessionCache {
  private readonly rows = new Map<string, Promise<SessionRows | 'error'>>();
  constructor(
    private readonly repo: Pick<UserSessionRepo, 'findActiveByUser'>,
  ) {}
  async get(
    claims: {
      userId: string;
      workspaceId: string;
      sessionId: string | undefined;
    },
    read: BoundedRead,
  ): Promise<boolean | 'error'> {
    try {
      return await isSessionLive(
        {
          findActiveById: async (id: string) => {
            const rows = await cachedRead(
              this.rows,
              `${claims.userId}\u0000${claims.workspaceId}`,
              () =>
                read('session', () =>
                  this.repo.findActiveByUser(claims.userId, claims.workspaceId),
                ),
            );
            if (rows === 'error') throw new Error('session read failed');
            return rows.find((r) => r.id === id);
          },
        },
        {
          sub: claims.userId,
          workspaceId: claims.workspaceId,
          sessionId: claims.sessionId,
        },
      );
    } catch {
      return 'error';
    }
  }
}

/** #524: one lineage read per page per pass (it does not depend on the user). `null` = the read failed (unknown,
 *  never a deny — the connect path denies on it, see collab-access.decision.ts). */
class LineageCache {
  private readonly rows = new Map<string, Promise<boolean | 'error'>>();
  constructor(private readonly db: KyselyDB) {}
  async get(pageId: string, read: BoundedRead): Promise<boolean | null> {
    const r = await cachedRead(this.rows, pageId, () =>
      read('lineage', async () =>
        lineageRestricted(
          await readPageLineage(this.db, pageId, { includeSelf: true }),
        ),
      ),
    );
    return r === 'error' ? null : r;
  }
}

const checkKey = (
  resourceType: string,
  resourceId: string,
  permission: string,
) => `${resourceType}:${resourceId}:${permission}`;

/** Deduplicated checks for one user, run as chunked `tryCheckBulk` calls. A failed chunk leaves its keys
 *  `null` (unknown) — never `false`. */
class CheckSet {
  private readonly items = new Map<string, AuthzCheckItem>();
  add(resourceType: string, resourceId: string, permissions: string[]): void {
    for (const permission of permissions) {
      this.items.set(checkKey(resourceType, resourceId, permission), {
        permission,
        resourceType,
        resourceId,
      });
    }
  }
  async run(
    authz: HttpAuthzClient,
    userId: string,
  ): Promise<Map<string, boolean | null>> {
    const out = new Map<string, boolean | null>();
    const entries = [...this.items.entries()];
    for (let i = 0; i < entries.length; i += CHECK_CHUNK) {
      const chunk = entries.slice(i, i + CHECK_CHUNK);
      const res = await authz.tryCheckBulk(
        { provider: 'docmost', externalId: userId },
        chunk.map(([, item]) => item),
      );
      chunk.forEach(([key], j) => out.set(key, res ? res[j] : null));
    }
    return out;
  }
}

function spacePerms(
  results: Map<string, boolean | null> | null,
  spaceId: string,
): SpacePermissions | null {
  if (!results) return null;
  const administer = results.get(checkKey('space', spaceId, 'administer'));
  const edit = results.get(checkKey('space', spaceId, 'edit'));
  const view = results.get(checkKey('space', spaceId, 'view'));
  if (administer == null || edit == null || view == null) return null;
  return { administer, edit, view };
}

function pagePermsOf(
  results: Map<string, boolean | null> | null,
  pageId: string,
): PagePermissions | null {
  if (!results) return null;
  const view = results.get(checkKey('page', pageId, 'view'));
  const edit = results.get(checkKey('page', pageId, 'edit'));
  const locked = results.get(checkKey('page', pageId, 'locked'));
  if (view == null || edit == null || locked == null) return null;
  return { view, edit, locked };
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const list = m.get(k);
    if (list) list.push(it);
    else m.set(k, [it]);
  }
  return m;
}

async function forEachLimited<T>(
  items: T[],
  limit: number,
  fn: (t: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}
