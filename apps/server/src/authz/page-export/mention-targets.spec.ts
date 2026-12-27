import { BadRequestException, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { CLS_REQ, ClsServiceManager } from 'nestjs-cls';
import Fastify from 'fastify';
import { ExportService } from '../../integrations/export/export.service';
import { PdpPagePermissionRepo } from '../pdp-page-permission.repo';
import { ACTING_SERVICE_APPLIED, ACTING_SERVICE_APPLIED_HEADER, filterMentionTargets } from './mention-targets';
import { actingServiceEchoHook } from './acting-service-echo';

// The worker's own pure serializer runs in-process (the real-worker spec pins it against the real worker).
jest.mock('../../editor-compat/content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../../editor-compat/content-parse/content-parse.service');
  const { serializeForExport } = jest.requireActual('../../editor-compat/content-parse/content-parse.worker');
  return {
    ...actual,
    serializePageContent: async (json: unknown, format: string) =>
      serializeForExport(json, format, actual.CONTENT_PARSE_LIMITS.maxChars),
  };
});
// ESM-only; slugs the mention links.
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/\s+/g, '-') }));

/**
 * Page mentions in an export: the mentioned page's current title and slug are shown only for pages the exporting
 * user may view — on the single-page export too — and, when the request names an acting service account
 * (`x-ccc-acting-service`), only for pages that account may ALSO view. Driven through the real
 * `ExportService.exportPages` (single page) with a stubbed repo and query builder.
 */
const WS = 'ws-1';
const SA = '00000000-0000-4000-8000-0000000005a1';
const USER = 'user-1';
const HOST = 'host-page';
const OPEN = '00000000-0000-4000-8000-0000000000a1'; // the user and the service account can view it
const USER_ONLY = '00000000-0000-4000-8000-0000000000a2'; // the user can, the service account cannot
const HIDDEN = '00000000-0000-4000-8000-0000000000a3'; // nobody here can

const mention = (id: string, label: string) => ({
  type: 'mention',
  attrs: { id: `m-${id}`, label, entityType: 'page', entityId: id, slugId: `stored-${id}`, creatorId: null },
});
const HOST_CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        mention(OPEN, 'old open label'),
        { type: 'text', text: ' ' },
        mention(USER_ONLY, 'old user-only label'),
        { type: 'text', text: ' ' },
        mention(HIDDEN, 'old hidden label'),
      ],
    },
  ],
};
const TARGETS = [
  { id: OPEN, slugId: 'sOpen', title: 'Open Now', space: { slug: 'eng' } },
  { id: USER_ONLY, slugId: 'sUser', title: 'User Only Now', space: { slug: 'eng' } },
  { id: HIDDEN, slugId: 'sHidden', title: 'Hidden Now', space: { slug: 'hr' } },
];

function fakeDb() {
  const pageQueries: unknown[][] = [];
  return {
    pageQueries,
    db: {
      selectFrom(table: string) {
        let ids: string[] = [];
        const chain: any = {
          select: () => chain,
          where: (col: string, op: string, v: unknown) => {
            if (col === 'id' && op === 'in') ids = v as string[];
            return chain;
          },
          execute: async () => {
            if (table !== 'pages') return [];
            pageQueries.push(ids);
            return TARGETS.filter((t) => ids.includes(t.id));
          },
          executeTakeFirst: async () => (table === 'workspaces' ? { hostname: 'wiki' } : undefined),
        };
        return chain;
      },
    },
  };
}

type Leg = (ids: string[]) => Promise<string[] | null>;

/** A repo with the remote-mode service leg (the real PdpPagePermissionRepo method over a stub PDP client). */
function pdpRepo(userLeg: Leg, serviceLeg: Leg) {
  const calls: Array<{ subject: unknown; ids: string[] }> = [];
  const authz = {
    tryFilterResources: async (subject: any, _perm: string, _type: string, ids: string[]) => {
      calls.push({ subject, ids });
      return subject.subjectType === 'service' ? serviceLeg(ids) : userLeg(ids);
    },
  };
  const repo = new PdpPagePermissionRepo({} as never, {} as never, {} as never, authz as never);
  return { repo, calls };
}

