import 'reflect-metadata';
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Global,
  HttpCode,
  HttpStatus,
  Module,
  Post,
  Res,
  ValidationPipe,
} from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { KYSELY_MODULE_CONNECTION_TOKEN } from 'nestjs-kysely';
import type { FastifyReply } from 'fastify';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { ExportService } from '../../integrations/export/export.service';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { AUDIT_SERVICE } from '../../integrations/audit/audit.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { spyKysely, SpyQuery } from '../../service-bridge/kysely-spy.testkit';
import { ACTING_SERVICE_APPLIED_HEADER, filterMentionTargets } from './mention-targets';
import { PageExportModule } from './page-export.module';
import { VERSION_PAGE_ID_HEADER } from './page-version-export.controller';

jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase() }));

/**
 * Boots the REAL `PageExportModule` on Fastify (with CLS mounted as middleware and main.ts's ValidationPipe, as
 * app.module.ts and main.ts do) and proves that mounting it installs the `x-ccc-acting-service-applied` echo hook for
 * both routes that need it: its own version export, and an export route outside the module (standing in for the
 * native `POST /api/pages/export` in upstream's `ExportModule`). The platform refuses (503) an on-behalf-of export
 * without the echo, so a mount that loses the hook breaks both. Only the request's collaborators are stubbed.
 */
const SA = '00000000-0000-4000-8000-0000000005a1';
const WS = '00000000-0000-4000-8000-0000000000aa';
const USER = { id: '00000000-0000-4000-8000-000000000901' };
const PAGE_ID = '00000000-0000-4000-8000-000000000701';
const OTHER_PAGE_ID = '00000000-0000-4000-8000-000000000702';
const HIST_ID = '00000000-0000-4000-8000-000000000801';

// A service leg exists, so the mention rule reads the acting-service header (as in remote mode).
const permissionRepo = {
  filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) => pageIds,
  filterAccessiblePageIdsForService: async (ids: string[]) => ids,
};

/** Stands in for an export route of another module: resolves mentions, then sends the file itself via `@Res()`. */
@Controller('probe')
class OtherExportController {
  @HttpCode(HttpStatus.OK) // as the native `POST /api/pages/export`
  @Post('export')
  async export(@Res() res: FastifyReply): Promise<void> {
    await filterMentionTargets(permissionRepo as never, { pageIds: ['m'], userId: USER.id });
    res.send('other');
  }
}

@Module({ controllers: [OtherExportController] })
class OtherExportModule {}

const history = spyKysely((q: SpyQuery) =>
  q.sql.includes('"content"')
    ? [{ id: HIST_ID, title: 'v1', content: { type: 'doc', content: [] } }]
    : [{ id: HIST_ID, page_id: PAGE_ID, workspace_id: WS }],
);

@Global()
@Module({
  providers: [
    { provide: KYSELY_MODULE_CONNECTION_TOKEN(), useValue: history.db },
    { provide: PageRepo, useValue: { findById: async () => ({ id: PAGE_ID, spaceId: 'sp', workspaceId: WS }) } },
    { provide: PageAccessService, useValue: { validateCanView: async () => undefined } },
    { provide: AUDIT_SERVICE, useValue: { log: () => undefined } },
    { provide: AUTHZ_MODE, useValue: 'remote' },
    { provide: EnvironmentService, useValue: {} },
  ],
  exports: [KYSELY_MODULE_CONNECTION_TOKEN(), PageRepo, PageAccessService, AUDIT_SERVICE, AUTHZ_MODE, EnvironmentService],
})
class StubsModule {}

/** Version builds the stubbed `ExportService.exportPage` ran. */
let builds = 0;

/** The authenticated human, as the JWT strategy leaves them on the request. */
class AuthenticatedHuman implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    ctx.switchToHttp().getRequest().user = { user: USER, workspace: { id: WS } };
    return true;
  }
}

describe('PageExportModule, booted on Fastify', () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } }), StubsModule, PageExportModule, OtherExportModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(AuthenticatedHuman)
      // The version's build: resolve its mentions under the export's rule, as `ExportService.exportPage` does.
      .overrideProvider(ExportService)
      .useValue({
        exportPage: async () => {
          builds++;
          await filterMentionTargets(permissionRepo as never, { pageIds: ['m'], userId: USER.id });
          return 'built';
        },
      })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(() => app.close());

  const exportVersion = (headers: Record<string, string> = {}, pageId = PAGE_ID) =>
    app.inject({
      method: 'POST',
      url: '/pages/history/export',
      headers,
      payload: { historyId: HIST_ID, pageId, format: 'markdown' },
    });

  it('the version export, on behalf of a service account: the file, with the echo', async () => {
    const r = await exportVersion({ 'x-ccc-acting-service': SA });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('built');
    expect(r.headers[VERSION_PAGE_ID_HEADER]).toBe(PAGE_ID);
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBe(SA);
  });

  it('the version export for the human alone: no echo', async () => {
    const r = await exportVersion();
    expect(r.statusCode).toBe(200);
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBeUndefined();
  });

  it('a pageId that is not the version\'s page, through the whitelist pipe: 404, no page id, no build, no content read', async () => {
    const buildsBefore = builds;
    const readsBefore = history.calls.length;
    const r = await exportVersion({ 'x-ccc-acting-service': SA }, OTHER_PAGE_ID);
    expect(r.statusCode).toBe(404);
    expect(r.headers[VERSION_PAGE_ID_HEADER]).toBeUndefined();
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBeUndefined();
    expect(builds).toBe(buildsBefore);
    expect(history.calls.slice(readsBefore).some((q) => q.sql.includes('"content"'))).toBe(false);
  });

  it('an export route of another module gets the echo from the same hook', async () => {
    const r = await app.inject({ method: 'POST', url: '/probe/export', headers: { 'x-ccc-acting-service': SA } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('other');
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBe(SA);
  });

  it('that route for the human alone: no echo', async () => {
    const r = await app.inject({ method: 'POST', url: '/probe/export' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('other');
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBeUndefined();
  });
});
