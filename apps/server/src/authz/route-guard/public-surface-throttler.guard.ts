import { AsyncResource } from 'node:async_hooks';
import { ExecutionContext, Inject, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerStorage,
  ThrottlerException,
  ThrottlerGuard,
  ThrottlerRequest,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { isPublicRoute } from './route-classification';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { FailureEpisodeLog } from '../redis/failure-episode-log';

/**
 * CCC authorization integration — NOT upstream Docmost code (GitHub #29).
 *
 * A per-IP rate limiter for the ENTIRE unauthenticated public surface (the anonymous public-content
 * discovery list plus the public share/search/workspace-bootstrap read routes). It is registered ONCE as
 * a global `APP_GUARD` (app.module.ts, seam #4) and covers every current and future anonymously-reachable
 * HTTP route without touching a single controller.
 *
 * Design (uses only supported `@nestjs/throttler` APIs — object-form ctor + `skipIf` + `@InjectThrottlerStorage`):
 *   - It carries its OWN isolated options — a single `default` throttler — so it NEITHER reads NOR affects
 *     the shared `throttle.module.ts` named throttlers (`auth`, `ai-chat`) or `auth.controller`. Named
 *     `default` so the stock un-suffixed `Retry-After` / `X-RateLimit-*` headers are emitted.
 *   - Scoping is the documented per-throttler `skipIf` predicate: it applies ONLY to anonymously-reachable
 *     HTTP routes (`isPublicRoute` = `@Public()` OR `@PlatformPublic()`, the SAME predicate the route
 *     classifier uses — so the two can't drift) and is a no-op for authenticated / collab / WebSocket
 *     traffic. Legitimate signed-in traffic is never throttled by this guard.
 *   - Keying (`getTracker`, #810): the client address the platform's trusted-proxy walk resolves
 *     (`authz/collab-ingress/client-address.ts`, fed the platform's list by the process's one `CollabClientTrust`,
 *     the same key as the collab pre-auth share). `X-Real-IP` is honest only on the nginx path (the front door
 *     OVERWRITES it); the ALB is publicly reachable and passes a client's own `X-Real-IP` through untouched, so a
 *     direct caller could rotate it per request for a fresh bucket, or name a proxied victim's address to spend the
 *     victim's bucket. The walk cannot be forged on either path (a client-written X-Forwarded-For entry always sits
 *     left of the one the ALB appends). An upgrade-style request it cannot key (two X-Forwarded-For lines, a non-IP
 *     address) shares ONE bucket. While the trust is unknown (the platform not answering yet, an older platform,
 *     native mode) it falls back to `X-Real-IP`, else `req.ip` (the socket peer while the trust is unknown,
 *     `authz/trusted-ip/`).
 *   - Availability (`handleRequest`): the limiter reuses the shared Redis storage, which makes the whole
 *     public surface depend on Redis. So it FAILS OPEN — a throttle-storage error or timeout admits the request
 *     (a warning on entering that state and a recovery line counting the requests it admitted, at most one line per
 *     10 s), rather than 500-ing (or hanging) the anonymous read surface, which does not otherwise depend on Redis.
 *     A genuine over-limit `ThrottlerException` (429) still propagates.
 *
 * Defense-in-depth: the WAF `X-Real-IP` rate rule (unspoofable, coarse) is the hard edge backstop; this
 * app-layer limit is the per-endpoint, Redis-distributed layer #29 asked for.
 *
 * Tunable via env: `PUBLIC_RATE_LIMIT_MAX` (default 60) and `PUBLIC_RATE_LIMIT_TTL_MS` (default 60000) —
 * i.e. 60 requests / 60s per client IP per public route. Non-positive / non-integer values fall back to the
 * default (a negative limit would otherwise 429 the whole surface); the effective values are logged at boot.
 */

// Bound the wait on the throttle-storage round-trip. The storage's client rejects a command after 1 s and refuses
// one at once while disconnected (authz/redis/throttle-storage.ts); this race keeps the fail-open path at 1 s even
// if a storage call never settles.
const STORAGE_TIMEOUT_MS = 1000;
/** The one bucket every request the trusted-proxy walk cannot key shares (no honest client sends one, #810). */
export const UNKEYABLE_TRACKER = 'unkeyable';
/** At most one `PUBLIC_RATE_LIMITED` line per window, per process. */
const RATE_LIMITED_LOG_INTERVAL_MS = 60_000;

/**
 * A logger whose lines are written in the async context it was created in, not the caller's. Created at boot, its lines
 * carry no request: the per-request logger would attach the refused client's own headers to them.
 */
function outOfRequestLogger(logger: Logger): Pick<Logger, 'warn' | 'log'> {
  return {
    warn: AsyncResource.bind((message: string) => logger.warn(message)),
    log: AsyncResource.bind((message: string) => logger.log(message)),
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * True iff this is an HTTP request to an anonymously-reachable route (`@Public()` or `@PlatformPublic()`).
 * The guard throttles ONLY these; everything else (authenticated HTTP, WebSocket/RPC contexts) is skipped.
 * Exported for direct unit testing.
 */
export function isPublicHttpRoute(
  reflector: Reflector,
  context: ExecutionContext,
): boolean {
  if (context.getType() !== 'http') return false;
  return isPublicRoute(reflector, [context.getHandler(), context.getClass()]);
}

@Injectable()
export class PublicSurfaceThrottlerGuard extends ThrottlerGuard {
  // Field initializers run in the constructor, once at boot, so this logger is bound outside every request.
  private readonly log = outOfRequestLogger(new Logger(PublicSurfaceThrottlerGuard.name));
  private readonly failOpen = new FailureEpisodeLog(this.log, {
    // The leading token is a stable contract for log-based alerting; the recovery line must not carry it.
    failing: (detail) =>
      `PUBLIC_RATE_LIMIT_FAIL_OPEN @Public rate limiter failing OPEN (throttle storage unavailable): ${detail}`,
    recovered: (n, s) => `@Public rate limiter recovered (${n} request(s) admitted unthrottled over ${s}s)`,
  });
  // Refusals (429s) not yet reported; those after the last line are reported by the next one, with the span they cover.
  private refused = 0;
  private refusedUnkeyable = 0;
  private firstPendingAt = Number.NEGATIVE_INFINITY;
  private lastRateLimitedLogAt = -Infinity;

  constructor(
    // Both params are explicitly self-declared: subclassing ThrottlerGuard (whose base ctor carries
    // @InjectThrottlerOptions()/@InjectThrottlerStorage() param decorators) with a custom constructor
    // would otherwise let the base's inherited param metadata shift injection by index. Declaring the
    // full dependency array here makes resolution unambiguous.
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    @Inject(Reflector) reflector: Reflector,
    // #1279: the process's one client trust (EdgeTrustModule). Required: a graph without it fails to boot instead
    // of silently keying on the forgeable X-Real-IP (collab-ingress/socket-bounds.module.spec.ts).
    @Inject(CollabClientTrust) private readonly clientTrust: CollabClientTrust,
  ) {
    // Read at construction (once, at boot for the APP_GUARD singleton) so ops can tune without a code
    // change and tests can pin a small limit before the app boots.
    const ttl = parsePositiveInt(process.env.PUBLIC_RATE_LIMIT_TTL_MS, 60_000);
    const limit = parsePositiveInt(process.env.PUBLIC_RATE_LIMIT_MAX, 60);
    super(
      {
        throttlers: [
          {
            name: 'default',
            ttl,
            limit,
            skipIf: (context: ExecutionContext) =>
              !isPublicHttpRoute(reflector, context),
          },
        ],
        errorMessage: 'Too many requests',
      },
      storage,
      reflector,
    );
    this.log.log(
      `@Public surface rate limit: ${limit} req / ${ttl}ms per client IP (the trusted-proxy walk once the platform serves its list; X-Real-IP until then)`,
    );
  }

  /**
   * While the trust is unknown, `req.ip` is the socket peer (the proxy), so before the first trust fetch ALB callers
   * without X-Real-IP share one bucket per route (#1277); per-client keys come only from `CollabClientTrust.keyFor`.
   */
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const client = this.clientTrust.keyFor(req?.raw ?? req);
    if (client) return client.status === 'keyed' ? client.key : UNKEYABLE_TRACKER;
    const raw = req?.headers?.['x-real-ip'];
    const header = Array.isArray(raw) ? raw[0] : raw;
    const realIp =
      typeof header === 'string' ? header.split(',')[0]?.trim() : undefined;
    return realIp || req.ip;
  }

  /**
   * Fail OPEN on a storage error/timeout (see the class doc); a genuine 429 still propagates. The WAF X-Real-IP rate
   * rule remains the hard backstop while the app limiter is degraded.
   */
  protected async handleRequest(
    requestProps: ThrottlerRequest,
  ): Promise<boolean> {
    try {
      const allowed = await this.withStorageTimeout(super.handleRequest(requestProps));
      this.failOpen.answered();
      return allowed;
    } catch (err) {
      if (err instanceof ThrottlerException) {
        this.failOpen.answered();
        await this.noteRefusal(requestProps.context);
        throw err; // real over-limit 429 — propagate
      }
      this.failOpen.failed((err as { cause?: unknown })?.cause ?? err);
      return true;
    }
  }

  /**
   * Count a 429 and report the counts at most once per window; `span_s` is the time from the first refusal the line
   * counts to this one. Never logs the tracker (a client address), and the line carries no request (`outOfRequestLogger`).
   */
  private async noteRefusal(context: ExecutionContext): Promise<void> {
    let unkeyable = false;
    try {
      unkeyable = (await this.getTracker(this.getRequestResponse(context).req)) === UNKEYABLE_TRACKER;
    } catch {
      // counted as keyed: the 429 stands either way
    }
    const now = performance.now();
    if (this.refused === 0) this.firstPendingAt = now;
    this.refused += 1;
    if (unkeyable) this.refusedUnkeyable += 1;
    if (now - this.lastRateLimitedLogAt < RATE_LIMITED_LOG_INTERVAL_MS) return;
    this.lastRateLimitedLogAt = now;
    const spanS = Math.round((now - this.firstPendingAt) / 1000);
    this.log.warn(`PUBLIC_RATE_LIMITED refused=${this.refused} unkeyable=${this.refusedUnkeyable} span_s=${spanS}`);
    this.refused = 0;
    this.refusedUnkeyable = 0;
  }

  private async withStorageTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('throttle storage timeout')),
        STORAGE_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
