/**
 * CCC collab integration — NOT upstream Docmost code (wiki-v2 #999, ADR 0057).
 *
 * RedisSync's document lease (`collabLock:<document>`), made single-writer. Upstream renewed it with an unconditional
 * `SET` and released it with an unconditional `DEL`, loaded a proxied document without claiming it, and never noticed a
 * lost lease, so two nodes could both serve one live document: on every deploy overlap (the unload/proxy race, W1),
 * after a stall past the TTL, a Redis failover or a partition. The #999 table sequencer pads only while this node
 * verifiably holds the lease, so the lease must be one:
 *   1. `CLAIM_OR_RENEW_LUA` sets an absent key (a Redis restart recreates it, as before) or extends our own, and
 *      answers 0 for another owner's. It runs at every load (0 refuses the load: the client retries and is routed to
 *      the owner) and on every renewal tick (0 is a lost lease). At load the claim runs last (RedisSync is the last
 *      extension), after the row was read: a refusal comes before anything is served, not before the read.
 *   2. `RELEASE_IF_OWNER_LUA` deletes the key only while it is ours.
 *   3. A local deadline on the monotonic clock: `holds()` is true only until the last confirmed claim's SEND time plus
 *      the TTL minus LEASE_MARGIN_MS, so a stalled event loop or a slow reply never stretches it.
 *   4. A lost lease is logged (COLLAB_LEASE_LOST) and closes every connection of the document 1013 (each tick while it
 *      stays lost), so its editors reconnect through the real owner and the split ends. The ticks keep claiming: once
 *      the other owner lets the key go, the copy still resident here (its store failing, or no other node left to take
 *      the page) holds it again and serves the page. That re-claim is the recovery path, kept on purpose (#1020).
 *      One renewal is in flight at a time, so a Redis that does not answer queues no burst of claims.
 *   5. The value carries the protocol (`v2:<serverId>`). A plain value is a pre-#999 owner (COLLAB_LEASE_FOREIGN_V1):
 *      still the owner to route to (it subscribes to `<prefix>Msg:<value>`), never a lease we hold.
 *   6. A refused claim (another owner, Redis did not answer, or an answer the script never gives) is logged
 *      COLLAB_LEASE_REFUSED with its reason (`other_owner` | `redis_unavailable` | `unexpected_reply`), at most once a
 *      minute per document and reason; a window's summary names its reason (#1020, wiki-v2 #1092).
 * The RedisSync routing (`redis-sync.extension.ts`, UPSTREAM_MODIFICATIONS.md) calls into this class; the rule lives here.
 */
import { Logger } from '@nestjs/common';
import { COLLAB_LOAD_TRY_LATER_REASON, pageCompactingRefusal } from './collab-reasons';
import { RateLimitedWarn, type SocketLimitLogger } from './socket-limit-log';
import { COLLAB_TRY_LATER_CODE, TRY_LATER_REASON } from './update-guard';

export const COLLAB_LEASE_LOST_TOKEN = 'COLLAB_LEASE_LOST';
export const COLLAB_LEASE_FOREIGN_V1_TOKEN = 'COLLAB_LEASE_FOREIGN_V1';
export const COLLAB_LEASE_REFUSED_TOKEN = 'COLLAB_LEASE_REFUSED';

/** The lease value's protocol prefix. A value without it was written by a pre-#999 node. */
export const LEASE_VALUE_PREFIX = 'v2:';
/** `holds()` ends this long before the key could expire, so a reply in flight never makes two holders. */
export const LEASE_MARGIN_MS = 2_000;

/** KEYS[1] the lease, ARGV[1] our value, ARGV[2] the TTL in ms. 1: we hold it now; 0: another owner does. */
export const CLAIM_OR_RENEW_LUA = `local v = redis.call('GET', KEYS[1])
if not v then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
if v == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0`;

/** KEYS[1] the lease, ARGV[1] our value. Deletes the key only while it holds our value (1), else 0. */
export const RELEASE_IF_OWNER_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export const leaseValue = (serverId: string): string => `${LEASE_VALUE_PREFIX}${serverId}`;

/** The owner a lease value names, or null for none; `v1` for a pre-#999 node's plain value. */
export function parseLeaseOwner(value: unknown): { serverId: string; v1: boolean } | null {
  if (typeof value !== 'string' || value === '') return null;
  return value.startsWith(LEASE_VALUE_PREFIX)
    ? { serverId: value.slice(LEASE_VALUE_PREFIX.length), v1: false }
    : { serverId: value, v1: true };
}

