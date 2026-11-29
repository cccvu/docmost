// wiki-v2 #650: {ai-queue} and {search-queue} resolve to an InertQueue through the REAL QueueModule, and the inert
// queue never opens a Redis connection. BullMQ's Queue and Worker and ioredis are replaced by recorders, so the spec
// sees every queue the module would have built and every connection anything would have opened.
const mockBuilt: string[] = [];
const mockConnections: unknown[] = [];
jest.mock('ioredis', () => {
  const Redis = jest.fn().mockImplementation((...args: unknown[]) => {
    mockConnections.push(args);
    throw new Error('a Redis connection was opened');
  });
  return { __esModule: true, default: Redis, Redis };
});
jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  class Queue {
    constructor(readonly name: string) {
      mockBuilt.push(name);
    }
    async close() {}
  }
  class Worker {
    async close() {}
  }
  return { ...actual, Queue, Worker };
});

import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getQueueToken, InjectQueue } from '@nestjs/bullmq';
import { KYSELY_MODULE_CONNECTION_TOKEN } from 'nestjs-kysely';
import { BacklinkRepo } from '@docmost/db/repos/backlink/backlink.repo';
import { WatcherRepo } from '@docmost/db/repos/watcher/watcher.repo';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { QueueName } from '../../integrations/queue/constants';
import { QueueModule } from '../../integrations/queue/queue.module';
import { INERT_QUEUE_NAMES, InertQueue } from './inert-queue';

/** The app's globals QueueModule and its GeneralQueueProcessor take, as stand-ins. */
@Global()
@Module({
  providers: [
    { provide: EnvironmentService, useValue: { getRedisUrl: () => 'redis://h:6379' } },
    { provide: KYSELY_MODULE_CONNECTION_TOKEN(), useValue: {} },
    { provide: BacklinkRepo, useValue: {} },
    { provide: WatcherRepo, useValue: {} },
  ],
  exports: [EnvironmentService, KYSELY_MODULE_CONNECTION_TOKEN(), BacklinkRepo, WatcherRepo],
})
class AppGlobals {}

/** A producer in ANOTHER module, as page.listener.ts is: it sees the queues only through @Global QueueModule. */
@Injectable()
class Producer {
  constructor(
    @InjectQueue(QueueName.AI_QUEUE) readonly ai: unknown,
    @InjectQueue(QueueName.SEARCH_QUEUE) readonly search: unknown,
    @InjectQueue(QueueName.EMAIL_QUEUE) readonly email: unknown,
  ) {}
}
@Module({ providers: [Producer] })
class ProducerModule {}

describe('InertQueue (wiki-v2 #650, ADR 0035)', () => {
  beforeEach(() => {
    mockBuilt.length = 0;
    mockConnections.length = 0;
  });
  afterEach(() => jest.restoreAllMocks());

  it('add and addBulk resolve without opening a Redis connection, and the queue logs one boot line naming itself and ADR 0035', async () => {
    const log = jest.fn();
    const q = new InertQueue(QueueName.AI_QUEUE, { log });
    await expect(q.add('page-content-updated', { pageIds: ['p'] }, { attempts: 1 })).resolves.toBeUndefined();
    await expect(q.addBulk([{ name: 'x', data: {} }])).resolves.toEqual([]);
    expect(mockConnections).toEqual([]);
    expect(mockBuilt).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('{ai-queue}');
    expect(log.mock.calls[0][0]).toContain('ADR 0035');
  });

  it('the real QueueModule binds both tokens to an InertQueue that a producer in another module receives; no BullMQ queue is built for either', async () => {
    const bootLog = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({ imports: [AppGlobals, QueueModule, ProducerModule] }).compile();
    const producer = moduleRef.get(Producer);

    for (const [name, injected] of [
      [QueueName.AI_QUEUE, producer.ai],
      [QueueName.SEARCH_QUEUE, producer.search],
    ] as const) {
      expect(injected).toBeInstanceOf(InertQueue);
      expect((injected as InertQueue).name).toBe(name);
      expect(moduleRef.get(getQueueToken(name))).toBe(injected);
      await (injected as InertQueue).add('job', {});
    }
    expect(mockBuilt).not.toContain(QueueName.AI_QUEUE);
    expect(mockBuilt).not.toContain(QueueName.SEARCH_QUEUE);
    expect(mockConnections).toEqual([]);
    // Anti-vacuity: the other queues are still real BullMQ queues built by the same module.
    expect(producer.email).not.toBeInstanceOf(InertQueue);
    expect(mockBuilt).toContain(QueueName.EMAIL_QUEUE);
    // One boot line per inert queue.
    const lines = bootLog.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('is inert'));
    expect(lines).toHaveLength(INERT_QUEUE_NAMES.length);
    // No moduleRef.close(): compile() runs no onModuleInit, so GeneralQueueProcessor's destroy hook would throw on
    // its never-registered worker. Nothing here holds a resource.
  });
});
