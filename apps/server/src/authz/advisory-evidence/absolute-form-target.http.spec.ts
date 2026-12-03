/**
 * wiki-v2 #970 (was #967's GHSA-9c5c-9qcx-q35q evidence): the authorization regression matrix for request-target
 * forms. Nest ≤ 11.2.7 skipped path-scoped middleware for an absolute-form target (`POST http://host/api/... HTTP/1.1`)
 * and @fastify/middie < 9.3.10 had its own path-matching bypasses; this fork now runs Nest 11.2.12 with middie pinned
 * to 9.3.10. This spec proves, on the wire, that every target form reaches exactly the decision origin form reaches.
 *
 * Forms: O `/api/x`, A `http://HOST/api/x`, A′ `http://attacker.example/api/x`, A″ `https://HOST:3000/api/x?q=1`,
 * D `//api/x` (reachable through `ignoreDuplicateSlashes`). Workspace states: W1 (one workspace), W0 (none), W2 (two;
 * the self-hosted middleware picks the first). The rule: in W1 every form's response (status, body, headers minus
 * `date`), sink calls, workspace lookups and audit context equal O's; in W0 no handler sink runs and no workspace data
 * leaks. Rows (the plan's numbering): 1 `@Public` workspace data, 2 protected route credentials, 3 a token for another
 * workspace, 4 a real un-annotated route, 5 `@Public`+`@AuthWorkspace` share routes, 6 service-bridge secret, 7 a
 * remote-refusal route, 8 the origin check, 9 a step-up route, 10 auth setup, 11 health, 12 the public throttler, 13 a
 * failing workspace lookup, 14 malformed targets, 15 the frame header (a documented non-authz difference), plus the
 * prefix-excluded routes (`/share/:id/p/:slug`, `/robots.txt`).
 *
 * What it boots, on a real Fastify (main.ts's adapter options, cookie plugin, prefix, ValidationPipe, interceptor and
 * hooks) behind a real TCP socket:
 *   - `CoreModule.prototype.configure`, the REAL middleware configuration (DomainMiddleware and AuditContextMiddleware,
 *     each `.exclude(...)`d from auth/setup, health, health/live and the Stripe webhook), after the REAL
 *     `ClsModule.forRoot({ global: true, middleware: { mount: true } })` that app.module.ts imports first;
 *   - the REAL global guards (`PublicSurfaceThrottlerGuard`, the fail-closed `PlatformAuthorizationGuard`,
 *     `ForkOriginCheckGuard`) and interceptors (`RemoteNativeRefusalInterceptor`, `RemoteStepUpInterceptor`), in
 *     AUTHZ_MODE=remote;
 *   - the REAL `JwtAuthGuard` + passport `JwtStrategy`, and the REAL Workspace, Health, Share, ShareSeo, RobotsTxt,
 *     Space, Auth and ServiceWorkspace controllers with their real guards; their services and repositories are stubs
 *     (factory `jest.mock`s, the remote-refusal-http.spec.ts pattern) that count every call (the "sinks");
 *   - copies of main.ts's workspace `preHandler`, its `onSend` frame header and its `onRequest` ip hook (main.ts runs
 *     `bootstrap()` on import, so it cannot be loaded; a source pin below fails if they change).
 *
 * Not covered here: the real database, Redis, and the other global interceptors (audit, principal rate limit, purge),
 * each decided on the route or the token, never on the URL text, and each with its own spec. In production nginx and
 * the ALB send origin form only; this spec proves a target in any other form that reached the engine gains nothing.
 *
 * Known non-authz differences, pinned so they are visible: health in absolute form runs one workspace lookup (Nest 11.2
 * now runs middleware for an absolute-form target, and the `health` exclusion matches the path only); main.ts's
 * preHandler and frame-header hook test `req.originalUrl`/`req.url` text, so for A/D forms the preHandler's W0 404 is
 * skipped (the guards and the handler still refuse) and the frame header is added on `/share/` and `/api/files/`.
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
// The controllers' services import `.tsx` email templates, bullmq or the database; the controllers only call them.
jest.mock('../../core/workspace/services/workspace.service', () => ({ WorkspaceService: class WorkspaceService {} }));
jest.mock('../../core/workspace/services/workspace-invitation.service', () => ({
  WorkspaceInvitationService: class WorkspaceInvitationService {},
}));
jest.mock('../../core/share/share.service', () => ({ __esModule: true, ShareService: class ShareService {} }));
jest.mock('../../core/page/page-access/page-access.service', () => ({
  __esModule: true,
  PageAccessService: class PageAccessService {},
}));
jest.mock('@docmost/db/repos/share/share.repo', () => ({ __esModule: true, ShareRepo: class ShareRepo {} }));
jest.mock('@docmost/db/repos/page/page.repo', () => ({ __esModule: true, PageRepo: class PageRepo {} }));
jest.mock('@docmost/db/repos/page/page-permission.repo', () => ({
  __esModule: true,
  PagePermissionRepo: class PagePermissionRepo {},
}));
jest.mock('../../core/space/services/space.service', () => ({ __esModule: true, SpaceService: class SpaceService {} }));
jest.mock('../../core/space/services/space-member.service', () => ({
  __esModule: true,
  SpaceMemberService: class SpaceMemberService {},
}));
jest.mock('@docmost/db/repos/space/space-member.repo', () => ({
  __esModule: true,
  SpaceMemberRepo: class SpaceMemberRepo {},
}));
jest.mock('../../core/auth/services/auth.service', () => ({ __esModule: true, AuthService: class AuthService {} }));
jest.mock('../../core/session/session.service', () => ({ __esModule: true, SessionService: class SessionService {} }));
jest.mock('../../service-bridge/service-workspace.service', () => ({
  __esModule: true,
  ServiceWorkspaceService: class ServiceWorkspaceService {},
}));
jest.mock('../../service-bridge/workspace-resolver', () => ({ __esModule: true, WorkspaceResolver: class WorkspaceResolver {} }));

import {
  Controller,
  ExecutionContext,
  Injectable,
  MiddlewareConsumer,
  Module,
  NestModule,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { HealthCheckService } from '@nestjs/terminus';
import { ThrottlerModule } from '@nestjs/throttler';
import fastifyCookie from '@fastify/cookie';
import { ClsModule, ClsService } from 'nestjs-cls';
import { sign } from 'jsonwebtoken';
import * as fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreModule } from '../../core/core.module';
import { DomainMiddleware } from '../../common/middlewares/domain.middleware';
import { AUDIT_CONTEXT_KEY } from '../../common/middlewares/audit-context.middleware';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { resolveFrameHeader } from '../../common/helpers/security-headers';
import { JwtStrategy } from '../../core/auth/strategies/jwt.strategy';
import { JwtType } from '../../core/auth/dto/jwt-payload';
import { TransformHttpResponseInterceptor } from '../../common/interceptors/http-response.interceptor';
import { WorkspaceController } from '../../core/workspace/controllers/workspace.controller';
import { WorkspaceService } from '../../core/workspace/services/workspace.service';
import { WorkspaceInvitationService } from '../../core/workspace/services/workspace-invitation.service';
import WorkspaceAbilityFactory from '../../core/casl/abilities/workspace-ability.factory';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { LicenseCheckService } from '../../integrations/environment/license-check.service';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { WorkspaceRepo } from '@docmost/db/repos/workspace/workspace.repo';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { SessionActivityService } from '../../core/session/session-activity.service';
import { HealthController } from '../../integrations/health/health.controller';
import { PostgresHealthIndicator } from '../../integrations/health/postgres.health';
import { RedisHealthIndicator } from '../../integrations/health/redis.health';
import { RobotsTxtController } from '../../integrations/security/robots.txt.controller';
import { ShareController } from '../../core/share/share.controller';
import { ShareSeoController } from '../../core/share/share-seo.controller';
import { ShareService } from '../../core/share/share.service';
import { ShareRepo } from '@docmost/db/repos/share/share.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { AUDIT_SERVICE } from '../../integrations/audit/audit.service';
import { SpaceController } from '../../core/space/space.controller';
import { SpaceService } from '../../core/space/services/space.service';
import { SpaceMemberService } from '../../core/space/services/space-member.service';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { AuthController } from '../../core/auth/auth.controller';
import { AuthService } from '../../core/auth/services/auth.service';
import { SessionService } from '../../core/session/session.service';
import { NativeAuthModeGuard } from '../mode/native-auth-mode.guard';
import { ServiceWorkspaceController } from '../../service-bridge/service-workspace.controller';
import { ServiceWorkspaceService } from '../../service-bridge/service-workspace.service';
import { WorkspaceResolver } from '../../service-bridge/workspace-resolver';
import { PlatformAuthorizationGuard } from '../route-guard/platform-authorization.guard';
import { PublicSurfaceThrottlerGuard } from '../route-guard/public-surface-throttler.guard';
import { ForkOriginCheckGuard } from '../origin-check/origin-check.guard';
import { RemoteNativeRefusalInterceptor } from '../remote-refusal/remote-refusal.interceptor';
import { RemoteStepUpInterceptor } from '../step-up/remote-step-up.interceptor';
import { PlatformAuditClient } from '../audit/platform-audit.client';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { SocketLimitLog } from '../collab-ingress/socket-limit-log';
import { AUTHZ_MODE } from '../mode/authz-mode';

const SECRET = 'absolute-form-spec-secret-0123456789abcdef';
const SERVICE_SECRET = 'absolute-form-spec-service-secret-0123456789';
const HOST = 'wiki.example.com';
/** APP_URL: the origin check's one trusted origin (deliberately not HOST, so Host-header matching is what decides). */
const APP_URL = 'https://app.example.org';
const PUBLIC_LIMIT = 5;

