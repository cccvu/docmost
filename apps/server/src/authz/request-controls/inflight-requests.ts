import { Logger } from '@nestjs/common';
import type { FastifyInstance, FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify';

/**
 * CCC request control — NOT upstream Docmost code.
 *
 * Visibility, not enforcement, for an HTTP handler that never settles. Every request is counted from Fastify's
 * `onRequest` until its response closes (`onResponse`, `onRequestAbort`, and the raw response's `'close'`, which also
 * covers a client that went away mid-response). Every `HTTP_INFLIGHT_CHECK_MS` a check logs
 *   HTTP_INFLIGHT_STALE count=<older than the threshold> oldestMs=<age> oldestRoute=<METHOD route pattern> inflight=<all>
 * at warn, only when some request is older than `HTTP_INFLIGHT_STALE_AFTER_MS`. The route is Fastify's pattern
 * (`/api/files/:fileId/:fileName`), never the URL, so no id, name or query reaches the log.
 *
 * Nothing is cut: a server-wide handler timeout would end long legitimate responses (streamed exports and downloads,
 * slow uploads) and leaves the stuck handler running anyway. Upgraded WebSocket connections never enter Fastify's
 * request lifecycle, so they are not counted. Clock: monotonic (`performance.now()`). The check's timer is unref'd and
 * stopped on close.
 */
export const HTTP_INFLIGHT_CHECK_MS = 60_000;
/** Above the 900 s request-receipt bound (`DOCMOST_REQUEST_TIMEOUT_MS`) plus a long handler and a slow download. */
export const HTTP_INFLIGHT_STALE_AFTER_MS = 20 * 60_000;

export interface StaleInflight {
  count: number;
  oldestMs: number;
  oldestRoute: string;
}

export class InflightRequests {
  private readonly started = new Map<object, { at: number; route: string }>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  begin(key: object, route: string): void {
    this.started.set(key, { at: this.now(), route });
  }

  end(key: object): void {
    this.started.delete(key);
  }

  get size(): number {
    return this.started.size;
  }

  /** The requests older than `thresholdMs`, or null when there are none. */
  stale(thresholdMs: number): StaleInflight | null {
    const now = this.now();
    let count = 0;
    let oldest: { at: number; route: string } | undefined;
    for (const entry of this.started.values()) {
      if (now - entry.at <= thresholdMs) continue;
      count += 1;
      if (!oldest || entry.at < oldest.at) oldest = entry;
    }
    return oldest ? { count, oldestMs: Math.round(now - oldest.at), oldestRoute: oldest.route } : null;
  }
}

export interface InflightCheck {
  tracker: InflightRequests;
  /** One check now (the timer runs it every `HTTP_INFLIGHT_CHECK_MS`). */
  run(): void;
}

/** Adds the hooks and the periodic check to `instance` (call before `listen()`). */
export function installInflightTracking(
  instance: FastifyInstance,
  opts: { staleAfterMs?: number; checkMs?: number; logger?: Logger } = {},
): InflightCheck {
  const tracker = new InflightRequests();
  const staleAfterMs = opts.staleAfterMs ?? HTTP_INFLIGHT_STALE_AFTER_MS;
  const logger = opts.logger ?? new Logger('InflightRequests');

  instance.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done: HookHandlerDoneFunction) => {
    const key = request.raw;
    tracker.begin(key, `${request.method} ${request.routeOptions?.url ?? '(no route)'}`);
    reply.raw.once('close', () => tracker.end(key));
    done();
  });
  instance.addHook('onResponse', (request: FastifyRequest, _reply: FastifyReply, done: HookHandlerDoneFunction) => {
    tracker.end(request.raw);
    done();
  });
  instance.addHook('onRequestAbort', (request: FastifyRequest, done: HookHandlerDoneFunction) => {
    tracker.end(request.raw);
    done();
  });

  const run = (): void => {
    const stale = tracker.stale(staleAfterMs);
    if (!stale) return;
    logger.warn(
      `HTTP_INFLIGHT_STALE count=${stale.count} oldestMs=${stale.oldestMs} oldestRoute=${stale.oldestRoute} inflight=${tracker.size}`,
    );
  };
  const timer = setInterval(run, opts.checkMs ?? HTTP_INFLIGHT_CHECK_MS);
  timer.unref();
  instance.addHook('onClose', (_instance: FastifyInstance, done: HookHandlerDoneFunction) => {
    clearInterval(timer);
    done();
  });
  return { tracker, run };
}
