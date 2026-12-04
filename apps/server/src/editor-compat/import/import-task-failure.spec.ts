// The processor's service is a double here (its graph pulls ESM-only packages jest does not transform).
jest.mock('../../integrations/import/services/file-import-task.service', () => ({ FileImportTaskService: class {} }));

import 'reflect-metadata';
import { WORKER_METADATA } from '@nestjs/bullmq/dist/bull.constants';
import { FileTaskProcessor } from '../../integrations/import/processors/file-task.processor';
import { QueueJob } from '../../integrations/queue/constants';
import {
  beginImportRun,
  BULLMQ_STALLED_REASON,
  endImportRun,
  IMPORT_INTERRUPTED_MESSAGE,
  IMPORT_JOB_LOCK_MS,
  importFailureAction,
  importJobFailureMessage,
  isImportRunLive,
  markImportTaskFailed,
} from './import-task-failure';

/**
 * wiki-v2 issue 1032: how a failed zip import job is recorded (UPSTREAM_MODIFICATIONS §326).
 *   - the processor's worker never re-runs a stalled job (`maxStalledCount: 0`, read back from the decorator's
 *     metadata as @nestjs/bullmq hands it to the Worker);
 *   - a failure only ever replaces `processing` (a compare-and-set: a committed `success` is never overwritten);
 *   - BullMQ's stall reason is stored as a sentence for the user; the import's own messages pass through;
 *   - a stall reported while THIS process still runs the import is ignored (the task and its archive are left to the
 *     run), and the worker's lock is 120 s.
 * import-task-failure.pg.spec.ts runs the compare-and-set on real Postgres.
 */

/** A one-row `fileTasks` table behind Kysely's update builder: applies the update only if every `where` holds. */
function fakeDb(row: Record<string, unknown>) {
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
    expect(IMPORT_INTERRUPTED_MESSAGE).toBe('Import failed: the import was interrupted; try again');
  });

  it('the import’s own (authored) messages pass through; a missing reason keeps upstream’s text', () => {
    expect(importJobFailureMessage('Import failed: docs/a.md: it could not be read; try again later')).toBe(
      'Import failed: docs/a.md: it could not be read; try again later',
    );
    expect(importJobFailureMessage(undefined)).toBe('Unknown error');
    expect(importJobFailureMessage('')).toBe('Unknown error');
  });
});

