import { HttpStatus } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import fastifyMultipart from '@fastify/multipart';
import { PassThrough, Writable } from 'stream';
import { pipeline } from 'stream/promises';

// Factory mocks (as in authz/mode/workspace-ability-http.spec.ts) keep the controller's import graph off the
// database, storage drivers, queues and JWT config. Each is replaced by a value below.
jest.mock('../../core/attachment/services/attachment.service', () => ({
  __esModule: true,
  AttachmentService: class AttachmentService {},
}));
jest.mock('../../integrations/storage/storage.service', () => ({
  __esModule: true,
  StorageService: class StorageService {},
}));
jest.mock('@docmost/db/repos/page/page.repo', () => ({ __esModule: true, PageRepo: class PageRepo {} }));
jest.mock('@docmost/db/repos/attachment/attachment.repo', () => ({
  __esModule: true,
  AttachmentRepo: class AttachmentRepo {},
}));
jest.mock('@docmost/db/repos/space/space-member.repo', () => ({
  __esModule: true,
  SpaceMemberRepo: class SpaceMemberRepo {},
}));
jest.mock('../../integrations/environment/environment.service', () => ({
  __esModule: true,
  EnvironmentService: class EnvironmentService {},
}));
jest.mock('../../core/auth/services/token.service', () => ({ __esModule: true, TokenService: class TokenService {} }));
jest.mock('../../core/page/page-access/page-access.service', () => ({
  __esModule: true,
  PageAccessService: class PageAccessService {},
}));

import { AttachmentController } from '../../core/attachment/attachment.controller';
import { ShareService } from '../../core/share/share.service';
import { AttachmentService } from '../../core/attachment/services/attachment.service';
import { StorageService } from '../../integrations/storage/storage.service';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { AttachmentRepo } from '@docmost/db/repos/attachment/attachment.repo';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { TokenService } from '../../core/auth/services/token.service';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { AUDIT_SERVICE } from '../../integrations/audit/audit.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import WorkspaceAbilityFactory from '../../core/casl/abilities/workspace-ability.factory';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { createByteCountingStream } from '../../common/helpers/utils';

/**
 * #1025 (wiki-v2): a malformed multipart body must SETTLE an upload request, never hang it. NOT upstream code.
 *
 * `@fastify/busboy` < 3.2.7 emits neither `finish` nor `error` for two small bodies, so `req.file()` never
 * resolves and the handler leaks until the process restarts, even after the client disconnects:
 *   - GHSA-pvmq-3jr9-v5qh (fixed 3.2.6): a part whose header block is cut off by the next boundary;
 *   - GHSA-5mv5-vr5f-hmvr (fixed 3.2.7): a skipped last part holding >= 64 KiB, closing delimiter in the same chunk;
 *   - GHSA-wh8h-qr34-3rj3 (fixed 3.2.6): a body ending inside a part skipped past the parts limit threw an
 *     unhandled `'error'` on the skipped part stream.
 * The root `pnpm.overrides["@fastify/busboy"]` pins the parser for every `req.file()` route (files/upload,
 * attachments/upload-image, pages/import, pages/import-zip). This boots the REAL upstream AttachmentController
 * with `@fastify/multipart` registered as main.ts registers it and drives `POST /files/upload`; each case races a
 * short deadline, so a hang is a red test rather than a stuck run.
 */
const USER = { id: '0198c2a1-0000-7000-8000-000000000001', role: 'member' };
const WORKSPACE = { id: '0198c2a1-0000-7000-8000-0000000000aa' };
const PAGE_ID = '0198c2a1-7b3e-7c6d-9f10-2a3b4c5d6e7f';
const BOUNDARY = 'x1025boundary';
const SETTLE_MS = 3_000;

