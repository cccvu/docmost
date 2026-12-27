// The processor's service is a double here (its graph pulls ESM-only packages jest does not transform).
jest.mock('../../integrations/import/services/file-import-task.service', () => ({ FileImportTaskService: class {} }));

import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { Worker } from 'bullmq';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WORKER_METADATA } from '@nestjs/bullmq/dist/bull.constants';
import { FileTaskProcessor } from '../../integrations/import/processors/file-task.processor';
import { QueueJob } from '../../integrations/queue/constants';
import {
  BULLMQ_STALLED_REASON,
  endImportRun,
  IMPORT_INTERRUPTED_MESSAGE,
  IMPORT_JOB_LOCK_MS,
  IMPORT_STALL_RECONCILE_DELAY_MS,
  IMPORT_STALL_RECONCILE_JOB,
  IMPORT_WORKER_CONCURRENCY,
  importJobFailureMessage,
  markImportTaskFailed,
  recordImportRunFailure,
} from './import-task-failure';
import { IMPORT_DEADLINE_MS } from './import-bounds';

/**
 * wiki-v2 issue 1032: how a failed zip import job is recorded (UPSTREAM_MODIFICATIONS §331).
 *   - the processor's worker never re-runs a stalled job (`maxStalledCount: 0`, read back from the decorator's
 *     metadata as @nestjs/bullmq hands it to the Worker);
 *   - a failure only ever replaces `processing` (a compare-and-set: a committed `success` is never overwritten);
 *   - BullMQ's stall reason is stored as a sentence for the user; the import's own messages pass through;
 *   - wiki-v2 issue 1055: a run that throws records its own reason (compare-and-set) before it rethrows, because a run
 *     that lost its job lock cannot move its job to failed; the worker's lock is 120 s.
 *   - wiki-v2 issue 1094: the worker runs two imports at once, so this process can fetch a stalled job while it still
 *     runs it; that stall is deferred to the run's end (no failure written, no archive deleted mid-run).
 * import-task-failure.pg.spec.ts runs the compare-and-set on real Postgres.
 */

/**
 * A one-row `fileTasks` table behind Kysely's update builder: applies the update only if every `where` holds.
 * `beforeWrite` runs inside each write, before it applies (to deliver an event while a write is in flight).
 */
function fakeDb(row: Record<string, unknown>, beforeWrite?: () => Promise<void>) {
  const statements: Array<{ set: Record<string, unknown>; where: Array<[string, string, unknown]> }> = [];
  return {
    statements,
    row,
    db: {
      updateTable(table: string) {
        expect(table).toBe('fileTasks');
        const st = { set: {} as Record<string, unknown>, where: [] as Array<[string, string, unknown]> };
        statements.push(st);
        const q: any = {
          set: (v: Record<string, unknown>) => ((st.set = v), q),
          where: (col: string, op: string, value: unknown) => (st.where.push([col, op, value]), q),
          executeTakeFirst: async () => {
            await beforeWrite?.();
            const hit = st.where.every(([col, op, value]) => op === '=' && row[col] === value);
            if (hit) Object.assign(row, st.set);
            return { numUpdatedRows: BigInt(hit ? 1 : 0) };
          },
        };
        return q;
      },
    },
  };
}

describe('wiki-v2 issue 1032: markImportTaskFailed is a compare-and-set on `processing`', () => {
  it('sets a processing task failed, with the message', async () => {
    const t = fakeDb({ id: 't1', status: 'processing', errorMessage: null });
    await expect(markImportTaskFailed(t.db as any, 't1', 'Import failed: x')).resolves.toBe(true);
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: x' });
    expect(t.statements[0].where).toEqual([
      ['id', '=', 't1'],
      ['status', '=', 'processing'],
    ]);
  });

  it.each(['success', 'failed'])('never overwrites a task that is already %s', async (status) => {
    const t = fakeDb({ id: 't1', status, errorMessage: 'kept' });
    await expect(markImportTaskFailed(t.db as any, 't1', 'Import failed: late')).resolves.toBe(false);
    expect(t.row).toEqual({ id: 't1', status, errorMessage: 'kept' });
  });
});

