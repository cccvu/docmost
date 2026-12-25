import {
  CanActivate,
  Controller,
  ExecutionContext,
  HttpCode,
  HttpStatus,
  Injectable,
  Post,
  UseGuards,
} from '@nestjs/common';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { PlatformAuditClient, AuditIngestEvent } from '../audit/platform-audit.client';
import { ApiAccessAuditService } from './api-access-audit.service';
import { ApiAccessAuditInterceptor } from './api-access-audit.interceptor';
import { PrincipalRateLimitInterceptor } from './principal-rate-limit.interceptor';

/**
 * Wiring + composition fitness for the #467 request controls — NOT upstream Docmost code.
 *
 * A source pin guards the seam-#4 registration + ORDER (dropping an interceptor would disable a control, moving
 * the rate limiter outside the access audit would stop 429s being audited, and stamping the audit actor after the
 * purge interceptor would leave its audit rows without an actor, each with the suite otherwise green), and an integration test proves the load-bearing composition property: an authenticated `/api`
 * request over the per-principal limit is BOTH rejected (429) AND audited — because the audit interceptor
 * wraps the rate-limit interceptor and observes the 429 it raises.
 */
describe('request-controls wiring (#467) — app.module.ts source pin', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'app.module.ts'), 'utf8');

  it('registers both interceptors as global APP_INTERCEPTORs and imports them', () => {
    expect(src).toMatch(/provide:\s*APP_INTERCEPTOR,\s*useClass:\s*ApiAccessAuditInterceptor/);
    expect(src).toMatch(/provide:\s*APP_INTERCEPTOR,\s*useClass:\s*PrincipalRateLimitInterceptor/);
    expect(src).toMatch(/import\s*\{\s*ApiAccessAuditInterceptor\s*\}/);
    expect(src).toMatch(/import\s*\{\s*PrincipalRateLimitInterceptor\s*\}/);
    expect(src).toMatch(/import\s*\{\s*ApiAccessAuditService\s*\}/);
  });

  it('keeps the order: AuditActor → ApiAccessAudit → PrincipalRateLimit (outer→inner); AuditActor before RemotePurge', () => {
    const iAudit = src.indexOf('useClass: AuditActorInterceptor');
    const iAccess = src.indexOf('useClass: ApiAccessAuditInterceptor');
    const iRate = src.indexOf('useClass: PrincipalRateLimitInterceptor');
    const iPurge = src.indexOf('useClass: RemotePurgeInterceptor');
    expect(iAudit).toBeGreaterThan(-1);
    expect(iAccess).toBeGreaterThan(iAudit); // convention: AuditActor before the access audit
    expect(iRate).toBeGreaterThan(iAccess); // REQUIRED: access-audit wraps the rate limiter, so it records the 429
    // REQUIRED: RemotePurge never calls the handler, and the audit rows its services write read the CLS actor that
    // AuditActor stamps; registered after it, AuditActor never runs for those routes and the rows lose their actor.
    expect(iPurge).toBeGreaterThan(iAudit);
  });
});

/** Mimics JwtAuthGuard: sets the verified principal (`x-user-id`, default `user-1`). */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    req.user = { user: { id: req.headers['x-user-id'] ?? 'user-1' }, workspace: { id: 'ws1' } };
    return true;
  }
}

@Controller('probe')
class ProbeController {
  @UseGuards(FakeAuthGuard)
  @Post('authed')
  authed() {
    return { ok: true };
  }
}

/** Stands in for the JWT-guarded (not @Public) `POST /api/version`, which the limiter charges. */
@Controller('api/version')
class VersionProbeController {
  @UseGuards(FakeAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Post()
  version() {
    return { version: 'probe' };
  }
}

function countingStorage(): ThrottlerStorage {
  const hits = new Map<string, number>();
  return {
    increment: async (key: string, ttl: number, limit: number, block: number) => {
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      const over = n > limit;
      return {
        totalHits: n,
        timeToExpire: Math.ceil(ttl / 1000),
        isBlocked: over,
        timeToBlockExpire: over ? Math.ceil(block / 1000) : 0,
      };
    },
  } as unknown as ThrottlerStorage;
}

/** The remote-mode composition: access audit (outer) around the per-principal limiter, over `forwarded`. */
async function bootComposition(forwarded: AuditIngestEvent[]): Promise<NestFastifyApplication> {
  const fakeClient: Pick<PlatformAuditClient, 'forward'> = {
    forward: async (events) => {
      forwarded.push(...events);
    },
  };
  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot({ throttlers: [{ name: 'ignored', ttl: 60_000, limit: 1000 }] })],
    controllers: [ProbeController, VersionProbeController],
    providers: [
      Reflector,
      FakeAuthGuard,
      { provide: AUTHZ_MODE, useValue: 'remote' },
      { provide: PlatformAuditClient, useValue: fakeClient },
      ApiAccessAuditService,
      // Order = outer→inner: access-audit wraps the rate limiter (so it records the 429).
      { provide: APP_INTERCEPTOR, useClass: ApiAccessAuditInterceptor },
      { provide: APP_INTERCEPTOR, useClass: PrincipalRateLimitInterceptor },
    ],
  })
    .overrideProvider(ThrottlerStorage)
    .useValue(countingStorage())
    .compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