function settleWithin<T>(p: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}: the request did not settle within ${SETTLE_MS} ms (hung parser)`)),
      SETTLE_MS,
    );
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

describe('native upload settles on malformed multipart bodies (#1025: busboy pvmq / 5mv5 / wh8h)', () => {
  let app: NestFastifyApplication;
  // Consume the file stream as the real service does (`skipBuffer: true`): createByteCountingStream, then the
  // storage driver's pipeline (local.driver.ts). A plain toBuffer() would hide a hang in that consumer.
  const uploadFile = jest.fn(async ({ filePromise }: { filePromise: any }) => {
    const { stream } = createByteCountingStream(filePromise.file);
    await pipeline(stream, new Writable({ write: (_chunk, _enc, cb) => cb() }));
    return { id: 'att-1025', fileName: 'a.txt' };
  });
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AttachmentController],
      providers: [
        { provide: AttachmentService, useValue: { uploadFile } },
        { provide: StorageService, useValue: {} },
        { provide: WorkspaceAbilityFactory, useValue: {} },
        { provide: SpaceAbilityFactory, useValue: {} },
        { provide: PageRepo, useValue: { findById: async (id: string) => ({ id, spaceId: 'sp-1' }) } },
        { provide: AttachmentRepo, useValue: {} },
        { provide: EnvironmentService, useValue: { getFileUploadSizeLimit: () => '50mb' } },
        { provide: TokenService, useValue: {} },
        { provide: PageAccessService, useValue: { validateCanEdit: async () => undefined } },
        { provide: AUDIT_SERVICE, useValue: { log: jest.fn() } },
        { provide: ShareService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = { user: USER, workspace: WORKSPACE };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    await app.register(fastifyMultipart as any); // as main.ts: no plugin options
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    process.on('uncaughtException', onUncaught);
  });

  afterAll(async () => {
    process.off('uncaughtException', onUncaught);
    await app?.close();
  });

  beforeEach(() => {
    uploadFile.mockClear();
    uncaught.length = 0;
  });

  const post = (payload: Buffer | string) =>
    app.inject({
      method: 'POST',
      url: '/files/upload',
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload,
    });

  it('control: a well-formed upload still reaches the service (200)', async () => {
    const body =
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="pageId"\r\n\r\n${PAGE_ID}\r\n` +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n` +
      `Content-Type: text/plain\r\n\r\nhello\r\n--${BOUNDARY}--\r\n`;
    const res = await settleWithin(post(body), 'well-formed');
    expect(res.statusCode).toBe(HttpStatus.OK);
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it('GHSA-pvmq-3jr9-v5qh: a part whose headers are cut off by the next boundary settles with a 400', async () => {
    const body = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n--${BOUNDARY}--\r\n`;
    expect(body.length).toBeLessThan(120);
    const res = await settleWithin(post(body), 'pvmq');
    expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('GHSA-5mv5-vr5f-hmvr: a skipped last part holding >= 64 KiB, closing delimiter in the same chunk, settles', async () => {
    // No Content-Disposition, so busboy skips the part; 70 000 bytes fill the skipped stream's 64 KiB buffer.
    const body = Buffer.concat([
      Buffer.from(`--${BOUNDARY}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.alloc(70_000, 0x61),
      Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
    ]);
    const res = await settleWithin(post(body), '5mv5');
    expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('a body that ends inside the file part settles (the streaming consumer sees the parser error)', async () => {
    // Complete Content-Length, no closing boundary: multipart destroys the file stream with "Unexpected end of
    // multipart data" while the handler awaits its page checks, before the service attaches its consumer.
    const body =
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="pageId"\r\n\r\n${PAGE_ID}\r\n` +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n` +
      `Content-Type: text/plain\r\n\r\nhello partial`;
    const res = await settleWithin(post(body), 'truncated file part');
    expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST);
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it('createByteCountingStream errors on a source destroyed before it is wrapped (a client disconnect)', async () => {
    const source = new PassThrough();
    source.write('partial');
    source.destroy();
    await new Promise((r) => setImmediate(r));
    const { stream } = createByteCountingStream(source);
    const consumed = pipeline(stream, new Writable({ write: (_chunk, _enc, cb) => cb() }));
    await expect(settleWithin(consumed, 'destroyed source')).rejects.toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
    });
  });

  it('GHSA-wh8h-qr34-3rj3: a body ending inside a part skipped past the parts limit settles, no unhandled error', async () => {
    // The default parts limit is 1000 (the route sets only fileSize/fields/files), so part 1001 is skipped by the
    // parts limit; the body ends inside it, with no closing delimiter.
    const field = (n: number) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="f${n}"\r\n\r\nv\r\n`;
    const body =
      Array.from({ length: 1000 }, (_, i) => field(i)).join('') +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="last"\r\n\r\nvvvv`;
    const res = await settleWithin(post(body), 'wh8h');
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    await new Promise((r) => setImmediate(r));
    expect(uncaught).toEqual([]);
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
