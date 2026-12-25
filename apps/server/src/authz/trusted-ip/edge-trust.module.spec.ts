import { Controller, HttpStatus, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { Public } from '../../common/decorators/public.decorator';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { CollabSocketBounds, collabSocketBoundsProvider } from '../collab-ingress/socket-bounds';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { PublicSurfaceThrottlerGuard } from '../route-guard/public-surface-throttler.guard';
import { EdgeTrustModule } from './edge-trust.module';
import { TrustedIpModule } from './trusted-ip.module';
import { TrustedRequestIpInstaller } from './trusted-request-ip';

/**
 * CCC spec (#1279) — NOT upstream Docmost code.
 *
 * The process's edge trust is EdgeTrustModule's, not the collab module's. Built as AppModule wires it, without
 * CollaborationModule: TrustedIpModule (which re-exports EdgeTrustModule) at the root with the public-surface throttler
 * as an APP_GUARD, and a stand-in for CollaborationModule that imports EdgeTrustModule and registers the bounds provider.
 * Proves exactly one CollabClientTrust, shared by the trusted `request.ip` installer, the bounds and the guard; one
 * edge-trust fetch in remote mode and none in native; and the trust stopped by `app.close()`.
 */
@Controller('probe')
class ProbeController {
  @Public()
  @Post('open')
  open() {
    return { ok: true };
  }
}

/** CollaborationModule's part of the wiring (seam §227): it imports EdgeTrustModule and builds the bounds on its trust. */
@Module({ imports: [EdgeTrustModule], providers: [collabSocketBoundsProvider], exports: [CollabSocketBounds] })
class CollabStandInModule {}

/** AuthzModeModule's shape (a global AUTHZ_MODE), so EdgeTrustModule resolves it as it does in AppModule. */
class AuthzModeStub {}

const PROXY = '192.0.2.200';
const ALB = '172.31.20.10';
const SECRET = 'edge-trust-spec-secret';
const ENV_KEYS = ['PLATFORM_AUTHZ_URL', 'PLATFORM_AUTHZ_SERVICE_SECRET', 'PLATFORM_AUTHZ_TIMEOUT_MS', 'PUBLIC_RATE_LIMIT_MAX', 'PUBLIC_RATE_LIMIT_TTL_MS'] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let platform: Server;
const seen: Array<{ method?: string; url?: string }> = [];
// Spied before every boot: ThrottlerGuard binds `getTracker` in its onModuleInit, so `mock.contexts` is the guard.
let trackerSpy: jest.SpyInstance;
let startSpy: jest.SpyInstance;
let stopSpy: jest.SpyInstance;

beforeAll(async () => {
  platform = createServer((req: IncomingMessage, res) => {
    seen.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && req.url === '/authz/edge-trust' && req.headers['x-authz-service-secret'] === SECRET) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ trustedProxies: [PROXY], xffTrusted: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => platform.listen(0, '127.0.0.1', () => r()));
  process.env.PLATFORM_AUTHZ_URL = `http://127.0.0.1:${(platform.address() as { port: number }).port}`;
  process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SECRET;
  process.env.PLATFORM_AUTHZ_TIMEOUT_MS = '1000';
  process.env.PUBLIC_RATE_LIMIT_MAX = '2';
  process.env.PUBLIC_RATE_LIMIT_TTL_MS = '60000';
});

afterAll(async () => {
  await new Promise<void>((r) => platform.close(() => r()));
  for (const k of ENV_KEYS) {
    if (ORIGINAL_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL_ENV[k];
  }
});

beforeEach(() => {
  seen.length = 0;
  trackerSpy = jest.spyOn(PublicSurfaceThrottlerGuard.prototype as any, 'getTracker');
  startSpy = jest.spyOn(CollabClientTrust.prototype, 'start');
  stopSpy = jest.spyOn(CollabClientTrust.prototype, 'stop');
});

afterEach(() => jest.restoreAllMocks());

async function boot(mode: 'native' | 'remote'): Promise<NestFastifyApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot({ throttlers: [{ name: 'ignored', ttl: 60_000, limit: 1000 }] }),
      { module: AuthzModeStub, global: true, providers: [{ provide: AUTHZ_MODE, useValue: mode }], exports: [AUTHZ_MODE] },
      CollabStandInModule,
      TrustedIpModule,
    ],
    controllers: [ProbeController],
    providers: [{ provide: APP_GUARD, useClass: PublicSurfaceThrottlerGuard }],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const post = (app: NestFastifyApplication, realIp: string, xff = '203.0.113.80') =>
  app.inject({ method: 'POST', url: '/probe/open', payload: {}, remoteAddress: ALB, headers: { 'x-forwarded-for': xff, 'x-real-ip': realIp } });

/** The trust each consumer holds: the module's export, the installer's, the bounds' and the APP_GUARD's (after a request). */
function holders(app: NestFastifyApplication): CollabClientTrust[] {
  const installer = app.get(TrustedRequestIpInstaller, { strict: false }) as unknown as { clientTrust: CollabClientTrust };
  const guards = trackerSpy.mock.contexts as Array<{ clientTrust: CollabClientTrust }>;
  expect(guards.length).toBeGreaterThan(0);
  return [app.get(CollabClientTrust, { strict: false }), installer.clientTrust, app.get(CollabSocketBounds, { strict: false }).clientTrust, ...guards.map((g) => g.clientTrust)];
}

describe('#1279 EdgeTrustModule: one edge trust per process, without CollaborationModule', () => {
  it('remote: one trust shared by the installer, the bounds and the guard; one fetch; stopped on close', async () => {
    const app = await boot('remote');
    let trust: CollabClientTrust;
    try {
      trust = app.get(CollabClientTrust, { strict: false });
      await until(() => trust.state === 'active');
      expect(seen).toEqual([{ method: 'GET', url: '/authz/edge-trust' }]);
      expect(startSpy.mock.contexts).toEqual([trust]); // started once, on that one instance

      // the guard keys on the walk: a direct caller rotating a forged X-Real-IP stays in one bucket
      expect((await post(app, '6.6.6.1')).statusCode).toBe(HttpStatus.CREATED);
      expect((await post(app, '6.6.6.2')).statusCode).toBe(HttpStatus.CREATED);
      expect((await post(app, '6.6.6.3')).statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(new Set(holders(app))).toEqual(new Set([trust]));
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
    expect(stopSpy.mock.contexts).toEqual([trust]);
    expect(seen).toHaveLength(1);
  });

  it('native (control): the same one trust, nothing fetched, the trust unknown, stopped on close', async () => {
    const app = await boot('native');
    let trust: CollabClientTrust;
    try {
      trust = app.get(CollabClientTrust, { strict: false });
      await new Promise((r) => setTimeout(r, 100));
      expect(seen).toEqual([]);
      expect(trust.state).toBe('unknown');
      expect(startSpy.mock.contexts).toEqual([trust]);
      // unknown trust: the guard falls back to X-Real-IP, so rotating it is never limited
      for (const ip of ['6.6.6.10', '6.6.6.11', '6.6.6.12']) expect((await post(app, ip)).statusCode).toBe(HttpStatus.CREATED);
      expect(new Set(holders(app))).toEqual(new Set([trust]));
    } finally {
      await app.close();
    }
    expect(stopSpy.mock.contexts).toEqual([trust]);
  });
});
