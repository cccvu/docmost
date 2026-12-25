/**
 * CCC fork integration — NOT upstream Docmost code (wiki-v2 #1285).
 *
 * The throttler storage's failure bounds: a Redis outage answers the throttled request 503 within about a second
 * (the fork's RetryAfterFilter adds `Retry-After`), never a hang, a 500 or an unbounded backlog of commands.
 */
import { Logger, ServiceUnavailableException, type OnApplicationShutdown } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import type { Redis, RedisOptions } from 'ioredis';
import { describeRedisError, REDIS_ERROR_LOG_INTERVAL_MS } from './redis-client-hardening';

/**
 * Spread into the throttler's ioredis options, before `REDIS_CLIENT_HARDENING`. The offline queue is off from
 * construction: the storage sends nothing at boot, and queueing until the first connect would grow without limit
 * while Redis is down. A command rejects after 1 s; a socket silent for 4 s after a write is torn down; a command in
 * flight when the connection dropped is never resent (its caller already got the 503).
 */
export const THROTTLE_REDIS_BOUNDS = {
  enableOfflineQueue: false,
  commandTimeout: 1000,
  socketTimeout: 4000,
  autoResendUnfulfilledCommands: false,
} as const satisfies RedisOptions;

/**
 * A timed-out command stays in ioredis's `commandQueue` until its reply arrives, so a slow but live Redis would let
 * the queue grow without limit. Within {@link THROTTLE_CAP_WINDOW_MS} of a failed command, a hit that finds this many
 * commands in flight is refused at once, writing nothing. Outside that window there is no cap: a healthy Redis answers
 * a burst in turn, so a burst alone is never refused (nor admitted unthrottled by the `@Public` guard).
 */
export const THROTTLE_MAX_IN_FLIGHT = 256;
/** How long after a failed command the in-flight cap applies; a refusal by the cap does not extend it. */
export const THROTTLE_CAP_WINDOW_MS = 5000;

type StorageLog = Pick<Logger, 'warn' | 'log'>;

/**
 * The failure log of one throttle-storage caller: a line when its state changes (failing / answering), at most one
 * line per interval. A change inside the interval is written when the interval ends, if it still holds, so a Redis
 * that flaps never writes a line per hit and the last line always tells the current state. The recovery line counts
 * the failures since the previous recovery line.
 */
export class FailureEpisodeLog {
  private failing = false;
  private loggedFailing = false;
  private lastLineAt = Number.NEGATIVE_INFINITY;
  private failures = 0;
  private firstFailureAt = 0;
  private detail = '';
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly logger: StorageLog,
    private readonly lines: {
      failing: (detail: string) => string;
      recovered: (failures: number, seconds: number) => string;
    },
    private readonly intervalMs = REDIS_ERROR_LOG_INTERVAL_MS,
  ) {}

  failed(cause: unknown): void {
    if (this.failures === 0) this.firstFailureAt = performance.now();
    this.failures += 1;
    if (!this.failing) {
      this.failing = true;
      this.detail = describeRedisError(cause);
    }
    this.sync();
  }

  answered(): void {
    if (!this.failing) return;
    this.failing = false;
    this.sync();
  }

  private sync(): void {
    if (this.failing === this.loggedFailing || this.timer) return;
    const wait = this.lastLineAt + this.intervalMs - performance.now();
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.sync();
      }, wait);
      this.timer.unref?.();
      return;
    }
    this.lastLineAt = performance.now();
    this.loggedFailing = this.failing;
    if (this.failing) {
      this.logger.warn(this.lines.failing(this.detail));
      return;
    }
    const seconds = Math.round((this.lastLineAt - this.firstFailureAt) / 100) / 10;
    this.logger.log(this.lines.recovered(this.failures, seconds));
    this.failures = 0;
  }
}

function throttleUnavailable(cause: unknown): ServiceUnavailableException {
  // Generic body: ioredis errors carry host:port, so the cause stays off the response.
  return new ServiceUnavailableException('Rate limiting is temporarily unavailable; retry later.', { cause });
}

class BoundedThrottlerStorage extends ThrottlerStorageRedisService implements OnApplicationShutdown {
  private readonly failures: FailureEpisodeLog;
  private lastCommandFailureAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly client: Redis,
    logger: StorageLog,
    logIntervalMs: number,
  ) {
    super(client);
    this.failures = new FailureEpisodeLog(
      logger,
      {
        failing: (detail) => `throttle storage unavailable: ${detail}`,
        recovered: (n, s) => `throttle storage recovered (${n} failed hit(s) over ${s}s)`,
      },
      logIntervalMs,
    );
    // ioredis 5.10.1 never clears `socketTimeoutTimer` when the connection closes, so a timer armed on the dead
    // stream destroys the next healthy one. Mirrors the platform's `attachRedisLifecycle`; drop on ioredis 6.
    client.on('close', () => {
      const c = client as unknown as { socketTimeoutTimer?: ReturnType<typeof setTimeout> };
      if (c.socketTimeoutTimer !== undefined) {
        clearTimeout(c.socketTimeoutTimer);
        c.socketTimeoutTimer = undefined;
      }
    });
  }

  async increment(...args: Parameters<ThrottlerStorage['increment']>): ReturnType<ThrottlerStorage['increment']> {
    if (
      this.client.commandQueue.length >= THROTTLE_MAX_IN_FLIGHT &&
      performance.now() - this.lastCommandFailureAt < THROTTLE_CAP_WINDOW_MS
    ) {
      throw this.failed(new Error(`throttle storage: ${THROTTLE_MAX_IN_FLIGHT} commands already in flight`));
    }
    let record: Awaited<ReturnType<ThrottlerStorage['increment']>>;
    try {
      record = await super.increment(...args);
    } catch (e) {
      this.lastCommandFailureAt = performance.now();
      throw this.failed(e);
    }
    this.failures.answered();
    return record;
  }

  private failed(cause: unknown): ServiceUnavailableException {
    this.failures.failed(cause);
    return throttleUnavailable(cause);
  }

  /**
   * The library disconnects only a client it built itself; this one is injected. At application shutdown, after the
   * HTTP listener has closed, so a request still being served keeps its throttle.
   */
  onApplicationShutdown(): void {
    this.client.disconnect();
  }
}

/** The throttler storage over `client` (built with {@link THROTTLE_REDIS_BOUNDS}), bounded as above. */
export function throttleStorage(
  client: Redis,
  logger: StorageLog = new Logger('Throttle'),
  logIntervalMs = REDIS_ERROR_LOG_INTERVAL_MS,
): ThrottlerStorage & OnApplicationShutdown {
  return new BoundedThrottlerStorage(client, logger, logIntervalMs);
}