/** A one-request-per-window limit and no audit switches, restored by `clearLimits`. */
function setLimits(): void {
  process.env.PRINCIPAL_RATE_LIMIT_MAX = '1';
  process.env.PRINCIPAL_RATE_LIMIT_TTL_MS = '60000';
  process.env.PRINCIPAL_RATE_LIMIT_BLOCK_MS = '60000';
  process.env.PRINCIPAL_RATE_LIMIT_MODE = 'enforce';
  delete process.env.API_AUDIT_ENABLED;
  delete process.env.API_AUDIT_MUTATIONS_ONLY;
  delete process.env.API_AUDIT_EXCLUDE_ROUTES;
}

function clearLimits(): void {
  for (const k of ['PRINCIPAL_RATE_LIMIT_MAX', 'PRINCIPAL_RATE_LIMIT_TTL_MS', 'PRINCIPAL_RATE_LIMIT_BLOCK_MS', 'PRINCIPAL_RATE_LIMIT_MODE']) {
    delete process.env[k];
  }
}

describe('request-controls composition — an over-limit /api request is BOTH limited AND audited (#467)', () => {
  let app: NestFastifyApplication;
  const forwarded: AuditIngestEvent[] = [];

  beforeAll(async () => {
    setLimits();
    app = await bootComposition(forwarded);
  });

  afterAll(async () => {
    await app?.close();
    clearLimits();
  });

  const post = () => app.inject({ method: 'POST', url: '/probe/authed', payload: {} });

  it('first request: allowed (201) and audited as a 200-class access row', async () => {
    expect((await post()).statusCode).toBe(HttpStatus.CREATED);
    const row = forwarded[forwarded.length - 1];
    expect(row).toMatchObject({ eventCategory: 'access', event: 'api.post', actorId: 'user-1' });
    expect(row.metadata).toMatchObject({ status: HttpStatus.CREATED, outcome: 'success' });
  });

  it('second request: rejected 429 AND still audited with status 429', async () => {
    const before = forwarded.length;
    const res = await post();
    expect(res.statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(forwarded.length).toBe(before + 1); // the 429 produced exactly one audit row
    expect(forwarded[forwarded.length - 1].metadata).toMatchObject({ status: 429, outcome: 'error' });
  });

  it('an over-limit POST /api/version (authenticated, so charged) is audited as a 429 by default', async () => {
    const version = () =>
      app.inject({ method: 'POST', url: '/api/version', payload: {}, headers: { 'x-user-id': 'user-v' } });
    expect((await version()).statusCode).toBe(HttpStatus.OK);
    const before = forwarded.length;
    expect((await version()).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(forwarded.length).toBe(before + 1);
    expect(forwarded[forwarded.length - 1]).toMatchObject({ actorId: 'user-v', event: 'api.post' });
    expect(forwarded[forwarded.length - 1].metadata).toMatchObject({
      route: '/api/version',
      status: 429,
      outcome: 'error',
    });
  });
});

describe('request-controls composition — a muted route is still limited, and its 429 is not audited', () => {
  it('API_AUDIT_EXCLUDE_ROUTES mutes the 429 of that route only', async () => {
    const forwarded: AuditIngestEvent[] = [];
    setLimits();
    process.env.API_AUDIT_EXCLUDE_ROUTES = '/api/version';
    const app = await bootComposition(forwarded);
    try {
      const post = (url: string, user: string) =>
        app.inject({ method: 'POST', url, payload: {}, headers: { 'x-user-id': user } });
      expect((await post('/api/version', 'user-m')).statusCode).toBe(HttpStatus.OK);
      expect((await post('/api/version', 'user-m')).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(forwarded).toEqual([]);

      // An unmuted route on the same app still audits its 429.
      await post('/probe/authed', 'user-n');
      expect((await post('/probe/authed', 'user-n')).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(forwarded.map((e) => e.metadata?.status)).toEqual([HttpStatus.CREATED, HttpStatus.TOO_MANY_REQUESTS]);
    } finally {
      await app.close();
      clearLimits();
      delete process.env.API_AUDIT_EXCLUDE_ROUTES;
    }
  });
});
