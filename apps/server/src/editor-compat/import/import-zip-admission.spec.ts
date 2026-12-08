import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Readable } from 'stream';

// `import.service` statically imports `import-formatter`, which pulls the ESM-only `@sindresorhus/slugify` that jest's
// `transformIgnorePatterns` does not transform (as in import.service.spec.ts). importZip never uses it.
jest.mock('../../integrations/import/utils/import-formatter', () => ({}));

// wiki-v2 #1035: the queue-limit queries and the failed-task compare-and-set are pinned on real Postgres
// (import-admission.pg.spec.ts, import-task-failure.pg.spec.ts); here they are stand-ins, so these specs pin what
// importZip does with their answers.
jest.mock('./import-admission', () => ({
  ...jest.requireActual('./import-admission'),
  assertImportQueueRoom: jest.fn(),
  insertWithinImportQueue: jest.fn(),
}));
jest.mock('./import-task-failure', () => ({
  ...jest.requireActual('./import-task-failure'),
  markImportTaskFailed: jest.fn(),
}));

import { ImportService } from '../../integrations/import/services/import.service';
import {
  ImportQueueLimitException,
  assertImportQueueRoom,
  insertWithinImportQueue,
} from './import-admission';
import { markImportTaskFailed } from './import-task-failure';

const precheck = assertImportQueueRoom as jest.MockedFunction<typeof assertImportQueueRoom>;
const lockedInsert = insertWithinImportQueue as jest.MockedFunction<typeof insertWithinImportQueue>;
const markFailed = markImportTaskFailed as jest.MockedFunction<typeof markImportTaskFailed>;

/**
 * wiki-v2 #1035: what `ImportService.importZip` (UPSTREAM_MODIFICATIONS §147) does with the import queue limits, a job
 * that cannot be queued and the Confluence source. Fork-owned, beside the helpers it drives; the #308 truncation spec
 * stays in import.service.spec.ts.
 */

/** A zip upload whose body records whether anything read it. */
function upload() {
  const state = { read: false };
  const file = new Readable({
    read() {
      state.read = true;
      this.push(Buffer.alloc(16));
      this.push(null);
    },
  });
  return { part: { filename: 'export.zip', file } as any, state };
}

function setup() {
  const storageService = {
    upload: jest.fn(async (_path: string, stream: Readable) => {
      for await (const _ of stream) void _;
    }),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const insertedRows: Record<string, unknown>[] = [];
  const trx = {
    insertInto: jest.fn(() => ({
      values: (v: Record<string, unknown>) => ({
        returningAll: () => ({
          executeTakeFirst: async () => {
            insertedRows.push(v);
            return v;
          },
        }),
      }),
    })),
  };
  const db = { insertInto: jest.fn() }; // importZip inserts only through the locked admission's transaction
  const fileTaskQueue = { add: jest.fn().mockResolvedValue(undefined) };
  const service = new ImportService(
    {} as any, // pageRepo
    storageService as any,
    db as any,
    fileTaskQueue as any,
    {} as any, // moduleRef
  );
  return { service, storageService, db, trx, insertedRows, fileTaskQueue };
}

const run = (s: ImportService, part: unknown, source = 'generic') =>
  s.importZip(Promise.resolve(part as any), source, 'user-1', 'space-1', 'ws-1');

let logError: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  precheck.mockResolvedValue(undefined);
  markFailed.mockResolvedValue(true);
});