describe('wiki-v2 issue 1032: the stored failure message', () => {
  it("BullMQ's stall reason becomes a sentence for the user", () => {
    expect(importJobFailureMessage(BULLMQ_STALLED_REASON)).toBe(IMPORT_INTERRUPTED_MESSAGE);
    // wiki-v2 issue 1055: pages may already be in the space, so the user checks before importing again
    expect(IMPORT_INTERRUPTED_MESSAGE).toBe(
      'Import failed: the import was interrupted; check the space for imported pages before trying again',
    );
    expect(IMPORT_INTERRUPTED_MESSAGE.endsWith('.')).toBe(false); // the SPA's sentence adds the period
  });

  it('the import’s own (authored) messages pass through; a missing reason keeps upstream’s text', () => {
    expect(importJobFailureMessage('Import failed: docs/a.md: it could not be read; try again later')).toBe(
      'Import failed: docs/a.md: it could not be read; try again later',
    );
    expect(importJobFailureMessage(undefined)).toBe('Unknown error');
    expect(importJobFailureMessage('')).toBe('Unknown error');
  });
});

describe('wiki-v2 issue 1032: FileTaskProcessor (seam §331)', () => {
  // wiki-v2 issue 1105: the import-run registry is module state shared by every case: each case has its own task id, and
  // its run is ended after it, so one failing case can never leave a run behind for the next.
  let id = '';
  let seq = 0;
  beforeEach(() => {
    id = `t${++seq}`;
  });
  afterEach(() => {
    endImportRun(id);
  });

  it('its worker is registered with maxStalledCount 0, a 120 s lock and concurrency 2: a stalled import is failed, never run twice', () => {
    // wiki-v2 issue 1094: two imports at once, so a stalled job can be fetched while this process still runs it (the
    // deferral below)
    expect(Reflect.getMetadata(WORKER_METADATA, FileTaskProcessor)).toEqual({
      maxStalledCount: 0,
      lockDuration: 120_000,
      concurrency: 2,
    });
    expect(IMPORT_JOB_LOCK_MS).toBe(120_000);
    expect(IMPORT_WORKER_CONCURRENCY).toBe(2);
  });

  const processor = (
    row: Record<string, unknown>,
    processZIpImport: (id: string) => Promise<void> = async () => undefined,
    beforeWrite?: () => Promise<void>,
  ) => {
    const t = fakeDb(row, beforeWrite);
    const storage = { delete: jest.fn(async () => undefined) };
    const queue = { add: jest.fn(async () => undefined) };
    const p = new FileTaskProcessor(
      { getFileTask: async () => ({ id: row.id, filePath: 'ws/imports/t1/a.zip' }), processZIpImport } as any,
      storage as any,
      {} as any,
      t.db as any,
      queue as any,
    );
    const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
    (p as any).logger = logger;
    return { p, t, storage, logger, queue };
  };

  const stalled = {
    name: QueueJob.IMPORT_TASK,
    get data() {
      return { fileTaskId: id };
    },
    failedReason: BULLMQ_STALLED_REASON,
  } as any;
  const importJob = {
    name: QueueJob.IMPORT_TASK,
    get data() {
      return { fileTaskId: id };
    },
  } as any;

  // wiki-v2 issue 1055: BullMQ fails a stalled job only when a worker next fetches it (after this run, at concurrency
  // 1), and a run that lost its lock cannot move its own job to failed, so no `failed` event carries its reason
  it('a run that throws records its own reason before any failed event, and a later stall changes nothing', async () => {
    const { p, t, storage } = processor({ id: id, status: 'processing', errorMessage: null }, async () => {
      throw new Error('Import failed: x');
    });
    await expect(p.process(importJob)).rejects.toThrow('Import failed: x');
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: x' });
    expect(t.statements[0].where).toEqual([
      ['id', '=', id],
      ['status', '=', 'processing'],
    ]);
    expect(storage.delete).not.toHaveBeenCalled();
    await p.onFailed(stalled);
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: x' });
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith('ws/imports/t1/a.zip');
  });

  it('a failure write that fails is logged and never replaces the run’s own error', async () => {
    const { p, logger } = processor({ id: id, status: 'processing', errorMessage: null }, async () => {
      throw new Error('Import failed: x');
    });
    (p as any).db = {
      updateTable: () => {
        throw new Error('db down');
      },
    };
    await expect(p.process(importJob)).rejects.toThrow('Import failed: x');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(`IMPORT_FAILURE_RECORD_FAILED fileTaskId=${id}`),
      expect.anything(),
    );
  });

  it('a run that throws a non-Error stores upstream’s text', async () => {
    const { p, t } = processor({ id: id, status: 'processing', errorMessage: null }, async () => {
      throw 'nope';
    });
    await expect(p.process(importJob)).rejects.toBe('nope');
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Unknown error' });
  });

  it('a run that succeeds writes nothing to the task', async () => {
    const { p, t } = processor({ id: id, status: 'processing', errorMessage: null });
    await p.process(importJob);
    expect(t.statements).toHaveLength(0);
  });

  it('a PDF export that throws writes nothing to the task from process()', async () => {
    const { p, t } = processor({ id: id, status: 'processing', errorMessage: null });
    (p as any).getPdfExportService = () => ({
      generateAndStorePdf: async () => {
        throw new Error('export failed');
      },
    });
    await expect(p.process({ name: QueueJob.PDF_EXPORT_TASK, data: { fileTaskId: id } } as any)).rejects.toThrow(
      'export failed',
    );
    expect(t.statements).toHaveLength(0);
  });

  it('recordImportRunFailure stores what the failed event would (the stall sentence, upstream’s fallback)', async () => {
    const t = fakeDb({ id: id, status: 'processing', errorMessage: null });
    await recordImportRunFailure(t.db as any, id, new Error(BULLMQ_STALLED_REASON), { error: jest.fn() });
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
    const done = fakeDb({ id: id, status: 'success', errorMessage: null });
    await recordImportRunFailure(done.db as any, id, new Error('Import failed: late'), { error: jest.fn() });
    expect(done.row).toEqual({ id: id, status: 'success', errorMessage: null });
  });

  it('a stalled import job stores the interrupted message on a processing task', async () => {
    const { p, t, storage } = processor({ id: id, status: 'processing', errorMessage: null });
    await p.onFailed({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: id }, failedReason: BULLMQ_STALLED_REASON } as any);
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
    expect(storage.delete).toHaveBeenCalledWith('ws/imports/t1/a.zip');
  });

  it('a failed event for an import that already committed leaves its success in place', async () => {
    const { p, t } = processor({ id: id, status: 'success', errorMessage: null });
    await p.onFailed({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: id }, failedReason: BULLMQ_STALLED_REASON } as any);
    expect(t.row).toEqual({ id: id, status: 'success', errorMessage: null });
  });

  // wiki-v2 issue 1094: at concurrency 2 a free slot of THIS worker fetches the stalled job and emits `failed` while
  // process() is still running it (bullmq 6.7 worker.js getUnrecoverableErrorMessage / moveStalledJobsToWait)
  describe('wiki-v2 issue 1094: a stall reported while this process still runs the import', () => {
    /** A run that waits until the test ends it. */
    function heldRun() {
      let end!: (err?: Error) => void;
      const done = new Promise<void>((resolve, reject) => (end = (err) => (err ? reject(err) : resolve())));
      return { run: () => done, end };
    }
    const flush = () => new Promise((r) => setImmediate(r));

    it('marks nothing and deletes nothing during the run; the run’s success stands and its end deletes the archive', async () => {
      const held = heldRun();
      const row = { id: id, status: 'processing', errorMessage: null };
      const { p, t, storage, logger } = processor(row, held.run);
      const running = p.process(importJob);
      await flush();
      await p.onFailed(stalled);
      expect(t.statements).toHaveLength(0);
      expect(t.row).toMatchObject({ status: 'processing', errorMessage: null });
      expect(storage.delete).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`IMPORT_STALL_DEFERRED fileTaskId=${id}`));
      row.status = 'success'; // the run commits (its own write, not compared)
      held.end();
      await running;
      expect(t.row).toMatchObject({ status: 'success', errorMessage: null });
      expect(storage.delete).toHaveBeenCalledTimes(1);
      expect(storage.delete).toHaveBeenCalledWith('ws/imports/t1/a.zip');
    });

    it('a run that then throws stores its own reason, never the interrupted message', async () => {
      const held = heldRun();
      const { p, t, storage } = processor({ id: id, status: 'processing', errorMessage: null }, held.run);
      const running = p.process(importJob);
      await flush();
      await p.onFailed(stalled);
      held.end(new Error('Import failed: x'));
      await expect(running).rejects.toThrow('Import failed: x');
      expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: x' });
      expect(storage.delete).toHaveBeenCalledTimes(1);
    });

    it('ordering: a stall reported while the run is still writing its own failure keeps the run’s reason', async () => {
      let p!: FileTaskProcessor;
      let stallDelivered = false;
      const order: string[] = [];
      const r = processor(
        { id: id, status: 'processing', errorMessage: null },
        async () => {
          throw new Error('Import failed: x');
        },
        async () => {
          if (stallDelivered) return;
          stallDelivered = true;
          await p.onFailed(stalled); // the run's compare-and-set has not applied yet
        },
      );
      p = r.p;
      r.storage.delete.mockImplementation(async () => void order.push('delete'));
      await expect(p.process(importJob)).rejects.toThrow('Import failed: x');
      order.push('rejected');
      expect(stallDelivered).toBe(true);
      expect(r.t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: x' });
      expect(r.t.statements).toHaveLength(1); // only the run's own write
      expect(order).toEqual(['delete', 'rejected']); // the run's end deletes the archive, once
    });

    it('a stall after the run has ended goes through the compare-and-set and the delete, as before', async () => {
      const { p, t, storage, logger } = processor({ id: id, status: 'processing', errorMessage: null });
      await p.process(importJob); // ended, task left processing (the run wrote nothing)
      expect(storage.delete).not.toHaveBeenCalled();
      await p.onFailed(stalled);
      expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
      expect(storage.delete).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('a failure that is not a stall is handled as before, even while a run of the task is live', async () => {
      const held = heldRun();
      const { p, t, storage } = processor({ id: id, status: 'processing', errorMessage: null }, held.run);
      const running = p.process(importJob);
      await flush();
      await p.onFailed({ ...importJob, failedReason: 'Import failed: y' });
      expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: y' });
      expect(storage.delete).toHaveBeenCalledTimes(1);
      held.end();
      await running;
      expect(storage.delete).toHaveBeenCalledTimes(1); // the run's end deletes nothing more
    });

    it('a normal failure: the run records its reason, its end deletes nothing, the failed event deletes the archive', async () => {
      const { p, t, storage, logger } = processor({ id: id, status: 'processing', errorMessage: null }, async () => {
        throw new Error('Import failed: x');
      });
      await expect(p.process(importJob)).rejects.toThrow('Import failed: x');
      expect(storage.delete).not.toHaveBeenCalled();
      await p.onFailed({ ...importJob, failedReason: 'Import failed: x' });
      expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: x' });
      expect(storage.delete).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('a deferred archive delete that fails is logged and never changes the run’s outcome', async () => {
      const held = heldRun();
      const { p, storage, logger } = processor({ id: id, status: 'processing', errorMessage: null }, held.run);
      storage.delete.mockRejectedValue(new Error('s3 down'));
      const running = p.process(importJob);
      await flush();
      await p.onFailed(stalled);
      held.end();
      await expect(running).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(`IMPORT_ARCHIVE_DELETE_FAILED fileTaskId=${id}`),
        expect.anything(),
      );
    });

    it('a PDF export job is never bracketed: its stall-shaped failure goes the export way', async () => {
      const held = heldRun();
      const { p, t } = processor({ id: id, status: 'processing', errorMessage: null });
      (p as any).getPdfExportService = () => ({ generateAndStorePdf: held.run });
      const running = p.process({ name: QueueJob.PDF_EXPORT_TASK, data: { fileTaskId: id } } as any);
      await flush();
      await p.onFailed(stalled); // an import job for the same id: not in flight as an import
      expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
      held.end();
      await running;
    });

    // a deferral is the job's last trace (the queue removes a failed job): if this process dies before the run ends,
    // the delayed reconcile job settles the task
    describe('the deferral queues a delayed reconcile, which settles the task if the run’s process died', () => {
      const reconcileJob = {
        name: IMPORT_STALL_RECONCILE_JOB,
        get data() {
          return { fileTaskId: id };
        },
      } as any;

      it('the deferral queues the reconcile job on the file-task queue, after the run’s deadline', async () => {
        const held = heldRun();
        const { p, queue, t } = processor({ id: id, status: 'processing', errorMessage: null }, held.run);
        const running = p.process(importJob);
        await flush();
        expect(queue.add).not.toHaveBeenCalled();
        await p.onFailed(stalled);
        expect(queue.add).toHaveBeenCalledTimes(1);
        expect(queue.add).toHaveBeenCalledWith(
          'ccc-import-stall-reconcile',
          { fileTaskId: id },
          // wiki-v2 issue 1105: the whole options object: a reconcile that fails to run is retried, spaced out
          { delay: IMPORT_STALL_RECONCILE_DELAY_MS, attempts: 3, backoff: { type: 'exponential', delay: 60_000 } },
        );
        expect(IMPORT_STALL_RECONCILE_JOB).toBe('ccc-import-stall-reconcile');
        // 42 min: past the run's 30 min deadline (from the run's start, before the deferral), one lock and 10 min more
        expect(IMPORT_STALL_RECONCILE_DELAY_MS).toBe(42 * 60 * 1000);
        expect(IMPORT_STALL_RECONCILE_DELAY_MS).toBeGreaterThan(IMPORT_DEADLINE_MS + IMPORT_JOB_LOCK_MS);
        expect(t.statements).toHaveLength(0);
        held.end();
        await running;
      });

      it('a stall that is not deferred queues no reconcile', async () => {
        const { p, queue } = processor({ id: id, status: 'processing', errorMessage: null });
        await p.onFailed(stalled);
        expect(queue.add).not.toHaveBeenCalled();
      });

      it('a reconcile that cannot be queued is logged and the deferral stands', async () => {
        const held = heldRun();
        const { p, t, storage, logger, queue } = processor({ id: id, status: 'processing', errorMessage: null }, held.run);
        queue.add.mockRejectedValue(new Error('redis down'));
        const running = p.process(importJob);
        await flush();
        await p.onFailed(stalled);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining(`IMPORT_STALL_RECONCILE_UNQUEUED fileTaskId=${id}`),
          expect.anything(),
        );
        expect(t.statements).toHaveLength(0);
        expect(t.row).toMatchObject({ status: 'processing' });
        expect(storage.delete).not.toHaveBeenCalled();
        held.end();
        await running;
        expect(storage.delete).toHaveBeenCalledTimes(1); // the run's end still deletes the archive
      });

      it('on a task still processing that no run here holds: marks it interrupted, deletes the archive, logs', async () => {
        const { p, t, storage, logger } = processor({ id: id, status: 'processing', errorMessage: null });
        await p.process(reconcileJob);
        expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
        expect(t.statements[0].where).toEqual([
          ['id', '=', id],
          ['status', '=', 'processing'],
        ]);
        expect(storage.delete).toHaveBeenCalledTimes(1);
        expect(storage.delete).toHaveBeenCalledWith('ws/imports/t1/a.zip');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`IMPORT_STALL_RECONCILED fileTaskId=${id}`));
      });

      it('on a task this process still runs: writes nothing and deletes nothing (the run’s end does)', async () => {
        const held = heldRun();
        const { p, t, storage, logger } = processor({ id: id, status: 'processing', errorMessage: null }, held.run);
        const running = p.process(importJob);
        await flush();
        await p.process(reconcileJob);
        expect(t.statements).toHaveLength(0);
        expect(storage.delete).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`IMPORT_STALL_RECONCILE_STILL_RUNNING fileTaskId=${id}`),
        );
        held.end();
        await running;
        expect(storage.delete).not.toHaveBeenCalled(); // no stall was deferred for this run
      });

      it.each(['success', 'failed'])('on a task already %s: changes nothing and deletes nothing', async (status) => {
        const { p, t, storage, logger } = processor({ id: id, status, errorMessage: 'kept' });
        await p.process(reconcileJob);
        expect(t.row).toEqual({ id: id, status, errorMessage: 'kept' });
        expect(storage.delete).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('never enters the import-run bracket: a stall reported during a reconcile is not deferred', async () => {
        let p!: FileTaskProcessor;
        let delivered = false;
        const r = processor({ id: id, status: 'success', errorMessage: null }, undefined, async () => {
          if (delivered) return;
          delivered = true;
          await p.onFailed(stalled); // while the reconcile's compare-and-set is in flight
        });
        p = r.p;
        await p.process(reconcileJob);
        expect(delivered).toBe(true);
        expect(r.queue.add).not.toHaveBeenCalled();
        expect(r.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('IMPORT_STALL_DEFERRED'));
      });

      it('a reconcile whose write fails rethrows (the queue retries it)', async () => {
        const { p } = processor({ id: id, status: 'processing', errorMessage: null });
        (p as any).db = {
          updateTable: () => {
            throw new Error('db down');
          },
        };
        await expect(p.process(reconcileJob)).rejects.toThrow('db down');
      });
    });
  });
});