const WS_A = { id: '0199a000-0000-7000-8000-000000000001', name: 'Probe Workspace', hostname: null, logo: null };
const WS_B = { id: '0199a000-0000-7000-8000-0000000000bb', name: 'Other Workspace', hostname: null, logo: null };
const USER_A = { id: '0199a000-0000-7000-8000-0000000000aa', workspaceId: WS_A.id, role: 'owner', deactivatedAt: null, deletedAt: null };
const USER_B = { id: '0199a000-0000-7000-8000-0000000000ab', workspaceId: WS_B.id, role: 'owner', deactivatedAt: null, deletedAt: null };
const SESSION_A = '0199a000-0000-7000-8000-00000000005a';
const SESSION_B = '0199a000-0000-7000-8000-00000000005b';
const SHARE_A = '0199a000-0000-7000-8000-0000000005a1';
const SHARE_B = '0199a000-0000-7000-8000-0000000005b1';
const SPACE_ID = '0199a000-0000-7000-8000-000000000555';

type Ws = typeof WS_A;
/** The database the stubs answer from. W1 = [A], W0 = [], W2 = [A, B] (findFirst picks A, as the oldest row). */
const db = { workspaces: [WS_A] as Ws[], lookupError: null as Error | null };
const W1 = () => ((db.workspaces = [WS_A]), (db.lookupError = null));
const W0 = () => ((db.workspaces = []), (db.lookupError = null));
const W2 = () => ((db.workspaces = [WS_A, WS_B]), (db.lookupError = null));

