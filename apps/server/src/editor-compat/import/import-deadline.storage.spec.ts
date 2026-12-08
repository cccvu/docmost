/**
 * wiki-v2 issue 1035: an import's attachment upload stops at the import's deadline. The storage drivers take an
 * optional `signal` on `uploadStream`'s options (UPSTREAM_MODIFICATIONS §337):
 *   - S3: the signal aborts the lib-storage `Upload` (no further part is sent and the multipart upload is aborted; an
 *     import upload's client is destroyed with it, ending its open requests), and the upload rejects at once;
 *   - local: the signal stops the write pipeline (the source stream is destroyed);
 *   - without a signal, both behave as before; the listener is removed once the upload settles.
 * (Azure ignores the signal: it is not a deployment target here.)
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';

const uploads: MockUpload[] = [];
class MockUpload {
  aborted = 0;
  private settle!: { resolve: () => void; reject: (e: Error) => void };
  private readonly done$ = new Promise<void>((resolve, reject) => (this.settle = { resolve, reject }));
  constructor(readonly opts: { params: { Key: string } }) {
    uploads.push(this);
  }
  done(): Promise<void> {
    return this.done$;
  }
  async abort(): Promise<void> {
    this.aborted++;
    this.settle.reject(Object.assign(new Error('Upload aborted.'), { name: 'AbortError' }));
  }
  finish(): void {
    this.settle.resolve();
  }
}
jest.mock('@aws-sdk/lib-storage', () => ({ Upload: jest.fn((opts) => new MockUpload(opts)) }));

import { S3Driver } from '../../integrations/storage/drivers/s3.driver';
import { LocalDriver } from '../../integrations/storage/drivers/local.driver';
import { StorageService } from '../../integrations/storage/storage.service';

const s3 = () =>
  new S3Driver({ region: 'us-east-1', bucket: 'b', credentials: { accessKeyId: 'k', secretAccessKey: 's' } } as never);
const tick = () => new Promise((r) => setImmediate(r));

beforeEach(() => (uploads.length = 0));

describe('wiki-v2 #1035 S3Driver.uploadStream stops at the signal', () => {
  it('an abort aborts the Upload, and the upload rejects', async () => {
    const controller = new AbortController();
    const uploading = s3().uploadStream('ws/files/a.png', Readable.from(['x']), { recreateClient: true, signal: controller.signal });
    await tick();
    expect(uploads).toHaveLength(1);
    expect(uploads[0].aborted).toBe(0);
    controller.abort(new Error('deadline'));
    await expect(uploading).rejects.toThrow('Failed to upload file: Upload aborted.');
    expect(uploads[0].aborted).toBe(1);
  });

  it('a signal that already aborted aborts the Upload before it sends anything', async () => {
    const controller = new AbortController();
    controller.abort(new Error('spent'));
    await expect(s3().uploadStream('ws/files/a.png', Readable.from(['x']), { signal: controller.signal })).rejects.toThrow();
    expect(uploads[0].aborted).toBe(1);
  });

  it('a finished upload is not aborted later, and no listener is left on the signal', async () => {
    const controller = new AbortController();
    const add = jest.spyOn(controller.signal, 'addEventListener');
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    const uploading = s3().uploadStream('ws/files/a.png', Readable.from(['x']), { recreateClient: true, signal: controller.signal });
    await tick();
    uploads[0].finish();
    await uploading;
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    controller.abort(new Error('later'));
    expect(uploads[0].aborted).toBe(0);
  });

  it('without a signal, unchanged', async () => {
    const uploading = s3().uploadStream('ws/files/a.png', Readable.from(['x']));
    await tick();
    uploads[0].finish();
    await expect(uploading).resolves.toBeUndefined();
  });
});

describe('wiki-v2 #1035 LocalDriver.uploadStream stops at the signal', () => {
  let root: string;
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'local-driver-'))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('an abort stops the write and destroys the source; the upload rejects', async () => {
    const source = new Readable({ read() {} }); // a source that never ends on its own (a hung read)
    source.push('first');
    const controller = new AbortController();
    const uploading = new LocalDriver({ storagePath: root }).uploadStream('ws/files/a.bin', source, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 30));
    controller.abort(new Error('deadline'));
    await expect(uploading).rejects.toThrow(/^Failed to upload file: /);
    expect(source.destroyed).toBe(true);
  });

  it('without an abort (or a signal), the file is written as before', async () => {
    const driver = new LocalDriver({ storagePath: root });
    await driver.uploadStream('ws/files/a.txt', Readable.from(['hello']), { signal: new AbortController().signal });
    await driver.uploadStream('ws/files/b.txt', Readable.from(['world']));
    expect(readFileSync(join(root, 'ws/files/a.txt'), 'utf8')).toBe('hello');
    expect(existsSync(join(root, 'ws/files/b.txt'))).toBe(true);
  });
});

describe('wiki-v2 #1035 StorageService.uploadStream passes the signal to its driver', () => {
  it('the options reach the driver as they are', async () => {
    const driver = { uploadStream: jest.fn(async () => undefined) };
    const service = new StorageService(driver as never);
    const signal = new AbortController().signal;
    const stream = Readable.from(['x']);
    await service.uploadStream('k', stream, { recreateClient: true, signal });
    expect(driver.uploadStream).toHaveBeenCalledWith('k', stream, { recreateClient: true, signal });
  });
});
