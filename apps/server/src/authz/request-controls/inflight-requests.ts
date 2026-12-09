import { Logger } from '@nestjs/common';
import type { FastifyInstance, FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify';

/**
 * CCC request control — NOT upstream Docmost code.
 *
 * Visibility, not enforcement, for an HTTP handler that never settles. A request is counted from Fastify's `onRequest`
 * until its HANDLER settles: `onSend`, which fires when the handler sends, returns or throws, and still fires after the
 * client has gone. `onResponse` also ends it (idempotent backstop). A client disconnect (`onRequestAbort`) only MARKS
 * the entry and keeps it counted, because a handler that hangs after its client left is exactly the case to report.
 * A response body still streaming after `onSend` is no longer the handler's, so a slow download never counts.
 *
 * Every `HTTP_INFLIGHT_CHECK_MS` a check logs, at warn and only while the oldest request is older than
 * `HTTP_INFLIGHT_STALE_AFTER_MS`:
 *   HTTP_INFLIGHT_STALE {"count":<all in flight>,"oldestAgeMs":<age>,"oldestRoute":"<METHOD route pattern>",
 *                        "aborted":<the oldest's client left>,"abortedCount":<in flight with the client gone>}
 * The same token and fields as the platform's tracker. The route is Fastify's pattern (`/api/files/:fileId/:fileName`),
 * never the URL, so no id, name or query reaches the log.
 *
 * Nothing is cut: a server-wide handler timeout would end long legitimate responses (streamed exports and downloads,
 * slow uploads) and leaves the stuck handler running anyway. Upgraded WebSocket connections never enter Fastify's
 * request lifecycle, so they are not counted. Cost per request is O(1); the Map keeps insertion order, so the oldest
 * request is its first entry. Clock: monotonic (`performance.now()`). The check's timer is unref'd and stopped on close.
 */
export const HTTP_INFLIGHT_STALE_LOG = 'HTTP_INFLIGHT_STALE';
export const HTTP_INFLIGHT_CHECK_MS = 60_000;
/** Above the 900 s request-receipt bound (`DOCMOST_REQUEST_TIMEOUT_MS`) plus a long handler. */
export const HTTP_INFLIGHT_STALE_AFTER_MS = 20 * 60_000;

export interface StaleInflight {
  count: number;
  oldestAgeMs: number;
  oldestRoute: string;
  /** The oldest request's client has gone while its handler has not settled. */
  aborted: boolean;
  /** How many of the `count` tracked requests are in that state. */
  abortedCount: number;
}

interface Entry {
  at: number;
  route: string;
  aborted: boolean;
}

export class InflightRequests {
  private readonly started = new Map<object, Entry>();
  private abortedCount = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  begin(key: object, route: string): void {
    this.started.set(key, { at: this.now(), route, aborted: false });
  }

  /** The client is gone. The entry STAYS until the handler settles; a settled or untracked request is a no-op. */
  abort(key: object): void {
    const e = this.started.get(key);
    if (e && !e.aborted) {
      e.aborted = true;
      this.abortedCount += 1;
    }
  }

  /** The handler settled. Idempotent: `onSend` and `onResponse` both end the same request. */
  end(key: object): void {
    const e = this.started.get(key);
    if (!e) return;
    if (e.aborted) this.abortedCount -= 1;
    this.started.delete(key);
  }

  get size(): number {
    return this.started.size;
  }

  /** The summary while the oldest request is older than `thresholdMs`, or null. */
  stale(thresholdMs: number): StaleInflight | null {
    const oldest = this.started.values().next();
    if (oldest.done) return null;
    const oldestAgeMs = Math.round(this.now() - oldest.value.at);
    if (oldestAgeMs <= thresholdMs) return null;
    return {
      count: this.started.size,
      oldestAgeMs,
      oldestRoute: oldest.value.route,
      aborted: oldest.value.aborted,
      abortedCount: this.abortedCount,
    };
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

  instance.addHook('onRequest', (request: FastifyRequest, _reply: FastifyReply, done: HookHandlerDoneFunction) => {
    tracker.begin(request.raw, `${request.method} ${request.routeOptions?.url ?? '(no route)'}`);
    done();
  });
  // The handler settled (sent, returned or threw), even when the client is long gone. Passes the payload through.
  instance.addHook(
    'onSend',
    (request: FastifyRequest, _reply: FastifyReply, payload: unknown, done: (err: null, p: unknown) => void) => {
      tracker.end(request.raw);
      done(null, payload);
    },
  );
  instance.addHook('onResponse', (request: FastifyRequest, _reply: FastifyReply, done: HookHandlerDoneFunction) => {
    tracker.end(request.raw);
    done();
  });
  // The client left. Mark, never remove: the handler may still be hung.
  instance.addHook('onRequestAbort', (request: FastifyRequest, done: HookHandlerDoneFunction) => {
    tracker.abort(request.raw);
    done();
  });

  const run = (): void => {
    const stale = tracker.stale(staleAfterMs);
    if (!stale) return;
    logger.warn(`${HTTP_INFLIGHT_STALE_LOG} ${JSON.stringify(stale)}`);
  };
  const timer = setInterval(run, opts.checkMs ?? HTTP_INFLIGHT_CHECK_MS);
  timer.unref();
  instance.addHook('onClose', (_instance: FastifyInstance, done: HookHandlerDoneFunction) => {
    clearInterval(timer);
    done();
  });
  return { tracker, run };
}