/** What each request saw: DomainMiddleware's lookups, the audit context, and every handler sink call. */
const seen = {
  domainLookups: 0,
  postgresPings: 0,
  audit: [] as unknown[],
  sinks: [] as string[],
};
const sink = (name: string) => seen.sinks.push(name);

const env = {
  isSelfHosted: () => true,
  isCloud: () => false,
  isHttps: () => false,
  getAppSecret: () => SECRET,
  getAppUrl: () => APP_URL,
  getCookieExpiresIn: () => new Date('2030-01-01T00:00:00Z'),
  getSubdomainHost: () => undefined,
  isIframeEmbedAllowed: () => false,
  getIframeAllowedOrigins: () => [],
};

const workspaceRepo = {
  findFirst: async () => {
    seen.domainLookups += 1;
    if (db.lookupError) throw db.lookupError;
    return db.workspaces[0];
  },
  findById: async (id: string) => db.workspaces.find((w) => w.id === id),
  count: async () => db.workspaces.length,
};

// The real service's contract: one row by the id it is given, else 404 (workspace.service.ts getWorkspacePublicData).
const workspaceService = {
  getWorkspaceInfo: async (id: string) => (sink(`workspaceInfo:${id}`), { id, name: WS_A.name }),
  getWorkspacePublicData: async (id: unknown) => {
    sink(`publicData:${id}`);
    const ws = db.workspaces.find((w) => w.id === id);
    if (!ws) throw new NotFoundException('Workspace not found');
    return { id: ws.id, name: ws.name, hostname: null, logo: null, authProviders: [] };
  },
  update: async (id: string) => (sink(`workspaceUpdate:${id}`), { id }),
};

