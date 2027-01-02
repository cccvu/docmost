/**
 * CCC fork integration — NOT upstream Docmost code (wiki-v2 #1285).
 *
 * The throttler storage's failure bounds: a Redis outage answers the throttled request 503 within about a second
 * (the fork's RetryAfterFilter adds `Retry-After`), never a hang or a 500; once commands fail, an in-flight cap holds
 * the backlog of commands.
 */
import { Logger, ServiceUnavailableException, type OnApplicationShutdown } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import type { Redis, RedisOptions } from 'ioredis';
import { FailureEpisodeLog } from './failure-episode-log';
import { REDIS_ERROR_LOG_INTERVAL_MS } from './redis-client-hardening';
import { OutOfRequestLogger } from '../logging/out-of-request-logger';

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
 * the queue grow without limit. A failed command arms the cap: a hit that then finds this many commands in flight is
 * refused at once, writing nothing. The cap disarms only when a hit finds fewer in flight and
 * {@link THROTTLE_CAP_WINDOW_MS} has passed since the last failed command. Unarmed there is no cap: a healthy Redis
 * answers a burst in turn, so a burst alone is never refused (nor admitted unthrottled by the `@Public` guard).
 */
export const THROTTLE_MAX_IN_FLIGHT = 256;
/** The least time the cap stays armed after a failed command; a refusal by the cap is not a failed command. */
export const THROTTLE_CAP_WINDOW_MS = 5000;

type StorageLog = Pick<Logger, 'warn' | 'log'>;

function throttleUnavailable(cause: unknown): ServiceUnavailableException {
  // Generic body: ioredis errors carry host:port, so the cause stays off the response.
  return new ServiceUnavailableException('Rate limiting is temporarily unavailable; retry later.', { cause });
}

class BoundedThrottlerStorage extends ThrottlerStorageRedisService implements OnApplicationShutdown {
  private readonly failures: FailureEpisodeLog;
  private capArmed = false;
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
    if (this.capArmed) {
      if (this.client.commandQueue.length >= THROTTLE_MAX_IN_FLIGHT) {
        throw this.failed(new Error(`throttle storage: ${THROTTLE_MAX_IN_FLIGHT} commands already in flight`));
      }
      if (performance.now() - this.lastCommandFailureAt >= THROTTLE_CAP_WINDOW_MS) this.capArmed = false;
    }
    let record: Awaited<ReturnType<ThrottlerStorage['increment']>>;
    try {
      record = await super.increment(...args);
    } catch (e) {
      this.capArmed = true;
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
  logger: StorageLog = new OutOfRequestLogger('Throttle'),
  logIntervalMs = REDIS_ERROR_LOG_INTERVAL_MS,
): ThrottlerStorage & OnApplicationShutdown {
  return new BoundedThrottlerStorage(client, logger, logIntervalMs);
}
