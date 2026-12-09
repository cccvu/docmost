import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';
import { PassThrough, Readable } from 'stream';

// As import-zip-admission.spec.ts: import.service pulls an ESM-only module importZip never uses.
jest.mock('../../integrations/import/utils/import-formatter', () => ({}));
jest.mock('./import-admission', () => ({
  ...jest.requireActual('./import-admission'),
  assertImportQueueRoom: jest.fn(async () => undefined),
  insertWithinImportQueue: jest.fn(async (_db: unknown, _scope: unknown, insert: (trx: unknown) => unknown) =>
    insert({
      insertInto: () => ({ values: (v: unknown) => ({ returningAll: () => ({ executeTakeFirst: async () => v }) }) }),
    }),
  ),
}));

import { ImportService } from '../../integrations/import/services/import.service';
import { isMultipartClientFault } from './import-upload-fault';

/**
 * `ImportService.importZip` (seam §147): a body that ends inside the file part is the CLIENT's fault, so the route
 * answers 400 and keeps nothing; a storage failure stays a server failure. The parser's fault is recognized narrowly
 * (the multipart parser's own errors), never from a merely errored or destroyed source: the upload pipeline destroys
 * the source with the STORAGE's error too, and that must not read as a 400.
 */
const unexpectedEnd = () => new Error('Unexpected end of multipart data');
const prematureClose = () =>
  Object.assign(new Error('the request was closed before the multipart data was fully parsed'), {
    code: 'FST_MP_PREMATURE_CLOSE',
    statusCode: 400,
  });

function setup(upload?: (path: string, stream: Readable) => Promise<void>) {
  const storageService = {
    upload: jest.fn(
      upload ??
        (async (_path: string, stream: Readable) => {
          for await (const _ of stream) void _;
        }),
    ),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const fileTaskQueue = { add: jest.fn().mockResolvedValue(undefined) };
  const service = new ImportService({} as any, storageService as any, { insertInto: jest.fn() } as any, fileTaskQueue as any, {} as any);
  const run = (file: Readable) =>
    service.importZip(Promise.resolve({ filename: 'export.zip', file } as any), 'generic', 'user-1', 'space-1', 'ws-1');
  return { storageService, fileTaskQueue, run };
}

/** A part's file stream as the parser hands it over: its 'error' is observed (the parser keeps a listener). */
const filePart = () => new PassThrough().on('error', () => undefined);

const settled = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e) => e,
  );

describe('importZip: a body that ends inside the file part is a 400; a storage failure is not', () => {
  it('the parser already ended the file stream ("Unexpected end of multipart data"): 400, nothing stored', async () => {
    const file = filePart();
    file.destroy(unexpectedEnd());
    await new Promise((r) => setImmediate(r));
    const t = setup();
    const err = await settled(t.run(file));
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as HttpException).message).toBe('The upload ended before the file was complete.');
    expect(t.storageService.upload).not.toHaveBeenCalled();
    expect(t.fileTaskQueue.add).not.toHaveBeenCalled();
  });

  it('the request closed early (FST_MP_PREMATURE_CLOSE) before the upload started: 400, nothing stored', async () => {
    const file = filePart();
    file.destroy(prematureClose());
    await new Promise((r) => setImmediate(r));
    const t = setup();
    expect(await settled(t.run(file))).toBeInstanceOf(BadRequestException);
    expect(t.storageService.upload).not.toHaveBeenCalled();
  });

  it('the body ends mid-upload: the partial object is deleted and the answer is 400', async () => {
    const file = new PassThrough();
    const t = setup(async (_path, stream) => {
      setImmediate(() => {
        file.write('partial');
        setImmediate(() => file.destroy(unexpectedEnd()));
      });
      for await (const _ of stream) void _;
    });
    const err = await settled(t.run(file));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(t.storageService.delete).toHaveBeenCalledWith(t.storageService.upload.mock.calls[0][0]);
    expect(t.fileTaskQueue.add).not.toHaveBeenCalled();
  });

  it('a storage failure with a healthy source is passed through (never 400), the partial deleted', async () => {
    const file = Readable.from([Buffer.alloc(16)]);
    const boom = new Error('Failed to upload file: disk full');
    const t = setup(async () => {
      throw boom;
    });
    expect(await settled(t.run(file))).toBe(boom);
    expect(t.storageService.delete).toHaveBeenCalledTimes(1);
  });

  it('a storage abort that errors the source too (the pipeline destroys it) is still passed through, never 400', async () => {
    const file = new PassThrough();
    const abort = Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    const t = setup(async (_path, stream) => {
      file.write('partial');
      stream.destroy(abort); // the consumer gives up: pipeline() destroys the source with the same error
      await new Promise((r) => setImmediate(r));
      throw new Error(`Failed to upload file: ${abort.message}`);
    });
    const err = await settled(t.run(file));
    expect(err).not.toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('Failed to upload file: Request aborted');
    expect(file.destroyed).toBe(true);
  });

  it('a source destroyed WITHOUT a parser error is not read as the client\'s fault', async () => {
    const file = new PassThrough();
    file.destroy();
    await new Promise((r) => setImmediate(r));
    const t = setup(async (_path, stream) => {
      for await (const _ of stream) void _;
    });
    expect(await settled(t.run(file))).not.toBeInstanceOf(BadRequestException);
  });

  it('a truncated file (the size limit) keeps its 413', async () => {
    const file = Object.assign(Readable.from([Buffer.alloc(16)]), { truncated: true });
    const t = setup();
    expect(await settled(t.run(file))).toBeInstanceOf(PayloadTooLargeException);
  });
});

describe('isMultipartClientFault', () => {
  it.each([
    [unexpectedEnd(), true],
    [prematureClose(), true],
    [Object.assign(new Error('x'), { code: 'FST_PROTO_VIOLATION', statusCode: 400 }), true],
    [Object.assign(new Error('x'), { code: 'FST_FILES_LIMIT', statusCode: 413 }), false],
    [Object.assign(new Error('x'), { statusCode: 400 }), false], // a status alone is not the parser's
    [Object.assign(new Error('Request aborted'), { name: 'AbortError' }), false],
    [Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }), false],
    [null, false],
    [undefined, false],
    ['Unexpected end of multipart data', false],
  ])('%#', (err, expected) => {
    expect(isMultipartClientFault(err)).toBe(expected);
  });
});