describe('wiki-v2 issue 1032: FileTaskProcessor (seam §326)', () => {
  it('its worker is registered with maxStalledCount 0 and a 120 s lock: a stalled import is failed, never run twice', () => {
    expect(Reflect.getMetadata(WORKER_METADATA, FileTaskProcessor)).toEqual({ maxStalledCount: 0, lockDuration: 120_000 });
    expect(IMPORT_JOB_LOCK_MS).toBe(120_000);
  });

  const processor = (row: Record<string, unknown>, processZIpImport: (id: string) => Promise<void> = async () => undefined) => {
    const t = fakeDb(row);
    const storage = { delete: jest.fn(async () => undefined) };
    const p = new FileTaskProcessor(
      { getFileTask: async () => ({ id: row.id, filePath: 'ws/imports/t1/a.zip' }), processZIpImport } as any,
      storage as any,
      {} as any,
      t.db as any,
    );
    const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
    (p as any).logger = logger;
    return { p, t, storage, logger };
  };

  const stalled = { name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' }, failedReason: BULLMQ_STALLED_REASON } as any;

  it('a stall reported while this process still runs the import marks nothing and deletes nothing', async () => {
    let during: { row: Record<string, unknown>; deletes: number } | undefined;
    const { p, t, storage, logger } = processor({ id: 't1', status: 'processing', errorMessage: null }, async (id) => {
      expect(isImportRunLive(id)).toBe(true);
      await p.onFailed(stalled);
      during = { row: { ...t.row }, deletes: storage.delete.mock.calls.length };
    });
    await p.process({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' } } as any);
    expect(during).toEqual({ row: { id: 't1', status: 'processing', errorMessage: null }, deletes: 0 });
    expect(t.statements).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('IMPORT_STALL_IGNORED fileTaskId=t1'));
    expect(isImportRunLive('t1')).toBe(false); // the run ended: the registry forgets it
  });

  it('the run leaves the registry even when it throws, and a later stall is then a failure (compare-and-set)', async () => {
    const { p, t, storage } = processor({ id: 't1', status: 'processing', errorMessage: null }, async () => {
      throw new Error('Import failed: x');
    });
    (p as any).logger.error = jest.fn();
    await expect(p.process({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' } } as any)).rejects.toThrow('Import failed: x');
    expect(isImportRunLive('t1')).toBe(false);
    await p.onFailed(stalled);
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
    expect(storage.delete).toHaveBeenCalledWith('ws/imports/t1/a.zip');
  });

  it("any other failure of a live import is still recorded (the import's own message)", async () => {
    const { p, t, storage } = processor({ id: 't1', status: 'processing', errorMessage: null }, async () => {
      await p.onFailed({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' }, failedReason: 'Import failed: y' } as any);
    });
    await p.process({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' } } as any);
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: 'Import failed: y' });
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('a stalled import job stores the interrupted message on a processing task', async () => {
    const { p, t, storage } = processor({ id: 't1', status: 'processing', errorMessage: null });
    await p.onFailed({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' }, failedReason: BULLMQ_STALLED_REASON } as any);
    expect(t.row).toMatchObject({ status: 'failed', errorMessage: IMPORT_INTERRUPTED_MESSAGE });
    expect(storage.delete).toHaveBeenCalledWith('ws/imports/t1/a.zip');
  });

  it('a failed event for an import that already committed leaves its success in place', async () => {
    const { p, t } = processor({ id: 't1', status: 'success', errorMessage: null });
    await p.onFailed({ name: QueueJob.IMPORT_TASK, data: { fileTaskId: 't1' }, failedReason: BULLMQ_STALLED_REASON } as any);
    expect(t.row).toEqual({ id: 't1', status: 'success', errorMessage: null });
  });
});

describe('wiki-v2 issue 1032: importFailureAction and the live-run registry', () => {
  afterEach(() => endImportRun('t1'));

  it('stall + live in this process → ignore-stall', () => {
    beginImportRun('t1');
    expect(isImportRunLive('t1')).toBe(true);
    expect(importFailureAction(BULLMQ_STALLED_REASON, 't1')).toBe('ignore-stall');
    expect(importFailureAction(`  ${BULLMQ_STALLED_REASON.toUpperCase()} `, 't1')).toBe('ignore-stall');
  });

  it('stall + not live (ended here, or never ran here) → mark-failed', () => {
    expect(importFailureAction(BULLMQ_STALLED_REASON, 't1')).toBe('mark-failed');
    beginImportRun('t1');
    endImportRun('t1');
    expect(isImportRunLive('t1')).toBe(false);
    expect(importFailureAction(BULLMQ_STALLED_REASON, 't1')).toBe('mark-failed');
    beginImportRun('t2');
    expect(importFailureAction(BULLMQ_STALLED_REASON, 't1')).toBe('mark-failed'); // another task's run is not this one
    endImportRun('t2');
  });

  it('any other reason + live → mark-failed, as before', () => {
    beginImportRun('t1');
    for (const reason of ['Import failed: x', undefined, null, '', 'job started more than allowable limit']) {
      expect(importFailureAction(reason, 't1')).toBe('mark-failed');
    }
  });

  it('the liveness check is injectable (pure decision)', () => {
    expect(importFailureAction(BULLMQ_STALLED_REASON, 'x', () => true)).toBe('ignore-stall');
    expect(importFailureAction(BULLMQ_STALLED_REASON, 'x', () => false)).toBe('mark-failed');
  });
});