function exportService(repo: unknown) {
  const { db, pageQueries } = fakeDb();
  const pageRepo = {
    findById: async (id: string) =>
      id === HOST ? { id: HOST, slugId: 'host', title: 'Host', spaceId: 'sp', workspaceId: WS, content: HOST_CONTENT } : undefined,
    withSpace: () => 'space',
  };
  const svc = new ExportService(pageRepo as never, repo as never, db as never, {} as never, {} as never, {
    getUrl: () => 'https://wiki.test',
  } as never);
  return { svc, pageQueries };
}

/** Runs `fn` inside a request scope whose raw request carries `headers`; resolves to [result, raw request]. */
async function inRequest<T>(
  headers: Record<string, unknown>,
  fn: () => Promise<T>,
  req: Record<string | symbol, unknown> = { headers },
) {
  const cls = ClsServiceManager.getClsService();
  const result = await cls.run(async () => {
    cls.set(CLS_REQ, req);
    return fn();
  });
  return { result, req };
}

const exportMarkdown = (svc: ExportService) =>
  svc.exportPages(HOST, 'markdown', false, false, USER).then((r) => (r as { content: string }).content);

const allow: Leg = async (ids) => ids;
const userView: Leg = async (ids) => ids.filter((id) => id !== HIDDEN);
const serviceView: Leg = async (ids) => ids.filter((id) => id === OPEN);

describe('export page mentions: the user, and an acting service account too', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('a single-page export shows current titles only for pages the exporting user may view', async () => {
    const { repo, calls } = pdpRepo(userView, allow);
    const { svc } = exportService(repo);
    const { result: md, req } = await inRequest({}, () => exportMarkdown(svc));
    expect(md).toContain('[Open Now](https://wiki.test/s/eng/p/open-now-sOpen)');
    expect(md).toContain('[User Only Now](https://wiki.test/s/eng/p/user-only-now-sUser)');
    expect(md).not.toContain('Hidden Now');
    expect(md).toContain('[old hidden label](https://wiki.test/s/undefined/p/old-hidden-label-stored-');
    expect(calls).toEqual([
      { subject: { provider: 'docmost', externalId: USER }, ids: [HOST] }, // the export's own root check
      { subject: { provider: 'docmost', externalId: USER }, ids: [OPEN, USER_ONLY, HIDDEN] },
    ]);
    expect(req[ACTING_SERVICE_APPLIED]).toBeUndefined(); // no acting service account → no echo
  });

  it('with an acting service account: only pages BOTH may view show their current title, and the echo is recorded', async () => {
    const { repo, calls } = pdpRepo(userView, serviceView);
    const { svc, pageQueries } = exportService(repo);
    const { result: md, req } = await inRequest({ 'x-ccc-acting-service': SA }, () => exportMarkdown(svc));
    expect(md).toContain('[Open Now](https://wiki.test/s/eng/p/open-now-sOpen)');
    expect(md).not.toContain('User Only Now');
    expect(md).not.toContain('Hidden Now');
    expect(md).toContain('[old user-only label](');
    // The service account is asked only about what the user may view; the titles are read only for both.
    expect(calls).toEqual([
      { subject: { provider: 'docmost', externalId: USER }, ids: [HOST] },
      { subject: { provider: 'docmost', externalId: USER }, ids: [OPEN, USER_ONLY, HIDDEN] },
      {
        // #1180: the service leg names the person it acts for.
        subject: { principalId: SA, subjectType: 'service', onBehalfOf: { provider: 'docmost', externalId: USER } },
        ids: [OPEN, USER_ONLY],
      },
    ]);
    expect(pageQueries).toEqual([[OPEN]]);
    expect(req[ACTING_SERVICE_APPLIED]).toBe(SA);
  });

  it('the service account check unanswered: 503, never "visible", and no echo', async () => {
    const { repo } = pdpRepo(userView, async () => null);
    const { svc } = exportService(repo);
    const raw: Record<string | symbol, unknown> = { headers: { 'x-ccc-acting-service': SA } };
    const outcome = await inRequest({}, () => exportMarkdown(svc), raw).then(
      () => 'resolved',
      (e) => e,
    );
    expect(outcome).toBeInstanceOf(ServiceUnavailableException);
    expect(raw[ACTING_SERVICE_APPLIED]).toBeUndefined();
  });

  it('a malformed acting-service header is a 400 (never read as absent), before any mention check', async () => {
    for (const bad of ['', 'a,b', ['a', 'b'], 'not a principal id!']) {
      const { repo, calls } = pdpRepo(userView, serviceView);
      const { svc } = exportService(repo);
      const err = await inRequest({ 'x-ccc-acting-service': bad }, () => exportMarkdown(svc)).then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect(((err as HttpException).getResponse() as { code: string }).code).toBe('acting_service_invalid');
      expect(calls).toEqual([{ subject: { provider: 'docmost', externalId: USER }, ids: [HOST] }]); // no mention check
    }
  });

  it('a page with no page mentions: nothing is asked, and the echo is recorded for an acting service account', async () => {
    const { repo, calls } = pdpRepo(userView, serviceView);
    const { req } = await inRequest({ 'x-ccc-acting-service': SA }, () =>
      filterMentionTargets(repo, { pageIds: [], userId: USER }),
    );
    expect(calls).toEqual([]);
    expect(req[ACTING_SERVICE_APPLIED]).toBe(SA);
  });

  it('native mode (a repo without the service leg) ignores the header: the user alone, no echo', async () => {
    const native = { filterAccessiblePageIds: jest.fn(async ({ pageIds }: { pageIds: string[] }) => pageIds) };
    const { result, req } = await inRequest({ 'x-ccc-acting-service': 'not a principal id!' }, () =>
      filterMentionTargets(native as never, { pageIds: [OPEN, HIDDEN], userId: USER }),
    );
    expect(result).toEqual([OPEN, HIDDEN]);
    expect(req[ACTING_SERVICE_APPLIED]).toBeUndefined();
  });

  it('outside a request scope: the user alone, no echo', async () => {
    const { repo, calls } = pdpRepo(userView, serviceView);
    expect(await filterMentionTargets(repo, { pageIds: [OPEN, HIDDEN], userId: USER })).toEqual([OPEN]);
    expect(calls).toHaveLength(1);
  });
});