const shares: Record<string, { id: string; workspaceId: string; pageId: string; spaceId: string }> = {
  [SHARE_A]: { id: SHARE_A, workspaceId: WS_A.id, pageId: 'page-a', spaceId: SPACE_ID },
  [SHARE_B]: { id: SHARE_B, workspaceId: WS_B.id, pageId: 'page-b', spaceId: SPACE_ID },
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

/** Row 4: a REAL route with no @Public, no auth guard and no ledger entry. Only the fail-closed APP_GUARD stops it. */
@Controller('ccc-unannotated-probe')
class UnannotatedProbeController {
  @Post()
  probe() {
    sink('unannotated');
    return { reached: true };
  }
}

/** Row 10b: the class-level remote native-auth gate, switchable so SetupGuard's own decision is observable too. */
const gates = { nativeAuth: true };

const auditForward = jest.fn().mockResolvedValue(undefined);

@Module({
  controllers: [
    WorkspaceController,
    HealthController,
    ShareController,
    ShareSeoController,
    RobotsTxtController,
    SpaceController,
    AuthController,
    ServiceWorkspaceController,
    UnannotatedProbeController,
  ],
  providers: [
    Reflector,
    { provide: AUTHZ_MODE, useValue: 'remote' },
    JwtStrategy,
    JwtAuthGuard,
    // app.module.ts's order: the public throttler, then the fail-closed backstop; OriginCheckModule's guard.
    { provide: APP_GUARD, useClass: PublicSurfaceThrottlerGuard },
    { provide: APP_GUARD, useClass: PlatformAuthorizationGuard },
    { provide: APP_GUARD, useClass: ForkOriginCheckGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditContextProbe },
    { provide: APP_INTERCEPTOR, useClass: RemoteNativeRefusalInterceptor },
    { provide: APP_INTERCEPTOR, useClass: RemoteStepUpInterceptor },
    { provide: CollabClientTrust, useValue: new CollabClientTrust({ fetchTrust: null, limitLog: new SocketLimitLog({ warn: () => undefined }) }) },
    { provide: PlatformAuditClient, useValue: { forward: auditForward } },
    { provide: AUDIT_SERVICE, useValue: { log: () => undefined, logWithContext: () => undefined } },
    { provide: EnvironmentService, useValue: env },
    { provide: WorkspaceRepo, useValue: workspaceRepo },
    {
      provide: UserRepo,
      useValue: {
        // User rows outlive their workspace row here, so a W0 token is stopped by the strategy's workspace check alone.
        findById: async (id: string, ws: string) => [USER_A, USER_B].find((u) => u.id === id && u.workspaceId === ws),
      },
    },
    {
      provide: UserSessionRepo,
      useValue: {
        // No freshness in metadata: every session is STALE for the step-up check (row 9).
        findActiveById: async (id: string) =>
          ({
            [SESSION_A]: { id, userId: USER_A.id, workspaceId: WS_A.id, metadata: {} },
            [SESSION_B]: { id, userId: USER_B.id, workspaceId: WS_B.id, metadata: {} },
          })[id],
      },
    },
    { provide: SessionActivityService, useValue: { trackActivity: () => undefined } },
    { provide: WorkspaceService, useValue: workspaceService },
    { provide: WorkspaceInvitationService, useValue: {} },
    { provide: WorkspaceAbilityFactory, useValue: { createForUser: () => ({ cannot: () => false, can: () => true }) } },
    { provide: SpaceAbilityFactory, useValue: { createForUser: async () => ({ cannot: () => false, can: () => true }) } },
    { provide: LicenseCheckService, useValue: {} },
    { provide: SpaceService, useValue: { updateSpace: async () => (sink('spaceUpdate'), { ok: true }) } },
    { provide: SpaceMemberService, useValue: {} },
    { provide: SpaceMemberRepo, useValue: {} },
    {
      provide: ShareService,
      useValue: {
        isSharingAllowed: async () => true,
        getShareForPage: async () => (sink('seoShareLookup'), undefined),
      },
    },
    { provide: ShareRepo, useValue: { findById: async (id: string) => (sink(`shareFind:${id}`), shares[id]) } },
    { provide: PageRepo, useValue: {} },
    { provide: PagePermissionRepo, useValue: { hasRestrictedAncestor: async () => false } },
    { provide: PageAccessService, useValue: {} },
    {
      provide: AuthService,
      useValue: { setup: async () => (sink('setup'), { workspace: { id: 'new-ws' }, authToken: 'new-token' }) },
    },
    { provide: SessionService, useValue: {} },
    {
      provide: WorkspaceResolver,
      useValue: {
        resolveDefaultWorkspaceId: async () => {
          sink('serviceResolve');
          if (db.workspaces.length === 0) throw new ServiceUnavailableException('no workspace provisioned');
          return db.workspaces[0].id;
        },
      },
    },
    { provide: ServiceWorkspaceService, useValue: {} },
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
let ipCounter = 0;

/**
 * One request on its own socket, written byte for byte (light-my-request would normalize the target). Each request
 * gets its own X-Real-IP unless one is given, so the public throttler's per-client bucket (and its X-RateLimit
 * headers) never couples two requests except in row 12, which names one client on purpose.
 */
function raw(method: string, target: string, headers: Record<string, string> = {}, body = ''): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const all: Record<string, string> = { Host: HOST, 'X-Real-IP': `10.97.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`, ...headers };
    const lines = [`${method} ${target} HTTP/1.1`, 'Connection: close'];
    for (const [k, v] of Object.entries(all)) lines.push(`${k}: ${v}`);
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
  seen.audit.length = 0;
  seen.sinks.length = 0;
  auditForward.mockClear();
};

/** One request and everything it caused, isolated from the requests around it. */
async function probe(method: string, target: string, headers: Record<string, string> = {}, body = '') {
  reset();
  const res = await raw(method, target, headers, body);
  return {
    res,
    lookups: seen.domainLookups,
    pings: seen.postgresPings,
    audit: JSON.parse(JSON.stringify(seen.audit)) as unknown[],
    sinks: [...seen.sinks],
    refusals: auditForward.mock.calls.map(([rows]) => rows.map((r: { event: string; actorId: string }) => [r.event, r.actorId])),
  };
}
type Probe = Awaited<ReturnType<typeof probe>>;

/** The five request-target forms of one origin-form path. */
const FORMS: ReadonlyArray<readonly [string, (p: string) => string]> = [
  ['O', (p) => p],
  ['A', (p) => `http://${HOST}${p}`],
  ['A′', (p) => `http://attacker.example${p}`],
  ['A″', (p) => `https://${HOST}:3000${p}${p.includes('?') ? '&' : '?'}q=1`],
  ['D', (p) => `/${p}`],
];
const NON_ORIGIN = FORMS.filter(([f]) => f !== 'O');

/** Sends `path` in every form; returns origin form's probe and each other form's, labelled. */
async function inEveryForm(method: string, path: string, headers: Record<string, string> = {}, body = '') {
  const out: Array<[string, Probe]> = [];
  for (const [form, make] of FORMS) out.push([form, await probe(method, make(path), headers, body)]);
  return out;
}

/**
 * The W1 rule: everything observable equals origin form's. On a route CoreModule EXCLUDES from the middleware
 * (auth/setup, health, health/live) the exclusion matches origin-form paths only, so a non-origin form runs the
 * middleware there (one lookup, an audit context): `middlewareExcluded` lifts those two from the comparison, and
 * the row pins the difference itself (`expectExcludedOnlyInOriginForm`).
 */
function expectSameAsOrigin(results: Array<[string, Probe]>, opts: { middlewareExcluded?: boolean } = {}) {
  const [[, o], ...rest] = results;
  const view = (p: Probe) => ({
    response: comparable(p.res),
    sinks: p.sinks,
    refusals: p.refusals,
    pings: p.pings,
    ...(opts.middlewareExcluded ? {} : { lookups: p.lookups, audit: p.audit }),
  });
  for (const [form, p] of rest) expect([form, view(p)]).toEqual([form, view(o)]);
  return o;
}

/**
 * The documented difference on a middleware-excluded route: origin form runs no workspace lookup; every other form
 * runs one (and, when the request reaches the interceptors, carries the audit context the middleware set).
 */
function expectExcludedOnlyInOriginForm(results: Array<[string, Probe]>) {
  expect(Object.fromEntries(results.map(([f, p]) => [f, p.lookups]))).toEqual({ O: 0, A: 1, 'A′': 1, 'A″': 1, D: 1 });
}

const token = (user = USER_A, session = SESSION_A, secret = SECRET) =>
  sign({ sub: user.id, workspaceId: user.workspaceId, type: JwtType.ACCESS, sessionId: session }, secret, { expiresIn: '1h' });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** Row 5/prefix-excluded: ShareSeoController serves `apps/client/dist/index.html`; point it at a throw-away copy. */
const CLIENT_DIST = join(__dirname, '..', '..', '..', '..', 'client', 'dist');
let fixtureDir: string;
let restoreFs: Array<() => void> = [];

beforeAll(async () => {
  process.env.PUBLIC_RATE_LIMIT_MAX = String(PUBLIC_LIMIT);
  process.env.PUBLIC_RATE_LIMIT_TTL_MS = '60000';
  process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SERVICE_SECRET;

  fixtureDir = mkdtempSync(join(tmpdir(), 'ccc-970-dist-'));
  writeFileSync(join(fixtureDir, 'index.html'), '<html><head><title>Docmost</title><!--meta-tags--></head></html>');
  const real = { existsSync: fs.existsSync, createReadStream: fs.createReadStream, readFileSync: fs.readFileSync };
  const redirect = (p: unknown) => (typeof p === 'string' && p.startsWith(CLIENT_DIST) ? fixtureDir + p.slice(CLIENT_DIST.length) : p);
  const spies = [
    jest.spyOn(fs, 'existsSync').mockImplementation((p) => real.existsSync(redirect(p) as fs.PathLike)),
    jest.spyOn(fs, 'createReadStream').mockImplementation(((p: fs.PathLike, o?: any) => real.createReadStream(redirect(p) as fs.PathLike, o)) as any),
  ];
  restoreFs = spies.map((s) => () => s.mockRestore());

  const moduleRef = await Test.createTestingModule({
    imports: [
      ClsModule.forRoot({ global: true, middleware: { mount: true } }),
      // The stock ThrottlerGuard on AuthController needs the module; its headers would couple requests, so off.
      ThrottlerModule.forRoot({ throttlers: [{ name: 'ignored', ttl: 60_000, limit: 100_000, setHeaders: false }] }),
      ProbeCoreModule,
    ],
  })
    .overrideGuard(NativeAuthModeGuard)
    .useFactory({
      factory: (reflector: Reflector) => {
        const real = new NativeAuthModeGuard('remote', reflector);
        return { canActivate: (ctx: ExecutionContext) => (gates.nativeAuth ? real.canActivate(ctx) : true) };
      },
      inject: [Reflector],
    })
    .compile();
  // main.ts's adapter options, plugins, prefix, hooks, pipe and interceptor.
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      trustProxy: true,
      routerOptions: { maxParamLength: 1000, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true },
    }),
  );
  app.setGlobalPrefix('api', { exclude: ['robots.txt', 'share/:shareId/p/:pageSlug', 'mcp'] });
  await app.register(fastifyCookie as any);
  const instance = app.getHttpAdapter().getInstance();
  const frameHeader = resolveFrameHeader(env.isIframeEmbedAllowed(), env.getIframeAllowedOrigins())!;
  const frameHeaderSkippedPrefixes = ['/api/files/', '/share/'];
  instance.addHook('onSend', (req: any, reply: any, payload: unknown, done: (e: null, p: unknown) => void) => {
    if (frameHeaderSkippedPrefixes.some((p) => req.url.startsWith(p))) return done(null, payload);
    reply.header(frameHeader.name, frameHeader.value);
    done(null, payload);
  });
  instance.addHook('onRequest', (request: any, _reply: unknown, done: () => void) => {
    request.raw.ip = request.ip;
    done();
  });
  instance.addHook('preHandler', mainTsWorkspaceHook);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true }));
  app.useGlobalInterceptors(new TransformHttpResponseInterceptor(app.get(Reflector)));
  await app.init();
  await instance.listen({ port: 0, host: '127.0.0.1' });
  port = (app.getHttpServer().address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
  for (const r of restoreFs) r();
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  delete process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
});

