/**
 * CCC authorization integration — NOT upstream Docmost code (wiki-v2 #650, ADR 0035).
 *
 * Upstream Docmost produces to two BullMQ queues whose only consumers are Docmost Enterprise code:
 * - `{ai-queue}`: AI embeddings (`aiSearch`), consumed by EE. Produced on every collab store and on every page
 *   create, delete, trash, restore and move, ungated.
 * - `{search-queue}`: Typesense indexing (`SEARCH_DRIVER=typesense`, served by `ee/typesense`), consumed by EE.
 *   `PageListener.handlePageUpdated` produces to it on every page update, ungated.
 * EE code is refused at boot in every mode (ADR 0035, `authz/mode/enterprise-code.ts`), so no `@Processor` exists
 * for either queue. BullMQ keeps a job until a worker processes it, so every job ever added stayed in Redis, which
 * runs `noeviction`. In-repo search is the Postgres `pages_tsvector_update` trigger and needs no queue.
 *
 * `queue.module.ts` (seam §117) binds both queue tokens (`getQueueToken(...)`) to an `InertQueue` instead of a BullMQ
 * queue, so every `@InjectQueue` of them resolves here and no producer file changes. `add`/`addBulk` resolve at once
 * and open no Redis connection; every caller only awaits `add` (none reads the job). The jobs already in Redis from
 * before this change are left in place: nothing reads them.
 *
 * `queue-consumers.fitness.spec.ts` keeps this set honest: every injected queue has a `@Processor`, or is inert here,
 * or is in its reasoned gated set.
 */
import { Logger, Provider } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { QueueName } from '../../integrations/queue/constants';

/** The queues bound to an InertQueue. The fitness spec requires exactly these to have no `@Processor`. */
export const INERT_QUEUE_NAMES: readonly QueueName[] = [QueueName.AI_QUEUE, QueueName.SEARCH_QUEUE];

const WHY: Partial<Record<QueueName, string>> = {
  [QueueName.AI_QUEUE]: 'its consumer is Docmost Enterprise AI embeddings',
  [QueueName.SEARCH_QUEUE]: 'its consumer is Docmost Enterprise Typesense indexing (search is the Postgres trigger)',
};

/** The subset of BullMQ's `Queue` that producers call. Nothing is kept and Redis is never touched. */
export class InertQueue {
  constructor(
    readonly name: QueueName,
    logger: Pick<Logger, 'log'> = new Logger('InertQueue'),
  ) {
    logger.log(
      `BullMQ queue ${name} is inert: ${WHY[name] ?? 'it has no consumer'}, and Enterprise code is refused at boot ` +
        '(ADR 0035). Jobs added to it are dropped without touching Redis (wiki-v2 #650).',
    );
  }

  async add(_name: string, _data?: unknown, _opts?: unknown): Promise<undefined> {
    return undefined;
  }

  async addBulk(_jobs: readonly unknown[]): Promise<undefined[]> {
    return [];
  }
}

/** One provider per inert queue, under the token `@InjectQueue(name)` resolves. */
export const inertQueueProviders: Provider[] = INERT_QUEUE_NAMES.map((name) => ({
  provide: getQueueToken(name),
  useFactory: () => new InertQueue(name),
}));
