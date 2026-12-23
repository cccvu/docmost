import {
  CanActivate,
  Controller,
  ExecutionContext,
  Global,
  HttpStatus,
  Injectable,
  MiddlewareConsumer,
  Module,
  NestModule,
  Post,
  UseGuards,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ClsModule, ClsService } from 'nestjs-cls';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { ShareRepo } from '@docmost/db/repos/share/share.repo';
import { AuditActorInterceptor } from '../../common/interceptors/audit-actor.interceptor';
import { AuditContextMiddleware } from '../../common/middlewares/audit-context.middleware';
import { AUDIT_SERVICE } from '../../integrations/audit/audit.service';
import { PlatformAuditService } from '../audit/platform-audit.service';
import { AuditIngestEvent, PlatformAuditClient } from '../audit/platform-audit.client';
import { HttpAuthzClient } from '../http-authz.client';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { SHARE_PUBLISH_REFUSED, SharePublishGate } from './share-publish.gate';
import { SharePublishInterceptor } from './share-publish.interceptor';

/**
 * A refused publish's audit row names the actor — NOT upstream Docmost code.
 *
 * The actor is stamped by AppModule's global `AuditActorInterceptor`; the gate runs in `SharePublishInterceptor`, a
 * global interceptor of a module AppModule reaches through DatabaseModule and AuthzModule. The source pin ties that
 * topology to the real modules; the app below rebuilds it with the real interceptors, middleware and audit service, so
 * a wiring that ran the gate before the actor stamp would write the row with no actor.
 */
const src = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');

describe('refused-publish audit actor — source pin', () => {
  it('AppModule stamps the actor; the share interceptor lives only in ShareLifecycleModule, two imports below', () => {
    const app = src('app.module.ts');
    const db = src('database/database.module.ts');
    const authz = src('authz/authz.module.ts');
    const share = src('authz/share-lifecycle/share-lifecycle.module.ts');
    expect(app).toMatch(/provide:\s*APP_INTERCEPTOR,\s*useClass:\s*AuditActorInterceptor/);
    expect(app).toMatch(/imports:\s*\[[^\]]*\bDatabaseModule\b/);
    expect(db).toMatch(/imports:\s*\[[\s\S]*\bAuthzModule,/);
    expect(app).not.toMatch(/SharePublishInterceptor/);
    expect(authz).toMatch(/imports:\s*\[[^\]]*\bShareLifecycleModule\b/);
    expect(share).toMatch(/provide:\s*APP_INTERCEPTOR,\s*useClass:\s*SharePublishInterceptor/);
  });
});

const USER = '0198c2a1-0000-7000-8000-000000000001';
const WS = '0198c2a1-0000-7000-8000-0000000000aa';
const PAGE = '0198c2a1-0000-7000-8000-000000000101';
const SPACE = '0198c2a1-0000-7000-8000-000000000301';

/** Stands in for JwtAuthGuard: guards run before every interceptor. */
@Injectable()
class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    ctx.switchToHttp().getRequest().user = { user: { id: USER }, workspace: { id: WS } };
    return true;
  }
}

// Named like the upstream controller: the interceptor keys on `<Controller>.<handler>`.
@Controller('shares')
class ShareController {
  @UseGuards(FakeJwtGuard)
  @Post('create')
  create() {
    return { ok: true };
  }
}

const forwarded: AuditIngestEvent[] = [];

@Global()
@Module({
  providers: [
    FakeJwtGuard,
    { provide: AUTHZ_MODE, useValue: 'remote' },
    // Edit without share on the page: the gate refuses on the page leg.
    { provide: HttpAuthzClient, useValue: { tryCheckBulk: async () => [true, false, true, true] } },
    { provide: PageRepo, useValue: { findById: async () => ({ id: PAGE, spaceId: SPACE, workspaceId: WS }) } },
    { provide: ShareRepo, useValue: { findById: async () => undefined } },
    {
      provide: AUDIT_SERVICE,
      inject: [ClsService],
      useFactory: (cls: ClsService) =>
        new PlatformAuditService(cls, {
          forward: async (events: AuditIngestEvent[]) => void forwarded.push(...events),
        } as unknown as PlatformAuditClient),
    },
  ],
  exports: [FakeJwtGuard, AUTHZ_MODE, HttpAuthzClient, PageRepo, ShareRepo, AUDIT_SERVICE],
})
class GlobalDepsModule {}

@Module({
  controllers: [ShareController],
  providers: [SharePublishGate, { provide: APP_INTERCEPTOR, useClass: SharePublishInterceptor }],
})
class ShareLikeModule {}

@Module({ imports: [ShareLikeModule] })
class AuthzLikeModule {}

@Module({ imports: [AuthzLikeModule] })
class DatabaseLikeModule {}

@Module({
  imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } }), GlobalDepsModule, DatabaseLikeModule],
  providers: [{ provide: APP_INTERCEPTOR, useClass: AuditActorInterceptor }],
})
class AppLikeModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(AuditContextMiddleware).forRoutes('*');
  }
}

describe('refused-publish audit actor — module wiring', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppLikeModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('the 403 writes one share.publish_refused row naming the refused user', async () => {
    const res = await app.inject({ method: 'POST', url: '/shares/create', payload: { pageId: PAGE } });
    expect(res.statusCode).toBe(HttpStatus.FORBIDDEN);
    await new Promise((r) => setImmediate(r));
    const rows = forwarded.filter((e) => e.event === SHARE_PUBLISH_REFUSED);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: USER, actorType: 'user', resourceId: PAGE });
  });
});