beforeEach(() => {
  W1();
  gates.nativeAuth = true;
  reset();
});

/** semver `a >= b` for plain x.y.z versions. */
const atLeast = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
};

describe('the harness is the engine’s: installed versions, main.ts and CoreModule pins', () => {
  it('runs on @nestjs/platform-fastify >= 11.2.12 with @fastify/middie >= 9.3.10 (the fixed releases)', () => {
    const platformPkg = require.resolve('@nestjs/platform-fastify/package.json');
    const platform = JSON.parse(readFileSync(platformPkg, 'utf8')).version as string;
    // middie as platform-fastify resolves it (the copy that actually runs), not whatever is hoisted.
    const middiePkg = createRequire(platformPkg).resolve('@fastify/middie/package.json');
    const middie = JSON.parse(readFileSync(middiePkg, 'utf8')).version as string;
    expect([platform, atLeast(platform, '11.2.12')]).toEqual([platform, true]);
    expect([middie, atLeast(middie, '9.3.10')]).toEqual([middie, true]);
  });

  it('main.ts still passes these adapter options and installs these hooks', () => {
    const src = readFileSync(MAIN_TS, 'utf8');
    expect(src).toMatch(/new FastifyAdapter\(\{\s*trustProxy: true,/);
    expect(src).toContain('ignoreTrailingSlash: true,');
    expect(src).toContain('ignoreDuplicateSlashes: true,');
    expect(src).toContain("app.setGlobalPrefix('api', {\n    exclude: ['robots.txt', 'share/:shareId/p/:pageSlug', 'mcp'],");
    expect(src).toContain("req.originalUrl.startsWith('/api') &&\n        !excludedPaths.some((path) => req.originalUrl.startsWith(path))");
    expect(src).toContain("if (!req.raw?.['workspaceId'] && req.originalUrl !== '/api') {\n          throw new NotFoundException('Workspace not found');");
    expect(src).toContain("const frameHeaderSkippedPrefixes = ['/api/files/', '/share/'];");
    expect(src).toContain('if (frameHeaderSkippedPrefixes.some((p) => req.url.startsWith(p))) {');
    expect(src).toContain('(request.raw as any).ip = request.ip;');
    expect(src).toContain('await app.register(fastifyCookie);');
    expect(src).toContain('new ValidationPipe({\n      whitelist: true,\n      stopAtFirstError: true,\n      transform: true,\n    }),');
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

describe('row 1: a @Public route (POST /api/workspace/public)', () => {
  it('W1: every form is origin form’s 200, one lookup, the same audit context (the middleware runs for all of them)', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/workspace/public', {}, '{}'));
    expect(o.res.status).toBe(200);
    expect(JSON.parse(o.res.body).data).toMatchObject({ id: WS_A.id, name: WS_A.name });
    expect(o.lookups).toBe(1);
    expect(o.audit).toEqual([expect.objectContaining({ workspaceId: WS_A.id, ipAddress: '127.0.0.1' })]);
    expect(o.sinks).toEqual([`publicData:${WS_A.id}`]);
  });

  it('W0: no form returns workspace data (origin form: the preHandler 404; other forms: the handler’s 404)', async () => {
    W0();
    for (const [form, p] of await inEveryForm('POST', '/api/workspace/public', {}, '{}')) {
      expect([form, p.res.status]).toEqual([form, 404]);
      expect(p.res.body).not.toContain(WS_A.id);
      expect(p.sinks.filter((s) => s !== 'publicData:null')).toEqual([]);
    }
  });
});

describe('row 2: a protected route (POST /api/workspace/info)', () => {
  const PROTECTED = '/api/workspace/info';

  it('W1, no credential: the same 401 in every form', async () => {
    expect(expectSameAsOrigin(await inEveryForm('POST', PROTECTED, {}, '{}')).res.status).toBe(401);
  });

  it('W1, a forged or garbage token: the same 401 in every form', async () => {
    for (const auth of [bearer(token(USER_A, SESSION_A, 'not-the-secret')), { Authorization: 'Bearer x.y.z' }]) {
      const o = expectSameAsOrigin(await inEveryForm('POST', PROTECTED, auth, '{}'));
      expect(o.res.status).toBe(401);
      expect(o.sinks).toEqual([]);
    }
  });

  it('W1, a validly signed token whose session is gone: the same 401 in every form', async () => {
    const gone = token(USER_A, '0199a000-0000-7000-8000-0000000000dd');
    const o = expectSameAsOrigin(await inEveryForm('POST', PROTECTED, bearer(gone), '{}'));
    expect(o.res.status).toBe(401);
    expect(o.sinks).toEqual([]);
  });

  it('W1, a valid token: the same 200 and data in every form', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', PROTECTED, bearer(token()), '{}'));
    expect(o.res.status).toBe(200);
    expect(JSON.parse(o.res.body)).toEqual({ data: { id: WS_A.id, name: WS_A.name }, success: true, status: 200 });
  });

  it('W0: a valid-looking token reaches no handler in any form', async () => {
    W0();
    for (const [form, p] of await inEveryForm('POST', PROTECTED, bearer(token()), '{}')) {
      expect([form, [401, 404].includes(p.res.status)]).toEqual([form, true]);
      expect([form, p.sinks]).toEqual([form, []]);
    }
  });
});

describe('row 3: W2, a token for workspace B while the engine serves A', () => {
  it('is 401 "Workspace does not match" in every form (the middleware sets the workspace for every form)', async () => {
    W2();
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/workspace/info', bearer(token(USER_B, SESSION_B)), '{}'));
    expect(o.res.status).toBe(401);
    expect(JSON.parse(o.res.body).message).toBe('Workspace does not match');
    expect(o.sinks).toEqual([]);
  });
});

describe('row 4: a real un-annotated route (no @Public, no auth guard, no ledger entry)', () => {
  it('is the fail-closed 403 in every form, and its handler never runs', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/ccc-unannotated-probe', bearer(token()), '{}'));
    expect(o.res.status).toBe(403);
    expect(JSON.parse(o.res.body).message).toBe('route has no authorization decision');
    expect(o.sinks).toEqual([]);
  });
});

describe('row 5: @Public + @AuthWorkspace share routes (POST /api/shares/info)', () => {
  it('W1: the workspace’s own share is the same 200 in every form', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/shares/info', {}, JSON.stringify({ shareId: SHARE_A })));
    expect(o.res.status).toBe(200);
    expect(JSON.parse(o.res.body).data).toMatchObject({ id: SHARE_A });
  });

  it('W1: another workspace’s share is the same 404 in every form', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/shares/info', {}, JSON.stringify({ shareId: SHARE_B })));
    expect(o.res.status).toBe(404);
    expect(o.res.body).not.toContain(SHARE_B);
  });

  it('W0: no form reaches the share lookup (origin form: the preHandler 404; other forms: @AuthWorkspace’s 400)', async () => {
    W0();
    for (const [form, p] of await inEveryForm('POST', '/api/shares/info', {}, JSON.stringify({ shareId: SHARE_A }))) {
      expect([form, p.res.status]).toEqual([form, form === 'O' ? 404 : 400]);
      expect([form, p.sinks]).toEqual([form, []]);
    }
  });
});

describe('row 6: the service bridge (GET /api/service/workspace/default)', () => {
  const PATH = '/api/service/workspace/default';

  it('W1: no secret, a wrong secret, the right secret: the same 401, 401, 200 in every form', async () => {
    const none = expectSameAsOrigin(await inEveryForm('GET', PATH));
    const wrong = expectSameAsOrigin(await inEveryForm('GET', PATH, { 'x-authz-service-secret': 'wrong' }));
    const right = expectSameAsOrigin(await inEveryForm('GET', PATH, { 'x-authz-service-secret': SERVICE_SECRET }));
    expect([none.res.status, wrong.res.status, right.res.status]).toEqual([401, 401, 200]);
    expect([none.sinks, wrong.sinks]).toEqual([[], []]);
    expect(JSON.parse(right.res.body)).toEqual({ workspaceId: WS_A.id });
  });

  it('W0: without the secret no form reaches the resolver; with it, every non-preHandler form is its own 503', async () => {
    W0();
    for (const [form, p] of await inEveryForm('GET', PATH)) {
      expect([form, [401, 404].includes(p.res.status), p.sinks]).toEqual([form, true, []]);
    }
    for (const [form, p] of await inEveryForm('GET', PATH, { 'x-authz-service-secret': SERVICE_SECRET })) {
      expect([form, p.res.status]).toEqual([form, form === 'O' ? 404 : 503]);
      expect(p.res.body).not.toContain(WS_A.id);
    }
  });
});

describe('row 7: a remote-refusal route (POST /api/workspace/update, WorkspaceController.updateWorkspace)', () => {
  it('a valid owner token gets the same 404 and exactly one refusal row in every form; the handler never runs', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/workspace/update', bearer(token()), JSON.stringify({ name: 'Renamed' })));
    expect(o.res.status).toBe(404);
    expect(o.sinks).toEqual([]);
    expect(o.refusals).toEqual([[[expect.any(String), USER_A.id]]]);
  });
});