// wiki-v2 issue 1094: Nest runs ImportModule's destroy hook before CollaborationModule's (the collab drain); BullMQ's
// close waits for running jobs (an import runs up to 30 min), so onModuleDestroy starts the close and never waits for
// it. Nest 11's close() order is destroy hooks → beforeApplicationShutdown → dispose → onApplicationShutdown (where
// Kysely destroys its pool), so beforeApplicationShutdown awaits the same close (bullmq Worker.close returns
// `this.closing`): a running import keeps its database until it ends.
describe('wiki-v2 issue 1094: FileTaskProcessor never holds the collab drain behind a running import', () => {
  const make = (close: () => Promise<void>) => {
    const p = new FileTaskProcessor({} as any, {} as any, {} as any, {} as any, {} as any);
    const worker = { close: jest.fn(close) };
    Object.defineProperty(p, 'worker', { get: () => worker });
    const logger = { error: jest.fn() };
    (p as any).logger = logger;
    return { p, worker, logger };
  };

  it('starts the close and resolves without waiting for it', async () => {
    const { p, worker } = make(() => new Promise<void>(() => undefined)); // a running import: never resolves here
    const outcome = await Promise.race([
      p.onModuleDestroy().then(() => 'resolved'),
      new Promise((r) => setTimeout(() => r('held'), 50)),
    ]);
    expect(outcome).toBe('resolved');
    expect(worker.close).toHaveBeenCalledTimes(1);
  });

  it('beforeApplicationShutdown waits for that close (running imports keep the database until they end)', async () => {
    let finish!: () => void;
    const closing = new Promise<void>((r) => (finish = r));
    const { p, worker } = make(() => closing);
    await p.onModuleDestroy();
    let done = false;
    const waiting = p.beforeApplicationShutdown().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false);
    finish();
    await waiting;
    expect(done).toBe(true);
    expect(worker.close).toHaveBeenCalledTimes(2); // the same close: BullMQ returns its `closing` promise
  });

  it('wiki-v2 issue 1105: against the installed BullMQ Worker.close, the second close waits for the first (no second close)', async () => {
    // The real method on a worker whose running jobs end when the case says so; everything it closes after them is
    // inert. BullMQ returns its in-flight `closing` from a second call: beforeApplicationShutdown depends on that.
    let finish!: () => void;
    const jobsDone = new Promise<void>((r) => (finish = r));
    const worker = Object.assign(Object.create(Worker.prototype) as Record<string, unknown>, {
      opts: {},
      name: 'file-task',
      whenCurrentJobsFinished: jest.fn(() => jobsDone),
      lockManager: { close: jest.fn(async () => undefined) },
      backend: { close: jest.fn(async () => undefined) },
    });
    EventEmitter.call(worker);
    const p = new FileTaskProcessor({} as any, {} as any, {} as any, {} as any, {} as any);
    Object.defineProperty(p, 'worker', { get: () => worker });
    await p.onModuleDestroy();
    let done = false;
    const waiting = p.beforeApplicationShutdown().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false);
    finish();
    await waiting;
    expect(done).toBe(true);
    expect((worker as any).whenCurrentJobsFinished).toHaveBeenCalledTimes(1);
    expect((worker as any).lockManager.close).toHaveBeenCalledTimes(1);
    expect((worker as any).backend.close).toHaveBeenCalledTimes(1);
    expect((worker as any).backend.close).toHaveBeenCalledWith(false);
    expect(worker.closed).toBe(true);
  });

  it('a close that fails is logged, and rejects neither hook', async () => {
    const failed = Promise.reject(new Error('redis down'));
    failed.catch(() => undefined);
    const { p, logger } = make(() => failed);
    await expect(p.onModuleDestroy()).resolves.toBeUndefined();
    await expect(p.beforeApplicationShutdown()).resolves.toBeUndefined();
    await new Promise((r) => setImmediate(r));
    expect(logger.error).toHaveBeenCalledWith('FILE_TASK_WORKER_CLOSE_FAILED', expect.any(Error));
  });
});

// wiki-v2 issue 1094: BULLMQ_STALLED_REASON is BullMQ's own string, copied; the specs above build their stalled job
// from the same constant, so they cannot see it drift. Pin it against the installed BullMQ's stalled-job script.
describe('wiki-v2 issue 1094: BULLMQ_STALLED_REASON is the installed BullMQ’s stall reason', () => {
  it('moveStalledJobsToWait sets exactly this failedReason', () => {
    const commands = join(dirname(require.resolve('bullmq/package.json')), 'dist', 'cjs', 'commands');
    const scripts = readdirSync(commands).filter((f) => /^moveStalledJobsToWait-\d+\.lua$/.test(f));
    if (scripts.length === 0) throw new Error(`no moveStalledJobsToWait-*.lua in ${commands}: BullMQ moved its stall script`);
    for (const f of scripts) {
      expect(readFileSync(join(commands, f), 'utf8')).toContain(`local failedReason = "${BULLMQ_STALLED_REASON}"`);
    }
  });
});
