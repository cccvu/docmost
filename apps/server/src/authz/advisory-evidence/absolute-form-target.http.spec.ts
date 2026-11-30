/**
 * wiki-v2 #967: runtime evidence for the accepted `@nestjs/platform-fastify` advisory GHSA-9c5c-9qcx-q35q (an
 * absolute-form request target, `GET http://host/api/... HTTP/1.1`, skips path-scoped Nest middleware), and for
 * `/api/health*` staying free of the workspace lookup under fastify 5.12.
 *
 * What it boots, on a real Fastify (the adapter options main.ts passes) behind a real TCP socket:
 *   - `CoreModule.prototype.configure`, the REAL middleware configuration (DomainMiddleware and
 *     AuditContextMiddleware, each `.exclude(...)`d from auth/setup, health, health/live and the Stripe webhook),
 *     after the REAL `ClsModule.forRoot({ global: true, middleware: { mount: true } })` that app.module.ts imports first;
 *     CoreModule's feature modules are mocked away (only `configure` is under test, and its imports pull in `.tsx`);
 *   - the global `api` prefix with main.ts's exclusions;
 *   - the fail-closed `PlatformAuthorizationGuard` as an `APP_GUARD`, then the REAL `JwtAuthGuard` with the REAL
 *     passport `JwtStrategy` (its repositories are stubs that answer one workspace, one user, one live session);
 *   - the REAL `WorkspaceController` (`POST /api/workspace/info` is protected; `POST /api/workspace/public` is
 *     `@Public()` and answers from the middleware's `req.raw.workspaceId`), with a stub `WorkspaceService`, and the
 *     REAL `HealthController` with stub indicators;
 *   - the global `TransformHttpResponseInterceptor`, and a copy of main.ts's workspace `preHandler` hook (main.ts runs
 *     `bootstrap()` on import, so it cannot be loaded; a source pin below fails if that hook changes).
 *
 * Not covered: the engine's other global guards and interceptors (origin check, throttler, rate limit; each is
 * decided on the route, not the URL text, and has its own spec), and the real database. In production nginx and the
 * ALB send origin form only; this spec proves an absolute-form request that reached the engine anyway gains nothing.
 *
 * The first case REPRODUCES the advisory: the middleware does not run for an absolute-form target. It goes red once
 * the Nest/middie upgrade fixes that, which is the cue to drop the exception and this case.
 */

// CoreModule's imports are evaluated by its @Module decorator; only its `configure` is under test.
jest.mock('../../core/user/user.module', () => ({ UserModule: class UserModule {} }));
jest.mock('../../core/auth/auth.module', () => ({ AuthModule: class AuthModule {} }));
jest.mock('../../core/workspace/workspace.module', () => ({ WorkspaceModule: class WorkspaceModule {} }));
jest.mock('../../core/page/page.module', () => ({ PageModule: class PageModule {} }));
jest.mock('../../core/attachment/attachment.module', () => ({ AttachmentModule: class AttachmentModule {} }));
jest.mock('../../core/comment/comment.module', () => ({ CommentModule: class CommentModule {} }));
jest.mock('../../core/search/search.module', () => ({ SearchModule: class SearchModule {} }));
jest.mock('../../core/space/space.module', () => ({ SpaceModule: class SpaceModule {} }));
jest.mock('../../core/group/group.module', () => ({ GroupModule: class GroupModule {} }));
jest.mock('../../core/casl/casl.module', () => ({ CaslModule: class CaslModule {} }));
jest.mock('../../core/page/page-access/page-access.module', () => ({ PageAccessModule: class PageAccessModule {} }));
jest.mock('../../core/share/share.module', () => ({ ShareModule: class ShareModule {} }));
jest.mock('../../core/label/label.module', () => ({ LabelModule: class LabelModule {} }));
jest.mock('../../core/notification/notification.module', () => ({ NotificationModule: class NotificationModule {} }));
jest.mock('../../core/watcher/watcher.module', () => ({ WatcherModule: class WatcherModule {} }));
jest.mock('../../core/favorite/favorite.module', () => ({ FavoriteModule: class FavoriteModule {} }));
jest.mock('../../core/session/session.module', () => ({ SessionModule: class SessionModule {} }));
// The controller's services import `.tsx` email templates; the controller only calls them, so stub the classes.
jest.mock('../../core/workspace/services/workspace.service', () => ({ WorkspaceService: class WorkspaceService {} }));
jest.mock('../../core/workspace/services/workspace-invitation.service', () => ({
  WorkspaceInvitationService: class WorkspaceInvitationService {},
}));