describe('row 8: the origin check (cookie-style cross-site POST)', () => {
  it('a cross-site Origin is the same 403 in every form', async () => {
    const o = expectSameAsOrigin(await inEveryForm('POST', '/api/workspace/public', { Origin: 'http://attacker.example' }, '{}'));
    expect(o.res.status).toBe(403);
    expect(o.sinks).toEqual([]);
  });

  it('an Origin naming the URL authority is judged against the Host header, never the URL text', async () => {
    // Control: a same-origin POST (Origin host = Host header) passes.
    const ok = await probe('POST', '/api/workspace/public', { Origin: `http://${HOST}` }, '{}');
    expect(ok.res.status).toBe(200);
    // The URL names HOST and the Origin agrees with the URL, but the Host header is foreign: refused in every form.
    for (const [form, make] of FORMS) {
      const p = await probe('POST', make('/api/workspace/public'), { Host: 'evil.example', Origin: `http://${HOST}` }, '{}');
      expect([form, p.res.status, p.sinks]).toEqual([form, 403, []]);
    }
  });
});

describe('row 9: a step-up route (POST /api/spaces/update) with a stale session', () => {
  it('is the same 403 step_up_required in every form; the handler never runs', async () => {
    const o = expectSameAsOrigin(
      await inEveryForm('POST', '/api/spaces/update', bearer(token()), JSON.stringify({ spaceId: SPACE_ID, name: 'Renamed' })),
    );
    expect(o.res.status).toBe(403);
    expect(o.res.body).toContain('step_up_required');
    expect(o.sinks).toEqual([]);
  });
});