describe('ImportService.importZip — queue limits, enqueue failure and the Confluence source (wiki-v2 #1035)', () => {
  it('admitted: the task row is inserted inside the locked admission, then the job is queued', async () => {
    const t = setup();
    lockedInsert.mockImplementation(async (_db, _scope, insert) => insert(t.trx as any));
    const { part } = upload();

    const row = (await run(t.service, part)) as Record<string, unknown>;

    expect(precheck).toHaveBeenCalledWith(t.db, { userId: 'user-1', workspaceId: 'ws-1' });
    expect(lockedInsert).toHaveBeenCalledWith(t.db, { userId: 'user-1', workspaceId: 'ws-1' }, expect.any(Function));
    expect(t.insertedRows).toHaveLength(1);
    expect(row).toMatchObject({ type: 'import', status: 'processing', creatorId: 'user-1', workspaceId: 'ws-1', fileSize: 16 });
    expect(t.fileTaskQueue.add).toHaveBeenCalledWith(expect.anything(), { fileTaskId: row.id });
    expect(t.storageService.delete).not.toHaveBeenCalled();
  });

  it('the pre-check refuses before any body byte is read or stored', async () => {
    const t = setup();
    const refusal = new ImportQueueLimitException('user');
    precheck.mockRejectedValue(refusal);
    const { part, state } = upload();

    await expect(run(t.service, part)).rejects.toBe(refusal);

    expect(state.read).toBe(false);
    expect(t.storageService.upload).not.toHaveBeenCalled();
    expect(t.storageService.delete).not.toHaveBeenCalled();
    expect(lockedInsert).not.toHaveBeenCalled();
    expect(t.fileTaskQueue.add).not.toHaveBeenCalled();
  });

  it('the locked check refuses after the stream: the archive just stored is deleted, no row, no job', async () => {
    const t = setup();
    const refusal = new ImportQueueLimitException('workspace');
    lockedInsert.mockRejectedValue(refusal);
    const { part } = upload();

    await expect(run(t.service, part)).rejects.toBe(refusal);

    expect(t.storageService.upload).toHaveBeenCalledTimes(1);
    const storedPath = t.storageService.upload.mock.calls[0][0];
    expect(t.storageService.delete).toHaveBeenCalledWith(storedPath);
    expect(t.fileTaskQueue.add).not.toHaveBeenCalled();
  });

  it('any other failure of the locked insert also deletes the archive and passes the error through', async () => {
    const t = setup();
    const boom = new Error('connection reset');
    lockedInsert.mockRejectedValue(boom);
    const { part } = upload();

    await expect(run(t.service, part)).rejects.toBe(boom);

    expect(t.storageService.delete).toHaveBeenCalledWith(t.storageService.upload.mock.calls[0][0]);
  });

  it('the job cannot be queued: the task is marked failed, the archive deleted, and a coded 503 says nothing was imported', async () => {
    const t = setup();
    lockedInsert.mockImplementation(async (_db, _scope, insert) => insert(t.trx as any));
    t.fileTaskQueue.add.mockRejectedValue(new Error('Connection is closed.'));
    const { part } = upload();

    const err = await run(t.service, part).catch((e) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toEqual({
      message: 'The import could not be queued, so nothing was imported. Try again shortly.',
      code: 'import_not_queued',
    });
    const row = t.insertedRows[0];
    expect(markFailed).toHaveBeenCalledWith(t.db, row.id, 'Import failed: the import could not be queued; try again');
    expect(t.storageService.delete).toHaveBeenCalledWith(row.filePath);
    expect(logError).toHaveBeenCalledWith(expect.stringMatching(/^IMPORT_ENQUEUE_FAILED task=\S+: Connection is closed\.$/));
  });

  it('wiki-v2 issue 1080: marking the task failed fails too: still the coded 503, the archive still deleted, a warning logged', async () => {
    const t = setup();
    lockedInsert.mockImplementation(async (_db, _scope, insert) => insert(t.trx as any));
    t.fileTaskQueue.add.mockRejectedValue(new Error('Connection is closed.'));
    markFailed.mockRejectedValue(new Error('database unavailable'));
    const logWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { part } = upload();

    const err = await run(t.service, part).catch((e) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toEqual({
      message: 'The import could not be queued, so nothing was imported. Try again shortly.',
      code: 'import_not_queued',
    });
    const row = t.insertedRows[0];
    expect(t.storageService.delete).toHaveBeenCalledWith(row.filePath);
    expect(logWarn).toHaveBeenCalledWith(`Failed to mark unqueued import task ${row.id} failed: database unavailable`);
  });

  it('source=confluence is refused 400 before the queue check or any body byte (the Confluence importer is not part of this build)', async () => {
    const t = setup();
    const { part, state } = upload();

    const err = await run(t.service, part, 'confluence').catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe(
      'Confluence import is not available on this server. Import a Notion export or a zip of Markdown and HTML files instead.',
    );
    expect(state.read).toBe(false);
    expect(precheck).not.toHaveBeenCalled();
    expect(t.storageService.upload).not.toHaveBeenCalled();
    expect(t.fileTaskQueue.add).not.toHaveBeenCalled();
  });
});