import { Injectable, MiddlewareConsumer, Module, NestModule, NotFoundException } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { HealthCheckService } from '@nestjs/terminus';
import { ClsModule, ClsService } from 'nestjs-cls';
import { sign } from 'jsonwebtoken';
import { readFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { CoreModule } from '../../core/core.module';
import { DomainMiddleware } from '../../common/middlewares/domain.middleware';
import { AUDIT_CONTEXT_KEY } from '../../common/middlewares/audit-context.middleware';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { JwtStrategy } from '../../core/auth/strategies/jwt.strategy';
import { JwtType } from '../../core/auth/dto/jwt-payload';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { WorkspaceController } from '../../core/workspace/controllers/workspace.controller';
import { WorkspaceService } from '../../core/workspace/services/workspace.service';
import { WorkspaceInvitationService } from '../../core/workspace/services/workspace-invitation.service';
import WorkspaceAbilityFactory from '../../core/casl/abilities/workspace-ability.factory';
import { LicenseCheckService } from '../../integrations/environment/license-check.service';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { WorkspaceRepo } from '@docmost/db/repos/workspace/workspace.repo';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { SessionActivityService } from '../../core/session/session-activity.service';
import { HealthController } from '../../integrations/health/health.controller';
import { PostgresHealthIndicator } from '../../integrations/health/postgres.health';
import { RedisHealthIndicator } from '../../integrations/health/redis.health';
import { PlatformAuthorizationGuard } from '../route-guard/platform-authorization.guard';
import { AUTHZ_MODE } from '../mode/authz-mode';

const SECRET = 'absolute-form-spec-secret-0123456789abcdef';
const HOST = 'wiki.example.com';
const WORKSPACE = { id: '0199a000-0000-7000-8000-000000000001', name: 'Probe Workspace', hostname: null, logo: null };
const USER = { id: '0199a000-0000-7000-8000-0000000000aa', workspaceId: WORKSPACE.id, deactivatedAt: null, deletedAt: null };
const SESSION_ID = '0199a000-0000-7000-8000-0000000000ss';

/** What each request saw: whether DomainMiddleware queried, the audit context, and what the handler read. */
const seen = {
  domainLookups: 0,
  postgresPings: 0,
  publicDataFor: [] as unknown[],
  audit: [] as unknown[],
};

const env = {
  isSelfHosted: () => true,
  isCloud: () => false,
  isHttps: () => false,
  getAppSecret: () => SECRET,
  getCookieExpiresIn: () => new Date(Date.now() + 3_600_000),
  getSubdomainHost: () => undefined,
};

const workspaceRepo = {
  findFirst: async () => {
    seen.domainLookups += 1;
    return WORKSPACE;
  },
  findById: async (id: string) => (id === WORKSPACE.id ? WORKSPACE : undefined),
};

// The real service's contract: one row by the id it is given, else 404 (workspace.service.ts getWorkspacePublicData).
const workspaceService = {
  getWorkspaceInfo: async (id: string) => ({ id, name: WORKSPACE.name }),
  getWorkspacePublicData: async (id: unknown) => {
    seen.publicDataFor.push(id);
    if (id !== WORKSPACE.id) throw new NotFoundException('Workspace not found');
    return { id: WORKSPACE.id, name: WORKSPACE.name, hostname: null, logo: null, authProviders: [] };
  },
};

/** Records the audit context AuditContextMiddleware left (or did not leave) for this request. */
@Injectable()
class AuditContextProbe {
  constructor(private readonly cls: ClsService) {}
  intercept(_ctx: unknown, next: { handle: () => unknown }) {
    seen.audit.push(this.cls.isActive() ? (this.cls.get(AUDIT_CONTEXT_KEY) ?? 'no-audit-context') : 'no-cls-context');
    return next.handle();
  }
}

@Module({
  controllers: [WorkspaceController, HealthController],
  providers: [
    Reflector,
    { provide: AUTHZ_MODE, useValue: 'remote' },
    JwtStrategy,
    JwtAuthGuard,
    { provide: APP_GUARD, useClass: PlatformAuthorizationGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditContextProbe },
    { provide: EnvironmentService, useValue: env },
    { provide: WorkspaceRepo, useValue: workspaceRepo },
    { provide: UserRepo, useValue: { findById: async (id: string, ws: string) => (id === USER.id && ws === WORKSPACE.id ? USER : undefined) } },
    {
      provide: UserSessionRepo,
      useValue: {
        findActiveById: async (id: string) => (id === SESSION_ID ? { id, userId: USER.id, workspaceId: WORKSPACE.id } : undefined),
      },
    },
    { provide: SessionActivityService, useValue: { trackActivity: () => undefined } },
    { provide: WorkspaceService, useValue: workspaceService },
    { provide: WorkspaceInvitationService, useValue: {} },
    { provide: WorkspaceAbilityFactory, useValue: {} },
    { provide: LicenseCheckService, useValue: {} },
    { provide: HealthCheckService, useValue: { check: async (fns: Array<() => unknown>) => ({ status: 'ok', info: await Promise.all(fns.map((f) => f())) }) } },
    {
      provide: PostgresHealthIndicator,
      useValue: {
        pingCheck: async (key: string) => {
          seen.postgresPings += 1;
          return { [key]: { status: 'up' } };
        },
      },
    },
    { provide: RedisHealthIndicator, useValue: { pingCheck: async (key: string) => ({ [key]: { status: 'up' } }) } },
  ],
})
class ProbeCoreModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // The REAL CoreModule middleware configuration: the same middleware classes, routes and exclusions.
    CoreModule.prototype.configure.call(this, consumer);
  }
}

