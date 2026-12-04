// The processor's service is a double here (its graph pulls ESM-only packages jest does not transform).
jest.mock('../../integrations/import/services/file-import-task.service', () => ({ FileImportTaskService: class {} }));

import 'reflect-metadata';
import { WORKER_METADATA } from '@nestjs/bullmq/dist/bull.constants';
import { FileTaskProcessor } from '../../integrations/import/processors/file-task.processor';
import { QueueJob } from '../../integrations/queue/constants';
import {
  BULLMQ_STALLED_REASON,
  IMPORT_INTERRUPTED_MESSAGE,
  importJobFailureMessage,
  markImportTaskFailed,
} from './import-task-failure';

/**
 * wiki-v2 issue 1032: how a failed zip import job is recorded (UPSTREAM_MODIFICATIONS §326).
 *   - the processor's worker never re-runs a stalled job (`maxStalledCount: 0`, read back from the decorator's
 *     metadata as @nestjs/bullmq hands it to the Worker);
 *   - a failure only ever replaces `processing` (a compare-and-set: a committed `success` is never overwritten);
 *   - BullMQ's stall reason is stored as a sentence for the user; the import's own messages pass through.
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
  it('its worker is registered with maxStalledCount 0: a stalled import is failed, never run twice', () => {
    expect(Reflect.getMetadata(WORKER_METADATA, FileTaskProcessor)).toEqual({ maxStalledCount: 0 });
  });

  const processor = (row: Record<string, unknown>) => {
    const t = fakeDb(row);
    const storage = { delete: jest.fn(async () => undefined) };
    const p = new FileTaskProcessor(
      { getFileTask: async () => ({ id: row.id, filePath: 'ws/imports/t1/a.zip' }) } as any,
      storage as any,
      {} as any,
      t.db as any,
    );
    (p as any).logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn() };
    return { p, t, storage };
  };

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
