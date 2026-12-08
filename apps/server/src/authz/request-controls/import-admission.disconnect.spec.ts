import { CanActivate, Controller, ExecutionContext, HttpCode, Injectable, Logger, Post, Req, UseGuards } from '@nestjs/common';
import fastifyMultipart from '@fastify/multipart';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { connect, type Socket } from 'net';
import type { AddressInfo } from 'net';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { IMPORT_ADMISSION } from './import-admission.interceptor';
import { ImportAdmissionModule } from './import-admission.module';

/**
 * wiki-v2 #1035 — a client that goes away mid-upload frees its admission slot. The interceptor releases a slot when the
 * handler settles, so this holds only if the multipart stream ENDS (errors) on a client abort: if it hung instead, the
 * user would read 429 `import_in_progress` until the request timeout, and four such aborts would make every zip import
 * 503 `engine_busy`. Real sockets, a real listening Fastify with the real `@fastify/multipart` (as main.ts registers
 * it), and a probe `ImportController.importZip` that reads the upload the way the real one does (`req.file()`, then
 * the file stream to its end).
 */

@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    req.user = { user: { id: String(req.headers['x-user'] ?? 'user-1') }, workspace: { id: 'ws1' } };
    return true;
  }
}

/** Where each request's handler has got to, by `x-key`. */
const phase = new Map<string, 'fields' | 'file' | 'done' | 'failed'>();

@Controller()
class ImportController {
  @UseGuards(FakeAuthGuard)
  @HttpCode(200)
  @Post('pages/import-zip')
  async importZip(@Req() req: any) {
    const key = String(req.headers['x-key']);
    phase.set(key, 'fields');
    try {
      const file = await req.file({ limits: { fields: 3, files: 1 } });
      if (!file) throw new Error('no file');
      phase.set(key, 'file');
      await pipeline(file.file, new Writable({ write: (_c, _e, cb) => cb() }));
      phase.set(key, 'done');
      return { ok: true };
    } catch (err) {
      phase.set(key, 'failed');
      throw err;
    }
  }
}

const BOUNDARY = '----ccc1035';
const preamble = (withFilePart: boolean) =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="spaceId"\r\n\r\nspace-1\r\n` +
  (withFilePart
    ? `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.zip"\r\nContent-Type: application/zip\r\n\r\n` +
      'x'.repeat(4096)
    : `--${BOUNDARY}\r\nContent-Disposition: form-data; name="source"\r\n\r\nnoti`);

describe('zip import admission: a client that disconnects mid-upload frees its slot (wiki-v2 #1035)', () => {
  let app: NestFastifyApplication;
  let port: number;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      imports: [ImportAdmissionModule],
      controllers: [ImportController],
      providers: [FakeAuthGuard],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.register(fastifyMultipart as any);
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await app?.close();
    jest.restoreAllMocks();
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Sends the headers (declaring a 50 MB body) and the first part of the multipart body, and keeps the socket open. */
  function startUpload(key: string, user: string, withFilePart: boolean): Socket {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    sockets.push(socket);
    socket.write(
      `POST /pages/import-zip HTTP/1.1\r\nHost: 127.0.0.1\r\nx-user: ${user}\r\nx-key: ${key}\r\n` +
        `Content-Type: multipart/form-data; boundary=${BOUNDARY}\r\nContent-Length: ${50 * 1024 * 1024}\r\n\r\n` +
        preamble(withFilePart),
    );
    return socket;
  }

  async function waitFor(check: () => boolean, ms = 5_000): Promise<void> {
    const start = performance.now();
    while (!check()) {
      if (performance.now() - start > ms) throw new Error('timed out');
      await sleep(10);
    }
  }

  /** A second request by the same user, with an empty body: admitted means its handler runs (400-ish), never 429. */
  async function statusOfNext(user: string, key: string): Promise<number> {
    const res = await fetch(`http://127.0.0.1:${port}/pages/import-zip`, {
      method: 'POST',
      headers: { 'x-user': user, 'x-key': key, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: `--${BOUNDARY}--\r\n`,
    });
    return res.status;
  }

  it.each([
    ['while the file part streams', true, 'file'],
    ['while the fields are parsed (before the file part)', false, 'fields'],
  ] as const)('an abort %s ends the handler and releases the slot', async (_label, withFilePart, holdPhase) => {
    const user = `user-${holdPhase}`;
    const key = `abort-${holdPhase}`;
    const socket = startUpload(key, user, withFilePart);
    await waitFor(() => phase.get(key) === holdPhase);

    // held: the same user is refused while the first upload runs
    expect(await statusOfNext(user, `${key}-while`)).toBe(429);

    socket.destroy();
    await waitFor(() => phase.get(key) === 'failed');

    // released: the next upload by the same user is admitted (its handler runs)
    await sleep(20);
    expect(await statusOfNext(user, `${key}-after`)).not.toBe(429);
    expect(phase.get(`${key}-after`)).toBeDefined();
  });

  it(`${IMPORT_ADMISSION.global} aborted uploads leave the process admitting`, async () => {
    const keys = Array.from({ length: IMPORT_ADMISSION.global }, (_, i) => `g-${i}`);
    const socks = keys.map((k, i) => startUpload(k, `user-g${i}`, true));
    await waitFor(() => keys.every((k) => phase.get(k) === 'file'));
    expect(await statusOfNext('user-gx', 'g-busy')).toBe(503);
    for (const s of socks) s.destroy();
    await waitFor(() => keys.every((k) => phase.get(k) === 'failed'));
    expect(await statusOfNext('user-gx', 'g-after')).not.toBe(503);
    expect(phase.get('g-after')).toBeDefined();
  });
});