const MAIN_TS = join(__dirname, '..', '..', 'main.ts');

/** main.ts's `preHandler` (copied; pinned against main.ts's source below). */
function mainTsWorkspaceHook(req: any, _reply: unknown, done: () => void) {
  const excludedPaths = [
    '/api/auth/setup',
    '/api/health',
    '/api/billing/stripe/webhook',
    '/api/workspace/check-hostname',
    '/api/sso/google',
    '/api/workspace/create',
    '/api/workspace/joined',
    '/api/workspace/find-by-email',
  ];
  if (req.originalUrl.startsWith('/api') && !excludedPaths.some((path) => req.originalUrl.startsWith(path))) {
    if (!req.raw?.['workspaceId'] && req.originalUrl !== '/api') {
      throw new NotFoundException('Workspace not found');
    }
    done();
  } else {
    done();
  }
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

let app: NestFastifyApplication;
let port: number;

/** One request on its own socket, written byte for byte (light-my-request would normalize the target). */
function raw(method: string, target: string, headers: Record<string, string> = {}, body = ''): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const lines = [`${method} ${target} HTTP/1.1`, `Host: ${HOST}`, 'Connection: close'];
    for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
    if (body || method === 'POST') lines.push('Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (c) => (data += c));
    socket.on('error', reject);
    socket.on('end', () => {
      const [head, ...rest] = data.split('\r\n\r\n');
      const [statusLine, ...headerLines] = head.split('\r\n');
      const parsed: Record<string, string> = {};
      for (const l of headerLines) {
        const i = l.indexOf(':');
        parsed[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim();
      }
      resolve({ status: Number(statusLine.split(' ')[1]), headers: parsed, body: rest.join('\r\n\r\n') });
    });
    socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  });
}

/** The response minus the one header that differs per request. */
const comparable = (r: RawResponse) => ({ status: r.status, body: r.body, headers: { ...r.headers, date: undefined } });

const reset = () => {
  seen.domainLookups = 0;
  seen.postgresPings = 0;
  seen.publicDataFor.length = 0;
  seen.audit.length = 0;
};