describe('the acting-service echo hook', () => {
  const app = Fastify();
  beforeAll(async () => {
    app.addHook('onSend', actingServiceEchoHook());
    app.get('/applied', async (req) => {
      (req.raw as unknown as Record<symbol, unknown>)[ACTING_SERVICE_APPLIED] = SA;
      return 'ok';
    });
    app.get('/plain', async () => 'ok');
    await app.ready();
  });
  afterAll(() => app.close());

  it('adds the header only when the mention rule recorded an acting service account', async () => {
    const applied = await app.inject({ method: 'GET', url: '/applied' });
    expect(applied.headers[ACTING_SERVICE_APPLIED_HEADER]).toBe(SA);
    const plain = await app.inject({ method: 'GET', url: '/plain' });
    expect(plain.headers[ACTING_SERVICE_APPLIED_HEADER]).toBeUndefined();
  });
});

describe('PageExportModule wiring', () => {
  it('installs the echo hook as an onSend hook on the Fastify instance, and does nothing without one', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PageExportModule } = require('./page-export.module');
    const hooks: string[] = [];
    new PageExportModule({ httpAdapter: { getInstance: () => ({ addHook: (name: string) => hooks.push(name) }) } }).onModuleInit();
    expect(hooks).toEqual(['onSend']);
    expect(() => new PageExportModule(undefined).onModuleInit()).not.toThrow();
  });

  it('the app root (never the collab process) mounts PageExportModule beside the export module', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readFileSync } = require('fs');
    const src: string = readFileSync(require.resolve('../../app.module.ts'), 'utf8');
    expect(src).toMatch(/^import \{ PageExportModule \} from '\.\/authz\/page-export\/page-export\.module';$/m);
    // The root module's own `imports:` array (two-space indent; nested `forRootAsync({ imports })` sit deeper).
    const imports = src.match(/^@Module\(\{\n {2}imports: \[\n([\s\S]*?)\n {2}\],$/m);
    expect(imports).not.toBeNull();
    expect(imports![1]).toMatch(/^ {4}PageExportModule,/m);
    const collab: string = readFileSync(require.resolve('../../collaboration/server/collab-app.module.ts'), 'utf8');
    expect(collab).not.toContain('PageExportModule');
  });
});