/** A load refused because another node holds the lease: a socket's tries later (and is routed anew), the API's is a 503. */
export function leaseLoadRefusal(requestHeaders: unknown): { readonly reason: string } {
  const h = requestHeaders as ({ has?: (n: string) => boolean } & Record<string, unknown>) | undefined;
  const socket = !!h && (typeof h.has === 'function' ? h.has('sec-websocket-key') : h['sec-websocket-key'] !== undefined);
  return socket ? Object.freeze({ reason: COLLAB_LOAD_TRY_LATER_REASON }) : pageCompactingRefusal();
}

type ClosableSocket = { close(code: number, reason: string): void };

/**
 * Close every connection of a document 1013 (try later): local sockets, and proxied ones (the close is relayed to their
 * origin). A proxied socket's close only tells the origin, so its connection here is ended too (`handleClose`, as
 * RedisSync's own `closeProxy` does); otherwise it would keep the lost copy resident until Hocuspocus's idle reap.
 */
export function closeDocumentConnections(
  document: { getConnections(): Array<{ webSocket?: ClosableSocket }> } | undefined,
  proxies: Iterable<{ socket: unknown; clientConnection: { handleClose(event: { code: number; reason: string }): void } }> = [],
): void {
  const connections = document?.getConnections() ?? [];
  const sockets = new Set<unknown>(connections.map((c) => c.webSocket));
  const proxied = [...proxies].filter((p) => sockets.has(p.socket));
  for (const connection of connections) {
    try {
      connection.webSocket?.close(COLLAB_TRY_LATER_CODE, TRY_LATER_REASON);
    } catch {
      // already closing
    }
  }
  for (const { clientConnection } of proxied) {
    try {
      clientConnection.handleClose({ code: COLLAB_TRY_LATER_CODE, reason: TRY_LATER_REASON });
    } catch {
      // already closed
    }
  }
}

export interface LeaseRedis {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

type Lease = { until: number; lost: boolean; pinned: boolean; inFlight: boolean; timer: ReturnType<typeof setInterval> | null };

export interface CollabLeasesOptions {
  redis: LeaseRedis;
  serverId: string;
  ttlMs: number;
  keyOf: (documentName: string) => string;
  /** Is the document loaded or loading on this node? A lease of neither is released at its next tick. */
  resident: (documentName: string) => boolean;
  /** Called on every renewal that finds another owner (the first one logs COLLAB_LEASE_LOST). */
  onLost: (documentName: string) => void;
  now?: () => number;
  logger?: SocketLimitLogger;
}

export class CollabLeases {
  private readonly leases = new Map<string, Lease>();
  private readonly value: string;
  private readonly now: () => number;
  private readonly logger: SocketLimitLogger;
  private readonly foreignLog: RateLimitedWarn<string>;
  /** Keyed by document AND reason (`refusalKey`), so a window's summary names the reason it held back. */
  private readonly refusedLog: RateLimitedWarn<string>;

  constructor(private readonly opts: CollabLeasesOptions) {
    this.value = leaseValue(opts.serverId);
    this.now = opts.now ?? (() => performance.now());
    this.logger = opts.logger ?? new Logger('CollabLease');
    this.foreignLog = new RateLimitedWarn({
      logger: this.logger,
      perKey: 1,
      summary: (of, count) => `${COLLAB_LEASE_FOREIGN_V1_TOKEN} ${JSON.stringify({ documentName: of, suppressed: count })}`,
    });
    this.refusedLog = new RateLimitedWarn({
      logger: this.logger,
      perKey: 1,
      summary: (key, count) => {
        const [documentName, reason] = JSON.parse(key) as [string, ClaimRefusal];
        return `${COLLAB_LEASE_REFUSED_TOKEN} ${JSON.stringify({ documentName, reason, suppressed: count })}`;
      },
    });
  }

  /** Does this node hold the document's lease now (confirmed, unexpired, not lost)? */
  holds(documentName: string): boolean {
    const lease = this.leases.get(documentName);
    return !!lease && !lease.lost && this.now() < lease.until;
  }

  /** Did the last renewal find another owner? */
  lost(documentName: string): boolean {
    return this.leases.get(documentName)?.lost === true;
  }

  /** The owner a routing read returned (logging a pre-#999 one), or null. */
  ownerOf(documentName: string, value: unknown): string | null {
    const owner = parseLeaseOwner(value);
    if (owner?.v1) {
      this.foreignLog.warn(documentName, () => `${COLLAB_LEASE_FOREIGN_V1_TOKEN} ${JSON.stringify({ documentName, owner: owner.serverId })}`);
    }
    return owner?.serverId ?? null;
  }