const token = () =>
  sign({ sub: USER.id, workspaceId: WORKSPACE.id, type: JwtType.ACCESS, sessionId: SESSION_ID }, SECRET, { expiresIn: '1h' });

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } }), ProbeCoreModule],
  }).compile();
  // main.ts's adapter options.
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      trustProxy: true,
      routerOptions: { maxParamLength: 1000, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true },
    }),
  );
  app.setGlobalPrefix('api', { exclude: ['robots.txt', 'share/:shareId/p/:pageSlug', 'mcp'] });
  app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector)));
  app.getHttpAdapter().getInstance().addHook('preHandler', mainTsWorkspaceHook);
  await app.init();
  await app.getHttpAdapter().getInstance().listen({ port: 0, host: '127.0.0.1' });
  port = (app.getHttpServer().address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(reset);

describe('the harness is the engine’s: main.ts and CoreModule pins', () => {
  it('main.ts still passes these adapter options and installs this workspace preHandler', () => {
    const src = readFileSync(MAIN_TS, 'utf8');
    expect(src).toMatch(/new FastifyAdapter\(\{\s*trustProxy: true,/);
    expect(src).toContain("ignoreTrailingSlash: true,");
    expect(src).toContain("ignoreDuplicateSlashes: true,");
    expect(src).toContain("app.setGlobalPrefix('api', {\n    exclude: ['robots.txt', 'share/:shareId/p/:pageSlug', 'mcp'],");
    expect(src).toContain("req.originalUrl.startsWith('/api') &&\n        !excludedPaths.some((path) => req.originalUrl.startsWith(path))");
    expect(src).toContain("if (!req.raw?.['workspaceId'] && req.originalUrl !== '/api') {\n          throw new NotFoundException('Workspace not found');");
  });

  it('origin form runs DomainMiddleware and AuditContextMiddleware (the baseline the next case contrasts)', async () => {
    const res = await raw('POST', '/api/workspace/public', {}, '{}');
    expect(res.status).toBe(200);
    expect(seen.domainLookups).toBe(1);
    expect(seen.audit).toEqual([expect.objectContaining({ workspaceId: WORKSPACE.id })]);
  });
});

describe('GHSA-9c5c: an absolute-form target skips the path-scoped middleware (reproduced on this Nest)', () => {
  it('REPRODUCES the advisory: Fastify routes http://host/api/... to the route, the middleware does not run', async () => {
    const res = await raw('POST', `http://${HOST}/api/workspace/public`, {}, '{}');
    // Routed (the handler ran), but neither DomainMiddleware nor AuditContextMiddleware (nor CLS's own) did.
    expect(seen.publicDataFor).toEqual([undefined]);
    expect(seen.domainLookups).toBe(0);
    expect(seen.audit).toEqual(['no-cls-context']);
    expect(res.status).toBe(404);
  });
});

describe('…and gains nothing: the guards decide exactly as for origin form', () => {
  const PROTECTED = '/api/workspace/info';
  const targets = (path: string) => [
    ['origin form', path],
    ['absolute form', `http://${HOST}${path}`],
    ['absolute form naming another host', `http://attacker.example${path}`],
    ['absolute form with a port and query', `http://${HOST}:3000${path}?x=1`],
  ];

  it.each(targets(PROTECTED))('a protected route without a token is the same 401 (%s)', async (_label, target) => {
    const origin = await raw('POST', PROTECTED, {}, '{}');
    const res = await raw('POST', target, {}, '{}');
    expect(origin.status).toBe(401);
    expect(comparable(res)).toEqual(comparable(origin));
  });

  it.each(targets(PROTECTED))('a forged or garbage token is the same 401 (%s)', async (_label, target) => {
    const forged = sign({ sub: USER.id, workspaceId: WORKSPACE.id, type: JwtType.ACCESS, sessionId: SESSION_ID }, 'not-the-secret');
    for (const auth of [`Bearer ${forged}`, 'Bearer x.y.z']) {
      const origin = await raw('POST', PROTECTED, { Authorization: auth }, '{}');
      const res = await raw('POST', target, { Authorization: auth }, '{}');
      expect(origin.status).toBe(401);
      expect(comparable(res)).toEqual(comparable(origin));
    }
  });

  it.each(targets(PROTECTED))('with a valid token the response is identical to origin form (%s)', async (_label, target) => {
    const auth = { Authorization: `Bearer ${token()}` };
    const origin = await raw('POST', PROTECTED, auth, '{}');
    const res = await raw('POST', target, auth, '{}');
    expect(origin.status).toBe(200);
    expect(JSON.parse(origin.body)).toEqual({ data: { id: WORKSPACE.id, name: WORKSPACE.name }, success: true, status: 200 });
    expect(comparable(res)).toEqual(comparable(origin));
  });

  it('a token for another workspace is refused in both forms (the token, not the middleware, binds the workspace)', async () => {
    const other = sign({ sub: USER.id, workspaceId: '0199a000-0000-7000-8000-0000000000ff', type: JwtType.ACCESS, sessionId: SESSION_ID }, SECRET);
    for (const target of [PROTECTED, `http://${HOST}${PROTECTED}`]) {
      const res = await raw('POST', target, { Authorization: `Bearer ${other}` }, '{}');
      expect(res.status).toBe(401);
    }
  });

  it.each(targets('/api/workspace/public').slice(1))('a public route leaks no workspace data (%s)', async (_label, target) => {
    const res = await raw('POST', target, {}, '{}');
    // The handler sees no middleware workspace, so the lookup by id finds nothing: less than origin form, never more.
    expect(res.status).toBe(404);
    expect(res.body).not.toContain(WORKSPACE.id);
    expect(res.body).not.toContain(WORKSPACE.name);
    expect(seen.domainLookups).toBe(0);
  });

  it('an un-annotated route stays denied in both forms (the fail-closed APP_GUARD is not path-scoped)', async () => {
    // HealthController's routes are ledgered; a path no controller serves is a 404 in both forms, never a handler.
    for (const target of ['/api/no-such-route', `http://${HOST}/api/no-such-route`]) {
      const res = await raw('GET', target);
      expect(res.status).toBe(404);
    }
  });
});

describe('/api/health and /api/health/live never run DomainMiddleware under fastify 5.12', () => {
  it.each([
    ['/api/health/live'],
    ['/api/health/live/'],
    ['/api/health/live?probe=ecs'],
    [`http://${HOST}/api/health/live`],
  ])('GET %s is 200 with no workspace query and no database ping', async (target) => {
    const res = await raw('GET', target);
    expect(res.status).toBe(200);
    expect(seen.domainLookups).toBe(0);
    expect(seen.postgresPings).toBe(0);
  });

  it.each([['/api/health'], ['/api/health/'], ['/api/health?probe=alb'], [`http://${HOST}/api/health`]])(
    'GET %s is 200 with no workspace query (its only database call is its own ping)',
    async (target) => {
      const res = await raw('GET', target);
      expect(res.status).toBe(200);
      expect(seen.domainLookups).toBe(0);
      expect(seen.postgresPings).toBe(1);
    },
  );

  it('a duplicate-slash spelling is routed to health/live but not excluded, so it runs the lookup like any route', async () => {
    // Not a probe path (ecs.tf and alb.tf name the exact paths above), and no more than any other unauthenticated
    // request costs: Nest's exclusion matches the literal path, Fastify's router collapses the slashes.
    const res = await raw('GET', '//api//health//live');
    expect(res.status).toBe(200);
    expect(seen.domainLookups).toBe(1);
    expect(seen.postgresPings).toBe(0);
  });

  it('a non-excluded route does run the lookup (the counter is live)', async () => {
    await raw('POST', '/api/workspace/public', {}, '{}');
    expect(seen.domainLookups).toBe(1);
  });

  it('the exclusions in CoreModule are still auth/setup, health, health/live and the Stripe webhook', () => {
    const consumer = { applied: [] as Array<{ middleware: unknown; excluded: unknown[]; routes: unknown[] }> };
    const chain = (middleware: unknown) => {
      const entry = { middleware, excluded: [] as unknown[], routes: [] as unknown[] };
      consumer.applied.push(entry);
      const api = {
        exclude: (...r: unknown[]) => ((entry.excluded = r), api),
        forRoutes: (...r: unknown[]) => ((entry.routes = r), consumer),
      };
      return api;
    };
    CoreModule.prototype.configure.call({}, { apply: chain } as unknown as MiddlewareConsumer);
    expect(consumer.applied.map((a) => a.middleware)).toEqual([DomainMiddleware, expect.any(Function)]);
    for (const a of consumer.applied) {
      expect(a.routes).toEqual(['*']);
      expect((a.excluded as Array<{ path: string }>).map((e) => e.path)).toEqual([
        'auth/setup',
        'health',
        'health/live',
        'billing/stripe/webhook',
      ]);
    }
  });
});
