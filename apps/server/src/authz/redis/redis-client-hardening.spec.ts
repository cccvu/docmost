import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { FactoryProvider, Provider } from '@nestjs/common';
import type { RedisClientOptions } from '@nestjs-labs/nestjs-ioredis';
import Redis, { type RedisOptions } from 'ioredis';
import type { EnvironmentService } from '../../integrations/environment/environment.service';
import { QueueModule } from '../../integrations/queue/queue.module';
import { RedisConfigService } from '../../integrations/redis/redis-config.service';
import {
  REDIS_CLIENT_HARDENING,
  REDIS_CONNECT_TIMEOUT_MS,
  REDIS_ERROR_LOG_INTERVAL_MS,
  describeRedisError,
  harden,
  redisReconnectDelayMs,
} from './redis-client-hardening';

const logger = () => ({ warn: jest.fn(), log: jest.fn() });

describe('redisReconnectDelayMs (wiki-v2 #724)', () => {
  it('backs off min(n * 200, 2000) ms: reconnects within 2 s of a failover, never after 3-20 s', () => {
    expect([1, 2, 5, 9, 10, 11, 50, 1000].map((n) => redisReconnectDelayMs(n))).toEqual([
      200, 400, 1000, 1800, 2000, 2000, 2000, 2000,
    ]);
  });
});

describe('REDIS_CLIENT_HARDENING (wiki-v2 #724)', () => {
  it('bounds one connect attempt at 2 s and uses the reconnect backoff', () => {
    expect(REDIS_CLIENT_HARDENING.connectTimeout).toBe(REDIS_CONNECT_TIMEOUT_MS);
    expect(REDIS_CONNECT_TIMEOUT_MS).toBe(2000);
    expect(REDIS_CLIENT_HARDENING.retryStrategy).toBe(redisReconnectDelayMs);
  });

  it('reconnects only on a READONLY reply; other error replies go to the caller', () => {
    const decide = REDIS_CLIENT_HARDENING.reconnectOnError!;
    expect(decide(new Error("READONLY You can't write against a read only replica."))).toBe(2);
    expect(decide(new Error('WRONGPASS invalid username-password pair'))).toBe(false);
    expect(decide(new Error('NOAUTH Authentication required.'))).toBe(false);
    expect(decide(new Error('ERR unknown command'))).toBe(false);
  });

  it('survives duplicate(): a RedisSync pub/sub client keeps the options of the client it was made from', () => {
    const seed = new Redis({ lazyConnect: true, ...REDIS_CLIENT_HARDENING });
    const copy = seed.duplicate();
    try {
      expect(copy.options.connectTimeout).toBe(REDIS_CONNECT_TIMEOUT_MS);
      expect(copy.options.retryStrategy).toBe(REDIS_CLIENT_HARDENING.retryStrategy);
      expect(copy.options.reconnectOnError).toBe(REDIS_CLIENT_HARDENING.reconnectOnError);
    } finally {
      seed.disconnect();
      copy.disconnect();
    }
  });
});

