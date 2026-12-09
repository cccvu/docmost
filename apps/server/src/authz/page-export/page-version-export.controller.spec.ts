import 'reflect-metadata';
import { ForbiddenException, HttpException, Logger, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ExportService } from '../../integrations/export/export.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { PageVersionExportController, PageVersionExportDto, VERSION_PAGE_ID_HEADER } from './page-version-export.controller';

const serializeCalls: Array<{ format: string; queue: any }> = [];
jest.mock('../../editor-compat/content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../../editor-compat/content-parse/content-parse.service');
  const { serializeForExport } = jest.requireActual('../../editor-compat/content-parse/content-parse.worker');
  return {
    ...actual,
    serializePageContent: async (json: unknown, format: string, queue: unknown) => {
      serializeCalls.push({ format, queue });
      const out = serializeForExport(json, format, actual.CONTENT_PARSE_LIMITS.maxChars);
      if (out === null) throw new actual.ContentTooComplexException();
      return out;
    },
  };
});
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/\s+/g, '-') }));

/**
 * `POST /api/pages/history/export`: one saved version as a Markdown/HTML file, authorized like `/pages/history/info`
 * (the version and its page exist in the caller's workspace, and the caller may view the page), built by the
 * single-page export from the VERSION's title and content, serialized in the conversion worker under the human's
 * turn, with the page id in `x-ccc-page-id`.
 */
const WS = 'ws-1';
const USER = { id: '00000000-0000-4000-8000-000000000901' };
const PAGE_ID = '00000000-0000-4000-8000-000000000701';
const HIST_ID = '00000000-0000-4000-8000-000000000801';
const MENTIONED = '00000000-0000-4000-8000-0000000000a1';

const versionContent = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'the version body ' },
        {
          type: 'mention',
          attrs: { id: 'm1', label: 'stored label', entityType: 'page', entityId: MENTIONED, slugId: 'stored', creatorId: null },
        },
      ],
    },
  ],
};

function fixture(over: { history?: any; page?: any; canView?: boolean } = {}) {
  const history =
    'history' in over
      ? over.history
      : { id: HIST_ID, pageId: PAGE_ID, workspaceId: WS, title: 'Plan v1', content: versionContent };
  const page =
    'page' in over
      ? over.page
      : { id: PAGE_ID, slugId: 'plan', title: 'Plan (current)', spaceId: 'sp', workspaceId: WS, content: { type: 'doc', content: [] } };
  const calls: string[] = [];
  const audits: any[] = [];
  const mentionChecks: Array<{ pageIds: string[]; userId: string }> = [];
  const pageHistoryRepo = {
    findById: jest.fn(async (id: string, opts: unknown) => {
      calls.push(`history:${id}:${JSON.stringify(opts)}`);
      return history ?? undefined;
    }),
  };
  const pageRepo = {
    findById: jest.fn(async (id: string) => {
      calls.push(`page:${id}`);
      return page ?? undefined;
    }),
    withSpace: () => 'space',
  };
  const pageAccessService = {
    validateCanView: jest.fn(async () => {
      calls.push('view');
      if (over.canView === false) throw new ForbiddenException();
    }),
  };
  const repo = {
    filterAccessiblePageIds: jest.fn(async (o: { pageIds: string[]; userId: string }) => {
      mentionChecks.push(o);
      return [];
    }),
  };
  const db = {
    selectFrom: () => {
      const chain: any = {
        select: () => chain,
        where: () => chain,
        execute: async () => [],
        executeTakeFirst: async () => ({ hostname: 'wiki' }),
      };
      return chain;
    },
  };
  const exportService = new ExportService(pageRepo as never, repo as never, db as never, {} as never, {} as never, {
    getUrl: () => 'https://wiki.test',
  } as never);
  const controller = new PageVersionExportController(
    pageHistoryRepo as never,
    pageRepo as never,
    pageAccessService as never,
    exportService,
    { log: (e: unknown) => audits.push(e) } as never,
  );
  const sent: { headers: Record<string, string>; body?: unknown } = { headers: {} };
  const res = {
    headers: (h: Record<string, string>) => Object.assign(sent.headers, h),
    send: (b: unknown) => {
      sent.body = b;
    },
  };
  const run = (dto: Partial<PageVersionExportDto> = { historyId: HIST_ID, format: 'markdown' as never }) =>
    controller.exportVersion(dto as PageVersionExportDto, USER as never, { id: WS } as never, res as never);
  return { run, calls, audits, sent, mentionChecks };
}