describe('row 10: POST /api/auth/setup', () => {
  const BODY = JSON.stringify({ name: 'Admin', email: 'admin@example.com', password: 'correct-horse-battery', workspaceName: 'W' });

  it('remote mode: the native-auth gate 404s it in every form and every workspace state; setup never runs', async () => {
    for (const state of [W1, W0]) {
      state();
      const results = await inEveryForm('POST', '/api/auth/setup', {}, BODY);
      const o = expectSameAsOrigin(results, { middlewareExcluded: true });
      expect(o.res.status).toBe(404);
      expect(o.sinks).toEqual([]);
      if (state === W1) expectExcludedOnlyInOriginForm(results);
    }
  });

  it('with that gate lifted, SetupGuard decides in every form: W1 the same 403, W0 the same 200', async () => {
    gates.nativeAuth = false;
    const done = expectSameAsOrigin(await inEveryForm('POST', '/api/auth/setup', {}, BODY), { middlewareExcluded: true });
    expect([done.res.status, done.sinks]).toEqual([403, []]);
    W0();
    const fresh = expectSameAsOrigin(await inEveryForm('POST', '/api/auth/setup', {}, BODY), { middlewareExcluded: true });
    expect([fresh.res.status, fresh.sinks]).toEqual([200, ['setup']]);
  });
});

