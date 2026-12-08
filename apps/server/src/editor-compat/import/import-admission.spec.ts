import { HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import {
  IMPORT_QUEUE,
  IMPORT_QUEUE_LOCK_CLASS,
  ImportQueueLimitException,
  importQueueRefusal,
  insertWithinImportQueue,
} from './import-admission';

/**
 * wiki-v2 #1035: which queued + running imports refuse a new one, and how the refusal is worded. The SQL that counts
 * them (type, status, 24 h window, the workspace lock) is pinned on real Postgres by import-admission.pg.spec.ts.
 */
describe('import queue limits (wiki-v2 #1035)', () => {
  it('one active import per user, ten per workspace', () => {
    expect(IMPORT_QUEUE.perUser).toBe(1);
    expect(IMPORT_QUEUE.perWorkspace).toBe(10);
    expect(IMPORT_QUEUE.activeWindowHours).toBe(24);
  });

  it('admits below both limits', () => {
    expect(importQueueRefusal({ user: 0, workspace: 0 })).toBeNull();
    expect(importQueueRefusal({ user: 0, workspace: IMPORT_QUEUE.perWorkspace - 1 })).toBeNull();
  });

  it("refuses at the user's limit first, naming it", () => {
    const e = importQueueRefusal({ user: 1, workspace: IMPORT_QUEUE.perWorkspace });
    expect(e).toBeInstanceOf(ImportQueueLimitException);
    expect(e?.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(e?.getResponse()).toEqual({
      message: 'You already have an import in progress. Wait for it to finish before starting another.',
      code: 'import_in_progress',
    });
    expect(e?.retryAfterSeconds).toBe(IMPORT_QUEUE.retryAfterSeconds);
  });

  it("refuses at the workspace's limit, naming the number", () => {
    const e = importQueueRefusal({ user: 0, workspace: IMPORT_QUEUE.perWorkspace });
    expect(e?.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(e?.getResponse()).toEqual({
      message:
        'The workspace already has 10 imports queued or running. Wait for one to finish before starting another.',
      code: 'import_queue_full',
    });
    expect(e?.retryAfterSeconds).toBe(IMPORT_QUEUE.retryAfterSeconds);
  });

  it('the workspace lock class is a fork-unique int4', () => {
    expect(IMPORT_QUEUE_LOCK_CLASS).toBe(10351035);
    expect(Number.isInteger(IMPORT_QUEUE_LOCK_CLASS) && IMPORT_QUEUE_LOCK_CLASS < 2 ** 31).toBe(true);
  });

  it.each([
    ['55P03', 'lock_timeout'],
    ['57014', 'statement_timeout'],
    ['40P01', 'deadlock'],
  ])('a %s (%s) in the locked admission is a 503 engine_busy, never a 500', async (code) => {
    const db = { transaction: () => ({ execute: async () => Promise.reject(Object.assign(new Error('busy'), { code })) }) };
    const err = await insertWithinImportQueue(db as any, { userId: 'u', workspaceId: 'w' }, async () => 1).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: 'engine_busy' });
  });

  it('any other error in the locked admission passes through unchanged', async () => {
    const boom = Object.assign(new Error('unique violation'), { code: '23505' });
    const db = { transaction: () => ({ execute: async () => Promise.reject(boom) }) };
    await expect(insertWithinImportQueue(db as any, { userId: 'u', workspaceId: 'w' }, async () => 1)).rejects.toBe(boom);
  });
});
