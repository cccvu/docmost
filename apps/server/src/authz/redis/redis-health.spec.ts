const mockConstructed: unknown[] = [];
jest.mock('ioredis', () => {
  const actual = jest.requireActual('ioredis');
  class CountedRedis extends actual.Redis {
    constructor(...args: unknown[]) {
      super(...(args as []));
      mockConstructed.push(this);
    }
  }
  return { ...actual, __esModule: true, default: CountedRedis, Redis: CountedRedis };
});

import { Test } from '@nestjs/testing';
import { HealthIndicatorService } from '@nestjs/terminus';
import { RedisService } from '@nestjs-labs/nestjs-ioredis';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { RedisHealthIndicator } from '../../integrations/health/redis.health';

/**
 * wiki-v2 #724 (§355): `/api/health` probes the app's shared client. It opens no client of its own (each failed
 * probe used to leave one reconnecting for the life of the task), and its answer is bounded while Redis is down.
 */
describe('RedisHealthIndicator (wiki-v2 #724)', () => {
  type Client = { status: string; ping: jest.Mock };
  const build = async (client: Client) => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        RedisHealthIndicator,
        HealthIndicatorService,
        { provide: RedisService, useValue: { getOrThrow: () => client } },
        // Port 1 refuses: a probe that dialed its own client could only fail.
        { provide: EnvironmentService, useValue: { getRedisUrl: () => 'redis://127.0.0.1:1' } },
      ],
    }).compile();
    return moduleRef.get(RedisHealthIndicator);
  };

  afterEach(() => {
    for (const c of mockConstructed.splice(0)) (c as { disconnect(): void }).disconnect();
    jest.useRealTimers();
  });

  it('answers up from a ping on the shared client, opening no client', async () => {
    const client = { status: 'ready', ping: jest.fn(async () => 'PONG') };
    const indicator = await build(client);
    await expect(indicator.pingCheck('redis')).resolves.toEqual({ redis: { status: 'up' } });
    expect(client.ping).toHaveBeenCalledTimes(1);
    expect(mockConstructed).toHaveLength(0);
  });

  it.each(['reconnecting', 'connecting', 'end', 'wait'])(
    'answers down at once while the shared client is %s, opening no client and sending nothing',
    async (status) => {
      const client = { status, ping: jest.fn() };
      const indicator = await build(client);
      const started = performance.now();
      const result = await indicator.pingCheck('redis');
      expect(performance.now() - started).toBeLessThan(250);
      expect(result.redis.status).toBe('down');
      expect(client.ping).not.toHaveBeenCalled();
      expect(mockConstructed).toHaveLength(0);
    },
  );

  it('answers down within the 2 s bound when a ready client never replies', async () => {
    jest.useFakeTimers();
    const client = { status: 'ready', ping: jest.fn(() => new Promise<string>(() => undefined)) };
    const indicator = await build(client);
    let settled: { redis: { status: string } } | undefined;
    void indicator.pingCheck('redis').then((r) => (settled = r as never));
    await jest.advanceTimersByTimeAsync(1999);
    expect(settled).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled?.redis.status).toBe('down');
    expect(jest.getTimerCount()).toBe(0);
    expect(mockConstructed).toHaveLength(0);
  });

  it('answers down when the ping is refused', async () => {
    const client = { status: 'ready', ping: jest.fn(async () => Promise.reject(new Error('LOADING'))) };
    const indicator = await build(client);
    const result = await indicator.pingCheck('redis');
    expect(result.redis.status).toBe('down');
    expect(mockConstructed).toHaveLength(0);
  });
});
