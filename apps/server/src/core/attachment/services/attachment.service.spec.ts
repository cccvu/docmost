import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import * as fs from 'fs-extra';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { AttachmentService } from './attachment.service';
import { StorageService } from '../../../integrations/storage/storage.service';
import { LocalDriver } from '../../../integrations/storage/drivers/local.driver';

/**
 * CCC #308: an oversize upload is TRUNCATED by @fastify/multipart at the `fileSize` cap (busboy sets
 * `file.truncated = true` and ends the stream cleanly, without erroring it). Recording
 * `fileSize = getBytesRead()` (the truncated byte count) and persisting the row would return a corrupted
 * attachment as a 200 success. `uploadFile` fails CLOSED: on `.truncated` it deletes the partial object
 * and throws 413, before any DB row or index job is created.
 *
 * The unit under test is the guard; that busboy actually sets `.truncated` at the correct boundary is
 * a library invariant covered end-to-end by the platform's real-parser integration test.
 */
describe('AttachmentService — #308 oversize upload fails closed (413), never truncate-and-succeed', () => {
  function makeService(storageService: any, attachmentRepo: any, attachmentQueue: any) {
    return new AttachmentService(
      storageService,
      attachmentRepo,
      {} as any, // userRepo
      {} as any, // workspaceRepo
      {} as any, // spaceRepo
      {} as any, // db
      attachmentQueue,
    );
  }

  /** A fake @fastify/multipart file whose stream is flagged truncated (the cap was hit). */
  function truncatedFile() {
    const stream = Readable.from([Buffer.alloc(16)]) as Readable & { truncated?: boolean };
    stream.truncated = true;
    return { filename: 'big.bin', file: stream };
  }

  it('deletes the partial object and throws PayloadTooLargeException; no row, no index job', async () => {
    const storageService = {
      upload: jest.fn().mockResolvedValue(undefined), // pipeline resolves — the truncated stream ends cleanly
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const attachmentRepo = { insertAttachment: jest.fn(), updateAttachment: jest.fn(), findById: jest.fn() };
    const attachmentQueue = { add: jest.fn() };
    const service = makeService(storageService, attachmentRepo, attachmentQueue);

    await expect(
      service.uploadFile({
        filePromise: Promise.resolve(truncatedFile() as any),
        pageId: 'page-1',
        userId: 'user-1',
        spaceId: 'space-1',
        workspaceId: 'ws-1',
      }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    // The partial object is removed (cleanup), and NOTHING durable is created.
    expect(storageService.delete).toHaveBeenCalledTimes(1);
    expect(attachmentRepo.insertAttachment).not.toHaveBeenCalled();
    expect(attachmentRepo.updateAttachment).not.toHaveBeenCalled();
    expect(attachmentQueue.add).not.toHaveBeenCalled();
  });

  it('deletes the partial object and rethrows when the storage write itself fails mid-stream', async () => {
    const boom = new Error('connection reset');
    const storageService = {
      upload: jest.fn().mockRejectedValue(boom), // uploadToDrive wraps this as BadRequestException
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const attachmentRepo = { insertAttachment: jest.fn(), updateAttachment: jest.fn(), findById: jest.fn() };
    const attachmentQueue = { add: jest.fn() };
    const service = makeService(storageService, attachmentRepo, attachmentQueue);

    await expect(
      service.uploadFile({
        filePromise: Promise.resolve(truncatedFile() as any),
        pageId: 'page-1',
        userId: 'user-1',
        spaceId: 'space-1',
        workspaceId: 'ws-1',
      }),
    ).rejects.toThrow();

    expect(storageService.delete).toHaveBeenCalledTimes(1);
    expect(attachmentRepo.insertAttachment).not.toHaveBeenCalled();
    expect(attachmentQueue.add).not.toHaveBeenCalled();
  });

  /**
   * CCC #308, CCC #1462: on the OVERWRITE path (`attachmentId` set, e.g. a diagram re-save or a `/v1`
   * upload with `?attachmentId=`) the upload is staged at a temp key and copied over the row's
   * `filePath` only after a complete in-limit upload. A truncated, failed or half-copied re-save must
   * leave the served object's bytes and the row untouched, and never leave the temp key behind.
   */
  const EXISTING_PATH = 'ws-1/files/att-1/diagram.pdf';
  const ORIGINAL = Buffer.from('original-bytes');

  function existingPdfAttachment() {
    return { id: 'att-1', pageId: 'page-1', fileExt: '.pdf', workspaceId: 'ws-1', filePath: EXISTING_PATH };
  }

  function multipartFile(bytes: Buffer, opts: { truncated?: boolean; filename?: string } = {}) {
    const stream = Readable.from([bytes]) as Readable & { truncated?: boolean };
    if (opts.truncated) stream.truncated = true;
    return { filename: opts.filename ?? 'diagram.pdf', file: stream };
  }

  /** In-memory storage: upload consumes the stream, copy throws on a missing source, delete removes. */
  function memoryStorage() {
    const objects = new Map<string, Buffer>([[EXISTING_PATH, ORIGINAL]]);
    const uploadedKeys: string[] = [];
    const ctl = { failUpload: false, failCopy: false, failDelete: false };
    const consume = async (key: string, content: Buffer | Readable) => {
      uploadedKeys.push(key);
      if (Buffer.isBuffer(content)) {
        objects.set(key, content);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of content) chunks.push(Buffer.from(chunk));
      // A mid-stream failure leaves a partial object behind, as a real driver can.
      objects.set(key, ctl.failUpload ? Buffer.concat(chunks).subarray(0, 1) : Buffer.concat(chunks));
      if (ctl.failUpload) throw new Error('connection reset');
    };
    const storageService = {
      objects,
      uploadedKeys,
      ctl,
      upload: jest.fn(consume),
      uploadStream: jest.fn(consume),
      copy: jest.fn(async (from: string, to: string) => {
        if (ctl.failCopy) throw new Error('copy failed');
        const src = objects.get(from);
        if (!src) throw new Error(`NoSuchKey: ${from}`);
        objects.set(to, Buffer.from(src));
      }),
      delete: jest.fn(async (key: string) => {
        if (ctl.failDelete) throw new Error('delete failed');
        objects.delete(key);
      }),
    };
    return storageService;
  }

  function overwriteRepo() {
    return {
      insertAttachment: jest.fn(),
      updateAttachment: jest.fn(async (patch: { fileSize: number }) => ({ ...existingPdfAttachment(), ...patch })),
      findById: jest.fn().mockResolvedValue(existingPdfAttachment()),
    };
  }

  function overwrite(service: AttachmentService, file: ReturnType<typeof multipartFile>, attachmentId = 'att-1') {
    return service.uploadFile({
      filePromise: Promise.resolve(file as any),
      pageId: 'page-1',
      userId: 'user-1',
      spaceId: 'space-1',
      workspaceId: 'ws-1',
      attachmentId,
    });
  }

  const tmpKeys = (objects: Map<string, Buffer>) => [...objects.keys()].filter((k) => k.includes('/tmp-'));

  it('on OVERWRITE, a truncated upload throws 413, keeps the original bytes, deletes the temp key, never copies', async () => {
    const storage = memoryStorage();
    const repo = overwriteRepo();
    const queue = { add: jest.fn() };
    const service = makeService(storage, repo, queue);

    await expect(overwrite(service, multipartFile(Buffer.from('x'.repeat(64)), { truncated: true }))).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );

    expect(storage.objects.get(EXISTING_PATH)).toEqual(ORIGINAL);
    expect(storage.uploadedKeys).toHaveLength(1);
    expect(storage.uploadedKeys[0]).not.toBe(EXISTING_PATH);
    expect(storage.uploadedKeys[0]).toMatch(/^ws-1\/files\/att-1\/tmp-[0-9a-f-]+\.pdf$/);
    expect(storage.delete).toHaveBeenCalledWith(storage.uploadedKeys[0]);
    expect(tmpKeys(storage.objects)).toEqual([]);
    expect(storage.copy).not.toHaveBeenCalled();
    expect(repo.updateAttachment).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('on OVERWRITE, a failed copy keeps the original, deletes the temp key and propagates the error', async () => {
    const storage = memoryStorage();
    storage.ctl.failCopy = true;
    const repo = overwriteRepo();
    const queue = { add: jest.fn() };
    const service = makeService(storage, repo, queue);

    await expect(overwrite(service, multipartFile(Buffer.from('new-bytes')))).rejects.toThrow('copy failed');

    expect(storage.objects.get(EXISTING_PATH)).toEqual(ORIGINAL);
    expect(storage.copy).toHaveBeenCalledWith(storage.uploadedKeys[0], EXISTING_PATH);
    expect(tmpKeys(storage.objects)).toEqual([]);
    expect(repo.updateAttachment).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('on OVERWRITE, a mid-stream storage failure rethrows, keeps the original and deletes the partial temp object', async () => {
    const storage = memoryStorage();
    storage.ctl.failUpload = true;
    const repo = overwriteRepo();
    const queue = { add: jest.fn() };
    const service = makeService(storage, repo, queue);

    await expect(overwrite(service, multipartFile(Buffer.from('new-bytes')))).rejects.toThrow();

    expect(storage.objects.get(EXISTING_PATH)).toEqual(ORIGINAL);
    expect(storage.uploadedKeys[0]).not.toBe(EXISTING_PATH);
    expect(tmpKeys(storage.objects)).toEqual([]);
    expect(storage.copy).not.toHaveBeenCalled();
    expect(repo.updateAttachment).not.toHaveBeenCalled();
  });

  it('on OVERWRITE, a failed cleanup delete after truncation still throws 413 and keeps the original', async () => {
    const storage = memoryStorage();
    storage.ctl.failDelete = true;
    const repo = overwriteRepo();
    const service = makeService(storage, repo, { add: jest.fn() });

    await expect(overwrite(service, multipartFile(Buffer.from('x'.repeat(64)), { truncated: true }))).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );

    expect(storage.objects.get(EXISTING_PATH)).toEqual(ORIGINAL);
    expect(storage.copy).not.toHaveBeenCalled();
    expect(repo.updateAttachment).not.toHaveBeenCalled();
  });

  it('on OVERWRITE, a complete in-limit upload replaces the bytes at the row filePath and updates fileSize', async () => {
    const storage = memoryStorage();
    const repo = overwriteRepo();
    const queue = { add: jest.fn() };
    const service = makeService(storage, repo, queue);

    const first = Buffer.from('first-save');
    const second = Buffer.from('second-save-longer');
    await overwrite(service, multipartFile(first));
    expect(storage.objects.get(EXISTING_PATH)).toEqual(first);
    await overwrite(service, multipartFile(second));

    expect(storage.objects.get(EXISTING_PATH)).toEqual(second);
    expect(repo.updateAttachment).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileSize: second.length }),
      'att-1',
    );
    const [k1, k2] = storage.uploadedKeys;
    expect(k1).not.toBe(k2);
    expect([k1, k2]).not.toContain(EXISTING_PATH);
    expect(storage.copy).toHaveBeenNthCalledWith(1, k1, EXISTING_PATH);
    expect(storage.copy).toHaveBeenNthCalledWith(2, k2, EXISTING_PATH);
    expect(tmpKeys(storage.objects)).toEqual([]);
    expect(queue.add).toHaveBeenCalledTimes(2);
  });

  it('on OVERWRITE under a different file name, the bytes land at the row filePath, not a path built from the new name', async () => {
    const storage = memoryStorage();
    const repo = overwriteRepo();
    const service = makeService(storage, repo, { add: jest.fn() });
    const bytes = Buffer.from('renamed-save');

    await overwrite(service, multipartFile(bytes, { filename: 'renamed.pdf' }));

    expect(storage.objects.get(EXISTING_PATH)).toEqual(bytes);
    expect(storage.objects.has('ws-1/files/att-1/renamed.pdf')).toBe(false);
    expect(storage.copy).toHaveBeenCalledWith(storage.uploadedKeys[0], EXISTING_PATH);
    expect(tmpKeys(storage.objects)).toEqual([]);
  });

  it('on OVERWRITE, a failed temp delete after a successful copy still completes the overwrite', async () => {
    const storage = memoryStorage();
    storage.ctl.failDelete = true;
    const repo = overwriteRepo();
    const service = makeService(storage, repo, { add: jest.fn() });
    const bytes = Buffer.from('new-bytes');

    await expect(overwrite(service, multipartFile(bytes))).resolves.toEqual(
      expect.objectContaining({ fileSize: bytes.length }),
    );

    expect(storage.objects.get(EXISTING_PATH)).toEqual(bytes);
    expect(storage.delete).toHaveBeenCalledWith(storage.uploadedKeys[0]);
    expect(repo.updateAttachment).toHaveBeenCalledTimes(1);
  });

  it('on OVERWRITE, the temp key sits under the row id and drops an extension that is not URL-safe', async () => {
    const storage = memoryStorage();
    const repo = overwriteRepo();
    repo.findById.mockResolvedValue({ ...existingPdfAttachment(), fileExt: '.we_ird' });
    const service = makeService(storage, repo, { add: jest.fn() });

    await overwrite(service, multipartFile(Buffer.from('odd'), { filename: 'diagram.we_ird' }), 'ATT-1');

    expect(storage.uploadedKeys[0]).toMatch(/^ws-1\/files\/att-1\/tmp-[0-9a-f-]+$/);
    expect(tmpKeys(storage.objects)).toEqual([]);
  });

  it.each([
    ['another attachment folder', 'ws-1/files/att-2/diagram.pdf'],
    ['another workspace', 'ws-2/files/att-1/diagram.pdf'],
    ['a non-file folder', 'ws-1/avatars/att-1/diagram.pdf'],
    ['a sibling id sharing the prefix', 'ws-1/files/att-10/diagram.pdf'],
  ])('on OVERWRITE, a row whose filePath sits in %s is refused before any upload or copy', async (_label, filePath) => {
    const storage = memoryStorage();
    const repo = overwriteRepo();
    repo.findById.mockResolvedValue({ ...existingPdfAttachment(), filePath });
    const service = makeService(storage, repo, { add: jest.fn() });

    await expect(overwrite(service, multipartFile(Buffer.from('new')))).rejects.toBeInstanceOf(BadRequestException);

    expect(storage.uploadedKeys).toEqual([]);
    expect(storage.copy).not.toHaveBeenCalled();
    expect(storage.objects.get(EXISTING_PATH)).toEqual(ORIGINAL);
    expect(repo.updateAttachment).not.toHaveBeenCalled();
  });

  it('on OVERWRITE against the real local driver, a truncated re-save keeps the file and a complete one replaces it', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'attachment-overwrite-'));
    try {
      await fs.outputFile(join(root, EXISTING_PATH), ORIGINAL);
      const storage = new StorageService(new LocalDriver({ storagePath: root }));
      const service = makeService(storage, overwriteRepo(), { add: jest.fn() });
      const folder = join(root, 'ws-1/files/att-1');

      await expect(overwrite(service, multipartFile(Buffer.from('x'.repeat(64)), { truncated: true }))).rejects.toBeInstanceOf(
        PayloadTooLargeException,
      );
      expect(await fs.readFile(join(root, EXISTING_PATH))).toEqual(ORIGINAL);
      expect(await fs.readdir(folder)).toEqual(['diagram.pdf']);

      const bytes = Buffer.from('new-bytes');
      await overwrite(service, multipartFile(bytes));
      expect(await fs.readFile(join(root, EXISTING_PATH))).toEqual(bytes);
      expect(await fs.readdir(folder)).toEqual(['diagram.pdf']);
    } finally {
      await fs.remove(root);
    }
  });

  it('a FRESH upload writes straight to its filePath, never copies, and inserts the row', async () => {
    const storage = memoryStorage();
    const repo = {
      insertAttachment: jest.fn(async (row: any) => row),
      updateAttachment: jest.fn(),
      findById: jest.fn(),
    };
    const service = makeService(storage, repo, { add: jest.fn() });
    const bytes = Buffer.from('fresh-bytes');

    await service.uploadFile({
      filePromise: Promise.resolve(multipartFile(bytes, { filename: 'fresh.bin' }) as any),
      pageId: 'page-1',
      userId: 'user-1',
      spaceId: 'space-1',
      workspaceId: 'ws-1',
    });

    expect(storage.uploadedKeys).toHaveLength(1);
    const [key] = storage.uploadedKeys;
    expect(key).toMatch(/^ws-1\/files\/[0-9a-f-]+\/fresh\.bin$/);
    expect(storage.objects.get(key)).toEqual(bytes);
    expect(storage.copy).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(repo.insertAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: key, fileSize: bytes.length }),
      undefined,
    );
  });
});
