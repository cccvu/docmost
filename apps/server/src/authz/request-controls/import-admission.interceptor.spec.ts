import { CanActivate, Controller, ExecutionContext, HttpCode, Injectable, Logger, Post, Req, UseGuards } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { IMPORT_QUEUE, ImportQueueLimitException } from '../../editor-compat/import/import-admission';
import { IMPORT_ADMISSION } from './import-admission.interceptor';
import { ImportAdmissionModule } from './import-admission.module';

/**
 * wiki-v2 #1035 — the zip import upload admission on a real Nest + Fastify app. The probe controller is named and
 * shaped like the real one (`ImportController.importZip`, which reads the upload itself), and the module under test is
 * the real `ImportAdmissionModule`. A handler that ran is a handler that read the body: the refusals must come before.
 */

/** The real JwtAuthGuard's contract: an authenticated request carries `req.user = { user, workspace }`. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    req.user = { user: { id: String(req.headers['x-user'] ?? 'user-1') }, workspace: { id: 'ws1' } };
    return true;
  }
}

type Outcome = 'ok' | 'fail' | 'queue-full';

/** Handlers in progress (reading and storing the upload), by request key: each waits for `finish(key, outcome)`. */
const working = new Map<string, (o: Outcome) => void>();
const ran: string[] = [];
const finish = (key: string, outcome: Outcome = 'ok') => working.get(key)?.(outcome);

async function work(req: { headers: Record<string, unknown> }, user: { id: string }) {
  const key = String(req.headers['x-key']);
  ran.push(key);
  const outcome = await new Promise<Outcome>((r) => working.set(key, r));
  working.delete(key);
  if (outcome === 'fail') throw new Error('storage upload failed');
  if (outcome === 'queue-full') throw new ImportQueueLimitException('workspace');
  return { id: key, creatorId: user.id };
}

@Controller()
class ImportController {
  @UseGuards(FakeAuthGuard)
  @HttpCode(200)
  @Post('pages/import-zip')
  importZip(@Req() req: any, @AuthUser() user: { id: string }) {
    return work(req, user);
  }

  @UseGuards(FakeAuthGuard)
  @HttpCode(200)
  @Post('pages/import')
  importPage(@Req() req: any, @AuthUser() user: { id: string }) {
    return work(req, user);
  }
}

describe('zip import upload admission (wiki-v2 #1035)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      imports: [ImportAdmissionModule],
      controllers: [ImportController],
      providers: [FakeAuthGuard],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    for (const k of [...working.keys()]) finish(k);
    await settle();
    ran.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  const settle = () => new Promise((r) => setTimeout(r, 20));

  /** Dispatch now (light-my-request's chain only starts when it is awaited or `then`ed). */
  function post(path: string, key: string, user: string) {
    return Promise.resolve(app.inject({ method: 'POST', url: path, headers: { 'x-user': user, 'x-key': key } }));
  }

  /**
   * Start a request and wait until its handler is running (it holds its slot until `finish`). The response is
   * wrapped, so awaiting `hold` does not also wait for it.
   */
  async function hold(key: string, user: string, path = '/pages/import-zip') {
    const response = post(path, key, user);
    for (let i = 0; i < 100 && !working.has(key); i++) await settle();
    expect(working.has(key)).toBe(true);
    return { response };
  }

  it('one upload per principal: a second concurrent one is refused 429 before its handler runs', async () => {
    const first = await hold('a1', 'user-a');
    const second = await post('/pages/import-zip', 'a2', 'user-a');
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBe(String(IMPORT_QUEUE.retryAfterSeconds));
    expect(second.json()).toMatchObject({
      code: 'import_in_progress',
      message: 'You already have an import in progress. Wait for it to finish before starting another.',
    });
    expect(ran).toEqual(['a1']); // the refused request's handler never read its body

    // another user is admitted meanwhile
    const other = await hold('b1', 'user-b');
    finish('b1');
    expect((await other.response).statusCode).toBe(200);

    finish('a1');
    expect((await first.response).json()).toEqual({ id: 'a1', creatorId: 'user-a' });
    const again = await hold('a3', 'user-a'); // released once the handler finished
    finish('a3');
    expect((await again.response).statusCode).toBe(200);
  });

  it(`at most ${IMPORT_ADMISSION.global} uploads per process: the next is 503 engine_busy with Retry-After until one ends`, async () => {
    expect(IMPORT_ADMISSION.global).toBe(4);
    const holders = [];
    for (let i = 0; i < IMPORT_ADMISSION.global; i++) holders.push(await hold(`g${i}`, `user-g${i}`));
    const refused = await post('/pages/import-zip', 'gx', 'user-gx');
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['retry-after']).toBe(String(IMPORT_ADMISSION.retryAfterSeconds));
    expect(refused.json()).toMatchObject({ code: 'engine_busy' });
    expect(refused.json().message).toContain(`${IMPORT_ADMISSION.global} imports`);
    expect(ran).not.toContain('gx');

    finish('g0');
    await holders[0].response;
    const admitted = await hold('gy', 'user-gx');
    finish('gy');
    expect((await admitted.response).statusCode).toBe(200);
  });

  it("a handler that fails releases its principal's slot", async () => {
    const failing = await hold('f1', 'user-f');
    finish('f1', 'fail');
    expect((await failing.response).statusCode).toBe(500);
    const next = await hold('f2', 'user-f');
    finish('f2');
    expect((await next.response).statusCode).toBe(200);
  });

  it("the queue limit's 429 from the handler carries its Retry-After, and releases the slot", async () => {
    const full = await hold('q1', 'user-q');
    finish('q1', 'queue-full');
    const res = await full.response;
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe(String(IMPORT_QUEUE.retryAfterSeconds));
    expect(res.json()).toMatchObject({ code: 'import_queue_full' });
    const next = await hold('q2', 'user-q');
    finish('q2');
    expect((await next.response).statusCode).toBe(200);
  });

  it('the single-file import is not governed', async () => {
    const zip = await hold('s1', 'user-s');
    const single = await hold('s2', 'user-s', '/pages/import');
    finish('s2');
    expect((await single.response).statusCode).toBe(200);
    finish('s1');
    expect((await zip.response).statusCode).toBe(200);
  });
});