  /**
   * Claim the lease for a new lifetime of the document (a load, or `lockDocument`) and keep renewing it. False when
   * another node holds it or Redis did not answer: the caller refuses the load.
   */
  async acquire(documentName: string, pinned = false): Promise<boolean> {
    const previous = this.leases.get(documentName);
    if (previous?.timer) clearInterval(previous.timer);
    const lease: Lease = {
      until: Number.NEGATIVE_INFINITY,
      lost: false,
      pinned: pinned || !!previous?.pinned,
      inFlight: false,
      timer: null,
    };
    this.leases.set(documentName, lease);
    const answer = await this.claimOrRenew(documentName, lease);
    const held = answer === 1;
    if (this.leases.get(documentName) !== lease) return held; // a newer lifetime took over meanwhile
    if (!held) {
      this.leases.delete(documentName);
      const reason: ClaimRefusal = answer === 0 ? 'other_owner' : answer;
      this.refusedLog.warn(JSON.stringify([documentName, reason]), () =>
        `${COLLAB_LEASE_REFUSED_TOKEN} ${JSON.stringify({ documentName, reason })}`,
      );
      return false;
    }
    lease.timer = setInterval(() => void this.renew(documentName, lease), this.opts.ttlMs / 2);
    return true;
  }

  /** Stop renewing and delete the key if it is still ours. */
  async release(documentName: string): Promise<number> {
    const lease = this.leases.get(documentName);
    if (lease?.timer) clearInterval(lease.timer);
    this.leases.delete(documentName);
    try {
      return Number(await this.opts.redis.eval(RELEASE_IF_OWNER_LUA, 1, this.opts.keyOf(documentName), this.value)) || 0;
    } catch {
      return 0;
    }
  }

  /** Stop every renewal (the node is shutting down; its keys expire on their own). */
  stopAll(): void {
    for (const lease of this.leases.values()) if (lease.timer) clearInterval(lease.timer);
    this.leases.clear();
  }

  private async renew(documentName: string, lease: Lease): Promise<void> {
    if (this.leases.get(documentName) !== lease) return;
    if (!lease.pinned && !this.opts.resident(documentName)) {
      await this.release(documentName); // a load that failed after its claim: nothing to keep
      return;
    }
    if (lease.inFlight) return; // the last renewal has not been answered: send no second one behind it
    lease.inFlight = true;
    let answer: ClaimAnswer;
    try {
      answer = await this.claimOrRenew(documentName, lease);
    } finally {
      lease.inFlight = false;
    }
    if (answer !== 0 || this.leases.get(documentName) !== lease) return; // held, or unknown (it lapses at its deadline)
    if (!lease.lost) {
      this.logger.warn(`${COLLAB_LEASE_LOST_TOKEN} ${JSON.stringify({ documentName, serverId: this.opts.serverId })}`);
    }
    lease.lost = true;
    lease.until = Number.NEGATIVE_INFINITY;
    this.opts.onLost(documentName);
  }

  /**
   * 1 held (the deadline moved from the send time), 0 another owner; unknown is `redis_unavailable` (no answer) or
   * `unexpected_reply` (an answer the script never gives), which the log keeps apart.
   */
  private async claimOrRenew(documentName: string, lease: Lease): Promise<ClaimAnswer> {
    const sentAt = this.now();
    let answer: unknown;
    try {
      answer = await this.opts.redis.eval(CLAIM_OR_RENEW_LUA, 1, this.opts.keyOf(documentName), this.value, String(this.opts.ttlMs));
    } catch {
      return 'redis_unavailable';
    }
    if (Number(answer) === 1) {
      if (this.leases.get(documentName) === lease) {
        lease.lost = false; // a lost lifetime holds again once the key was free (the recovery path, header item 4)
        lease.until = Math.max(lease.until, sentAt + this.opts.ttlMs - LEASE_MARGIN_MS);
      }
      return 1;
    }
    return answer === 0 || answer === '0' ? 0 : 'unexpected_reply';
  }
}

/** Why a claim did not hold: the `reason` of a COLLAB_LEASE_REFUSED line. */
type ClaimRefusal = 'other_owner' | 'redis_unavailable' | 'unexpected_reply';
type ClaimAnswer = 0 | 1 | Exclude<ClaimRefusal, 'other_owner'>;