const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e) => (e instanceof HttpException ? e.getStatus() : `error:${(e as Error).message}`),
  );

describe('PageVersionExportController', () => {
  beforeEach(() => {
    serializeCalls.length = 0;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('is remote-only and authenticated (RemoteOnlyGuard before JwtAuthGuard, class-level)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PageVersionExportController)).toEqual([RemoteOnlyGuard, JwtAuthGuard]);
  });

  it('exports the VERSION (its title and content, not the current page) as Markdown, with the page id header', async () => {
    const f = fixture();
    await f.run();
    expect(f.calls).toEqual([`history:${HIST_ID}:{"includeContent":true}`, `page:${PAGE_ID}`, 'view']);
    const body = String(f.sent.body);
    expect(body).toMatch(/^# Plan v1/);
    expect(body).toContain('the version body');
    expect(body).not.toContain('Plan (current)');
    // The mention is resolved by the export's rule, for this user (here: not visible → the stored label).
    expect(f.mentionChecks).toEqual([{ pageIds: [MENTIONED], userId: USER.id }]);
    expect(body).toContain('[stored label](https://wiki.test/s/undefined/p/stored-label-stored)');
    expect(f.sent.headers).toEqual({
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'attachment; filename="Plan%20v1.md"',
      [VERSION_PAGE_ID_HEADER]: PAGE_ID,
    });
    // One interactive worker turn, the human's.
    expect(serializeCalls).toHaveLength(1);
    expect(serializeCalls[0].format).toBe('markdown');
    expect(serializeCalls[0].queue).toMatchObject({ principal: `user:${USER.id}`, budgetKey: `user:${USER.id}:export` });
    expect(f.audits).toEqual([
      expect.objectContaining({
        event: 'page.exported',
        resourceId: PAGE_ID,
        metadata: { title: 'Plan v1', format: 'markdown', historyId: HIST_ID, spaceId: 'sp' },
      }),
    ]);
  });

  it('HTML: text/html and a .html file', async () => {
    const f = fixture();
    await f.run({ historyId: HIST_ID, format: 'html' as never });
    expect(String(f.sent.body)).toMatch(/<h1[^>]*>Plan v1<\/h1>/);
    expect(f.sent.headers['Content-Type']).toBe('text/html; charset=utf-8');
    expect(f.sent.headers['Content-Disposition']).toBe('attachment; filename="Plan%20v1.html"');
  });

  it.each([
    ['the version does not exist', { history: null }, [`history:${HIST_ID}:{"includeContent":true}`]],
    ['the version is in another workspace', { history: { id: HIST_ID, pageId: PAGE_ID, workspaceId: 'other' } }, [`history:${HIST_ID}:{"includeContent":true}`]],
    ['its page does not exist', { page: null }, [`history:${HIST_ID}:{"includeContent":true}`, `page:${PAGE_ID}`]],
    ['its page is in another workspace', { page: { id: PAGE_ID, workspaceId: 'other' } }, [`history:${HIST_ID}:{"includeContent":true}`, `page:${PAGE_ID}`]],
  ])('404 when %s, before any view check or conversion', async (_n, over, calls) => {
    const f = fixture(over as never);
    const err = await f.run().then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(NotFoundException);
    expect(f.calls).toEqual(calls);
    expect(serializeCalls).toEqual([]);
    expect(f.sent.body).toBeUndefined();
  });

  it('a caller who cannot view the page is refused (403), with nothing converted, sent or audited', async () => {
    const f = fixture({ canView: false });
    expect(await status(f.run())).toBe(403);
    expect(serializeCalls).toEqual([]);
    expect(f.sent.body).toBeUndefined();
    expect(f.audits).toEqual([]);
  });

  it('the body: a UUID historyId and a format of markdown or html only', () => {
    const errs = (b: unknown) => validateSync(plainToInstance(PageVersionExportDto, b)).map((e) => e.property);
    expect(errs({ historyId: HIST_ID, format: 'markdown' })).toEqual([]);
    expect(errs({ historyId: HIST_ID, format: 'html' })).toEqual([]);
    expect(errs({ historyId: HIST_ID, format: 'json' })).toEqual(['format']);
    expect(errs({ historyId: 'not-a-uuid', format: 'html' })).toEqual(['historyId']);
    expect(errs({ format: 'html' })).toEqual(['historyId']);
  });
});