describe('harden (wiki-v2 #724)', () => {
  it('a connect error reaches the listener, never "[ioredis] Unhandled error event"', () => {
    // `silentEmit` is the path ioredis reports every connection error through.
    const refused = () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:6379'), { code: 'ECONNREFUSED' });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const bare = new Redis({ lazyConnect: true });
    const hardenedClient = new Redis({ lazyConnect: true });
    try {
      // Anti-vacuity: a client without the listener prints the unhandled line.
      bare.silentEmit('error', refused());
      expect(consoleError.mock.calls.flat().join('\n')).toContain('[ioredis] Unhandled error event');
      consoleError.mockClear();

      const log = logger();
      harden(hardenedClient, 'spec', log).silentEmit('error', refused());
      expect(consoleError).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(
        'redis client error [spec]: Error: connect ECONNREFUSED 10.0.0.1:6379 [ECONNREFUSED]',
      );
    } finally {
      consoleError.mockRestore();
      bare.disconnect();
      hardenedClient.disconnect();
    }
  });

  it('logs at most one error line per interval and counts the ones it held back', () => {
    jest.useFakeTimers();
    try {
      const client = new EventEmitter();
      const log = logger();
      harden(client as never, 'throttle', log);
      for (let i = 0; i < 5; i += 1) client.emit('error', new Error('connect ETIMEDOUT'));
      expect(log.warn).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(REDIS_ERROR_LOG_INTERVAL_MS);
      client.emit('error', new Error('connect ETIMEDOUT'));
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(log.warn.mock.calls[1][0]).toContain('(+4 more since the last line)');
    } finally {
      jest.useRealTimers();
    }
  });

  it('attaches once per client, and logs recovery only on the first ready after an error', () => {
    const client = new EventEmitter();
    const log = logger();
    harden(client as never, 'a', log);
    harden(client as never, 'a', log);
    expect(client.listenerCount('error')).toBe(1);
    expect(client.listenerCount('ready')).toBe(1);
    client.emit('ready');
    expect(log.log).not.toHaveBeenCalled();
    client.emit('error', new Error('x'));
    client.emit('ready');
    client.emit('ready');
    expect(log.log).toHaveBeenCalledTimes(1);
    expect(log.log).toHaveBeenCalledWith('redis client ready [a] (recovered)');
  });

  it('describes an error by name, message and code only', () => {
    const e = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:6379'), { code: 'ECONNREFUSED' });
    expect(describeRedisError(e)).toBe('Error: connect ECONNREFUSED 10.0.0.1:6379 [ECONNREFUSED]');
    expect(describeRedisError(new AggregateError([new Error('a'), new Error('b')], ''))).toBe('AggregateError: a; b');
  });
});

/**
 * Every ioredis client the fork constructs or duplicates carries the options and the listener, client by client (a new
 * one without them reds here). A client is hardened when it is built inside `harden(` or assigned to a name that is
 * passed to `harden(`.
 */
