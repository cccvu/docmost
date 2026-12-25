/**
 * CCC fork integration — NOT upstream Docmost code (wiki-v2 #724).
 *
 * The failure policy for the fork's own ioredis clients. Its reconnect part (`retryStrategy`, `reconnectOnError`) is a
 * copy of the platform's (wiki-v2 #267, #311), as fork code never imports platform code; the platform's command
 * timeout, socket timeout and offline-queue switch are not copied, so a fork command on a dead socket waits for TCP.
 * The throttler's client is the exception: it adds all three (throttle-storage.ts).
 */
import { Logger } from '@nestjs/common';
import type { Redis, RedisOptions } from 'ioredis';

/** One connect attempt is given up after 2 s (ioredis: 10 s), so the next one reaches a promoted primary sooner. */
export const REDIS_CONNECT_TIMEOUT_MS = 2000;

/** At most one error line per client per interval; the next line counts the ones it held back. */
export const REDIS_ERROR_LOG_INTERVAL_MS = 10_000;

/** The reconnect backoff, `min(n * 200, 2000)` ms: a client reaches a promoted primary within 2 s of a failover. */
export function redisReconnectDelayMs(times: number): number {
  return Math.min(times * 200, 2000);
}

/**
 * Spread last into every fork ioredis client's options at construction, so no per-site key overrides it
 * (`duplicate()` copies them). `reconnectOnError` reconnects, and resends the refused command, only on a READONLY
 * reply (a write that reached a demoted primary); any other error reply goes to the caller. The throttler's client
 * never resends (throttle-storage.ts): its caller gets the 503.
 */
export const REDIS_CLIENT_HARDENING: Pick<RedisOptions, 'connectTimeout' | 'retryStrategy' | 'reconnectOnError'> = {
  connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
  retryStrategy: redisReconnectDelayMs,
  reconnectOnError: (err: Error) => (/READONLY/.test(err.message) ? 2 : false),
};

/** `name: message [code]`, never more: ioredis errors carry host:port, never the URL or its password. */
export function describeRedisError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const code = (e as { code?: unknown }).code;
  let message = e.message;
  if (!message && e instanceof AggregateError) {
    message = e.errors.map((x) => (x instanceof Error ? x.message : String(x))).join('; ');
  }
  return `${e.name}: ${message || '(no message)'}${typeof code === 'string' ? ` [${code}]` : ''}`;
}

type Listenable = Pick<Redis, 'on'>;
const hardened = new WeakSet<object>();

/**
 * Attach the rate-limited `error` log and the recovery line (the first `ready` after an error) to `client`, once:
 * a second call on the same client adds nothing. Without an `error` listener ioredis prints "Unhandled error event" on
 * every failed attempt. A client made by `duplicate()` gets no listeners: harden it too.
 */
export function harden<T extends Listenable>(
  client: T,
  label: string,
  logger: Pick<Logger, 'warn' | 'log'> = new Logger('Redis'),
): T {
  if (hardened.has(client)) return client;
  hardened.add(client);
  let lastLoggedAt = Number.NEGATIVE_INFINITY;
  let heldBack = 0;
  let erroredSinceReady = false;
  client.on('error', (err: unknown) => {
    erroredSinceReady = true;
    const now = performance.now();
    if (now - lastLoggedAt < REDIS_ERROR_LOG_INTERVAL_MS) {
      heldBack += 1;
      return;
    }
    lastLoggedAt = now;
    const more = heldBack > 0 ? ` (+${heldBack} more since the last line)` : '';
    heldBack = 0;
    logger.warn(`redis client error [${label}]: ${describeRedisError(err)}${more}`);
  });
  client.on('ready', () => {
    if (!erroredSinceReady) return;
    erroredSinceReady = false;
    logger.log(`redis client ready [${label}] (recovered)`);
  });
  return client;
}