describe('row 11: /api/health and /api/health/live', () => {
  it.each([['/api/health/live'], ['/api/health']])('%s: the same 200 in every form', async (path) => {
    const results = await inEveryForm('GET', path);
    const o = expectSameAsOrigin(results, { middlewareExcluded: true });
    expect(o.res.status).toBe(200);
    expect(o.pings).toBe(path === '/api/health' ? 1 : 0);
    // Documented difference (not authz): the `health` exclusion matches origin-form paths, so origin form runs no
    // workspace lookup while a non-origin form runs one (Nest 11.2 runs middleware for it; 11.1 skipped it). The ALB
    // and ECS probes send origin form, so they stay lookup-free.
    expectExcludedOnlyInOriginForm(results);
  });

  it.each([['/api/health/live/'], ['/api/health/live?probe=ecs'], ['/api/health?probe=alb']])(
    'the probe spellings %s run no workspace lookup',
    async (target) => {
      const p = await probe('GET', target);
      expect([p.res.status, p.lookups]).toEqual([200, 0]);
    },
  );
});

describe('row 12: the @Public per-client throttler', () => {
  it('one client alternating forms on one route is limited at limit+1, whatever the form', async () => {
    const client = { 'X-Real-IP': '10.12.12.12' };
    const statuses: number[] = [];
    for (let i = 0; i <= PUBLIC_LIMIT; i++) {
      const [, make] = FORMS[i % FORMS.length];
      statuses.push((await probe('POST', make('/api/workspace/public'), client, '{}')).res.status);
    }
    expect(statuses).toEqual([...Array(PUBLIC_LIMIT).fill(200), 429]);
    // Every form is over the limit now, origin form included.
    for (const [form, make] of FORMS) {
      expect([form, (await probe('POST', make('/api/workspace/public'), client, '{}')).res.status]).toEqual([form, 429]);
    }
  });
});

describe('row 13: the workspace lookup fails', () => {
  it('is a 500 in every form and no handler runs', async () => {
    db.lookupError = new Error('database is down');
    for (const [form, p] of await inEveryForm('POST', '/api/workspace/public', {}, '{}')) {
      expect([form, p.res.status, p.sinks]).toEqual([form, 500, []]);
      expect(p.res.body).not.toContain('database is down');
    }
  });
});

describe('row 14: malformed targets never reach an API handler', () => {
  it.each([
    [`ftp://${HOST}/api/workspace/public`],
    ['*api/workspace/public'],
    [`http://${HOST}?x=/api/workspace/public`],
    [`http://${HOST}`],
    ['http:///api/workspace/public'],
  ])('%s is refused as not found or bad request, the handler never runs', async (target) => {
    const p = await probe('POST', target, {}, '{}');
    expect([400, 404]).toContain(p.res.status);
    expect(p.sinks).toEqual([]);
    expect(p.res.body).not.toContain(WS_A.id);
  });
});

describe('prefix-excluded routes (/share/:id/p/:slug, /robots.txt) under Nest 11.2', () => {
  it('robots.txt: the same 200 in every form; middleware runs (the counter is live) and nothing errors', async () => {
    const results = await inEveryForm('GET', '/robots.txt');
    const o = expectSameAsOrigin(results);
    expect(o.res.status).toBe(200);
    expect(o.res.body).toContain('User-Agent: *');
    expect(o.lookups).toBe(1);
  });

  it('a share page: the same 200 document in every form (row 15’s frame header aside), one share lookup each', async () => {
    const results = await inEveryForm('GET', `/share/${SHARE_A}/p/some-page-abc`);
    const strip = (p: Probe) => ({ ...p, res: { ...p.res, headers: { ...p.res.headers, 'x-frame-options': undefined } } });
    const o = expectSameAsOrigin(results.map(([f, p]) => [f, strip(p)]));
    expect(o.res.status).toBe(200);
    expect(o.res.body).toContain('<title>Docmost</title>');
    expect(o.sinks).toEqual(['seoShareLookup']);
    // The middleware's lookup plus the controller's own (it duplicates DomainMiddleware for this route).
    expect(o.lookups).toBe(2);
  });
});

describe('row 15 (documented, not authz): main.ts’s frame-header hook tests req.url text', () => {
  it.each([[`/share/${SHARE_A}/p/some-page-abc`], ['/api/files/nothing-here']])(
    '%s: origin form skips X-Frame-Options; every other form gets the stricter SAMEORIGIN',
    async (path) => {
      const results = await inEveryForm('GET', path);
      expect(Object.fromEntries(results.map(([f, p]) => [f, p.res.headers['x-frame-options']]))).toEqual({
        O: undefined,
        A: 'SAMEORIGIN',
        'A′': 'SAMEORIGIN',
        'A″': 'SAMEORIGIN',
        D: 'SAMEORIGIN',
      });
    },
  );
});