describe('fork Redis construction sites (wiki-v2 #724)', () => {
  const srcRoot = path.resolve(__dirname, '../..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return files(full);
      return /\.ts$/.test(name) && !/\.(spec|test|testkit)\.ts$/.test(name) ? [full] : [];
    });
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  /** A client: `new Redis(`, `new RedisClient(`, `new IORedis(`, or `<x>.duplicate()` / `<x>.duplicate({`. */
  const CLIENT = /new\s+(?:Redis|RedisClient|IORedis)\s*\(|[\w$.]+\.duplicate\(\s*(?:\)|\{)/g;
  const clientsIn = (text: string) =>
    [...text.matchAll(CLIENT)].map((m) => {
      const before = text.slice(0, m.index);
      const assigned = /([\w$.]+)\s*=\s*$/.exec(before)?.[1];
      const hardened =
        /\bharden\(\s*$/.test(before) ||
        (assigned !== undefined && new RegExp(`\\bharden\\(\\s*${escape(assigned)}\\s*,`).test(text));
      return { site: m[0].replace(/\s+/g, ''), hardened };
    });
  const clients = files(srcRoot)
    .flatMap((f) => clientsIn(readFileSync(f, 'utf8')).map((c) => ({ ...c, rel: path.relative(srcRoot, f) })))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const constructionFiles = [...new Set(clients.filter((c) => c.site.startsWith('new')).map((c) => c.rel))];

  it('finds the known clients (anti-vacuity: the scan sees each one)', () => {
    expect(clients.map((c) => `${c.rel} ${c.site}`)).toEqual([
      'collaboration/collaboration.gateway.ts newRedisClient(',
      'collaboration/extensions/redis-sync/redis-sync.extension.ts redis.duplicate()',
      'collaboration/extensions/redis-sync/redis-sync.extension.ts redis.duplicate()',
      'integrations/throttle/throttle.module.ts newRedis(',
      'ws/adapter/ws-redis.adapter.ts newRedis(',
      'ws/adapter/ws-redis.adapter.ts newRedis(',
    ]);
  });

  it('every client is hardened, one by one', () => {
    expect(clients.filter((c) => !c.hardened).map((c) => `${c.rel} ${c.site}`)).toEqual([]);
  });

  it('the scan tells a hardened client from a bare one (self-test)', () => {
    const bare = clientsIn('const a = harden(new Redis(o), "a");\nconst b = new Redis(o);\nthis.p = r.duplicate();');
    expect(bare.map((c) => c.hardened)).toEqual([true, false, false]);
    expect(clientsIn('this.p = r.duplicate();\nharden(this.p, "p");').map((c) => c.hardened)).toEqual([true]);
  });

  it.each(constructionFiles)('%s spreads REDIS_CLIENT_HARDENING', (rel) => {
    expect(readFileSync(path.join(srcRoot, rel), 'utf8')).toContain('...REDIS_CLIENT_HARDENING');
  });

  // A library that builds its client from our options (nestjs-ioredis, BullMQ) gets them from parseRedisUrl too.
  const optionSites = files(srcRoot)
    .filter((f) => /\bparseRedisUrl\(/.test(readFileSync(f, 'utf8')))
    .map((f) => path.relative(srcRoot, f))
    .filter((rel) => rel !== 'common/helpers/utils.ts')
    .sort();

  it('finds every site that builds Redis options (anti-vacuity)', () => {
    expect(optionSites).toEqual([
      'collaboration/collaboration.gateway.ts',
      'integrations/queue/queue.module.ts',
      'integrations/redis/redis-config.service.ts',
      'integrations/throttle/throttle.module.ts',
      'ws/adapter/ws-redis.adapter.ts',
    ]);
  });

  it.each(optionSites)('%s spreads REDIS_CLIENT_HARDENING last and sets none of its keys itself', (rel) => {
    const text = readFileSync(path.join(srcRoot, rel), 'utf8');
    const at = text.indexOf('...REDIS_CLIENT_HARDENING');
    expect(at).toBeGreaterThan(-1);
    // last among the ioredis options (nestjs-ioredis's `created` hook is not one)
    expect(text.slice(at + '...REDIS_CLIENT_HARDENING'.length)).toMatch(/^,?\s*(?:\}|created:)/);
    expect(text).not.toMatch(/\b(?:connectTimeout|retryStrategy|reconnectOnError)\s*:/);
  });
});

/** wiki-v2 #724: the two clients a library builds from our options (§116, §117) carry the policy. */
describe('library-built clients (wiki-v2 #724)', () => {
  const env = { getRedisUrl: () => 'redis://h:6379/0' } as unknown as EnvironmentService;
  const expectHardened = (o: RedisOptions) => {
    expect(o.connectTimeout).toBe(2000);
    expect(o.reconnectOnError).toBe(REDIS_CLIENT_HARDENING.reconnectOnError);
    expect(o.retryStrategy!(4)).toBe(800);
  };

  it('the app client (nestjs-ioredis, §116): the options, the hardened listener, and no unthrottled library log', () => {
    const options = new RedisConfigService(env).createRedisOptions();
    const config = options.config as RedisClientOptions;
    expectHardened(config);
    expect(config.host).toBe('h');
    expect(options.errorLog).toBe(false);
    const client = new EventEmitter();
    config.created!(client as never);
    expect(client.listenerCount('error')).toBe(1);
  });

  it('the BullMQ connection (§117): the options, with no key BullMQ owns overridden', () => {
    const imports = Reflect.getMetadata('imports', QueueModule) as Array<{ providers?: Provider[] }>;
    const config = imports
      .flatMap((m) => m.providers ?? [])
      .find((p): p is FactoryProvider => typeof p === 'object' && 'provide' in p && p.provide === 'BULLMQ_CONFIG(default)');
    const connection = (config!.useFactory(env) as { connection: RedisOptions }).connection;
    expectHardened(connection);
    expect(connection.host).toBe('h');
    expect('maxRetriesPerRequest' in connection).toBe(false); // BullMQ sets null on its blocking connections
  });
});
