/**
 * CCC fork integration — NOT upstream Docmost code (wiki-v2 #724).
 *
 * The failure policy for the fork's own ioredis clients (throttler, collab RedisSync, socket.io adapter). It mirrors
 * the platform's Redis client policy (#267, #311); a copy, because fork code never imports platform code.
 * - `connectTimeout`: one connect attempt to an address that stopped answering (a failover) is given up after 2 s,
 *   not ioredis's 10 s default, so the next attempt reaches the promoted primary sooner.
 * - `retryStrategy`: `createRetryStrategy` (§115), a reconnect backoff of `min(n * 200, 2000)` ms.
 * - `reconnectOnError`: reconnect (and resend the refused command) only on a READONLY reply, a write that reached a
 *   demoted primary; any other error reply goes to the caller.
 * `harden` adds the `error` listener: without one, ioredis prints "Unhandled error event" on every failed attempt.
 */
import { Logger } from '@nestjs/common';
import type { Redis, RedisOptions } from 'ioredis';
import { createRetryStrategy } from '../../common/helpers';

export const REDIS_CONNECT_TIMEOUT_MS = 2000;

/** At most one error line per client per interval; the next line counts the ones it held back. */
export const REDIS_ERROR_LOG_INTERVAL_MS = 10_000;

/** Spread into every fork ioredis client's options at construction (`duplicate()` copies them). */
export const REDIS_CLIENT_HARDENING: Pick<RedisOptions, 'connectTimeout' | 'retryStrategy' | 'reconnectOnError'> = {
  connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
  retryStrategy: createRetryStrategy(),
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
 * a second call on the same client adds nothing. A client made by `duplicate()` gets no listeners: harden it too.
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
