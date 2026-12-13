/**
 * #643: the per-file import bounds, through the two upstream importer seams that apply them
 * (UPSTREAM_MODIFICATIONS #147 `import.service.ts`, #176 `file-import-task.service.ts`).
 *
 * wiki-v2 issue 1032: the importers' DOM passes run in the converter child (the `import-format` and
 * `import-attachments` ops), never on this thread. So the seams are observed at the converter's door: the conversion
 * functions and `runImportOp` are the real ones (one test runs the real converter), wrapped so a test can see whether,
 * and how, an importer called them; and loading an HTML parser on this thread is recorded (it must never happen).
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import {
  InternalServerErrorException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ClsServiceManager } from 'nestjs-cls';
import { defer, lastValueFrom } from 'rxjs';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import * as JSZip from 'jszip';

jest.mock('./content-parse.service', () => {
  const actual = jest.requireActual('./content-parse.service');
  const parseUntrustedContent = jest.fn((...a: unknown[]) => actual.parseUntrustedContent(...a));
  return {
    ...actual,
    parseUntrustedContent,
    // wiki-v2 issue 1032: an imported page's conversion (with its title, text and Yjs state, built in the child) is
    // observed as its conversion (`parse` below), then built as the child builds it (import-page.ts), in this realm
    // (a JSON copy: yjs refuses another realm's arrays, which the real child's reply holds here).
    convertImportPage: jest.fn(async (content: string, format: string, queue: unknown, page: unknown) => {
      const json = await parseUntrustedContent(content, format, queue);
      const { importPageFromJson } = jest.requireActual('../import/import-page');
      return importPageFromJson(JSON.parse(JSON.stringify(json)), page);
    }),
    untrustedMarkdownToHtml: jest.fn((...a: unknown[]) => actual.untrustedMarkdownToHtml(...a)),
    runImportOp: jest.fn((...a: unknown[]) => actual.runImportOp(...a)),
  };
});
// wiki-v2 issue 1032: cheerio loaded on this thread (by anything the importers load) is recorded: the factory runs only
// if something in this test's module registry requires it. (import-prepass.fitness.spec.ts checks every parser package
// for every engine-side import module, in a fresh process.)
const mockParsersLoaded: string[] = [];
jest.mock('cheerio', () => (mockParsersLoaded.push('cheerio'), jest.requireActual('cheerio')));
jest.mock('../../core/page/services/page.service', () => ({ PageService: class {} }));
// wiki-v2 issue 1032: the backlink cap, lowered by a test (its own spec runs it at the real 1,000,000).
let mockBacklinkLimit: number | undefined;
jest.mock('../import/import-format-engine', () => {
  const actual = jest.requireActual('../import/import-format-engine');
  return {
    ...actual,
    ImportBacklinkSet: class extends actual.ImportBacklinkSet {
      constructor(ids: Iterable<string>) {
        super(ids, mockBacklinkLimit);
      }
    },
  };
});
// #716 I1: the seam computes its levels through the linear helper (its own spec pins it linear and upstream-equal).
jest.mock('../import/import-page-levels', () => {
  const actual = jest.requireActual('../import/import-page-levels');
  return { importPageLevels: jest.fn((...a: unknown[]) => actual.importPageLevels(...a)) };
});
// wiki-v2 issue 1035: the transaction here is a double, so the insert's bounding statement (SET LOCAL timeouts, the
// deadline's cancel) is recorded, not run (it runs for real in import-deadline.pg.spec.ts)
const mockBounded: Array<{ trx: unknown; pool: unknown; released: boolean }> = [];
jest.mock('../import/import-deadline', () => ({
  ...jest.requireActual('../import/import-deadline'),
  boundImportInsert: async (trx: unknown, _deadline: unknown, pool: unknown) => {
    const call = { trx, pool, released: false };
    mockBounded.push(call);
    return () => void (call.released = true);
  },
}));
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));
// wiki-v2 #1035: every temp file and dir a zip task creates, so a test can check that none is left behind
const mockTmpPaths: string[] = [];
jest.mock('tmp-promise', () => {
  const actual = jest.requireActual('tmp-promise');
  const recorded = (make: (o: unknown) => Promise<{ path: string }>) => async (o: unknown) => {
    const made = await make(o);
    mockTmpPaths.push(made.path);
    return made;
  };
  return { ...actual, file: recorded(actual.file), dir: recorded(actual.dir) };
});

import {
  closeContentParser,
  CONTENT_PARSE_LIMITS,
  ContentParsePool,
  ContentTooComplexException,
  convertImportPage,
  parseUntrustedContent,
  runImportOp,
  spawnContentParseChild,
  untrustedMarkdownToHtml,
} from './content-parse.service';
import { ConversionBudgetExhaustedException } from './conversion-budget';
import { CONVERTER_TEST_OPS_ENV } from './converter-protocol';
import { withImporter } from './content-parse.testkit';
import { IMPORT_LIMITS, ImportTaskFailure, MAX_IMPORT_METADATA_BYTES } from './import-limits';
import { ImportService } from '../../integrations/import/services/import.service';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { FileTaskProcessor } from '../../integrations/import/processors/file-task.processor';
import { QueueJob } from '../../integrations/queue/constants';
import { importPageLevels } from '../import/import-page-levels';
import { ImportBudget } from '../import/import-budget';
import { NotionFolderIndex } from '../import/notion-folder-index';
import { importAttachmentsRunner } from '../import/attachment-engine';
import { IMPORT_DEADLINE_MESSAGE, ImportDeadline } from '../import/import-deadline';
import { AuditContextMiddleware } from '../../common/middlewares/audit-context.middleware';
import { AuditActorInterceptor } from '../../common/interceptors/audit-actor.interceptor';

jest.setTimeout(180_000);
afterAll(() => closeContentParser());

const CAP = IMPORT_LIMITS.maxPageFileBytes;
const parse = parseUntrustedContent as jest.Mock;
const toHtml = untrustedMarkdownToHtml as jest.Mock;
const importOp = runImportOp as jest.Mock;
/** The import pre-pass ops, as an echo (their own specs run them; one test below runs the real child). */
const echoImportOp = async (op: string, payload: { html: string }) =>
  op === 'import-format'
    ? { html: payload.html, backlinks: [] }
    : op === 'import-metadata'
      ? { docmost: false }
      : op === 'import-refs'
        ? { keys: [] }
        : { html: payload.html, uploads: [], linkTargets: [], candidateAliases: [], warnings: { malformedPaths: 0, drawioUnreadable: 0, sizeUnreadable: 0 } };
/** The import ops but the metadata read (one per zip import, before its pages). */
const pageOps = () => importOp.mock.calls.filter((c) => c[0] !== 'import-metadata');
const DOC = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] };

const actual = jest.requireActual('./content-parse.service');
beforeEach(() => {
  // mockReset also drops a once-implementation a failed test left unconsumed; then back to the real functions.
  parse.mockReset().mockImplementation((...a: unknown[]) => actual.parseUntrustedContent(...a));
  toHtml.mockReset().mockImplementation((...a: unknown[]) => actual.untrustedMarkdownToHtml(...a));
  importOp.mockReset().mockImplementation(echoImportOp);
});
afterEach(() => {
  expect(mockParsersLoaded).toEqual([]); // wiki-v2 issue 1032: no test here ever loads an HTML parser on this thread
});

describe('#643 single-file import (seam #147)', () => {
  const pageRepo = { insertPage: jest.fn(async (p: Record<string, unknown>) => ({ ...p, id: 'page-1' })) };
  const db = {
    selectFrom: () => {
      const q: any = { select: () => q, where: () => q, orderBy: () => q, limit: () => q, executeTakeFirst: async () => undefined };
      return q;
    },
  };
  const service = new ImportService(pageRepo as any, {} as any, db as any, {} as any, {} as any);
  const upload = (filename: string, buffer: Buffer, truncated = false) =>
    Promise.resolve({ filename, file: { truncated }, toBuffer: async () => buffer } as any);
  // wiki-v2 issue 1105: as the request's actor, the importer (the pool refuses import work under `background`)
  const importPage = (file: Promise<any>) => withImporter(() => service.importPage(file, 'user-1', 'space-1', 'ws-1'), 'user-1');
  const processHTML = (html: string) => withImporter(() => service.processHTML(html), 'user-1');

  it.each(['big.md', 'big.html'])('%s one byte over the cap is a 413 naming the cap, before it is decoded', async (name) => {
    const buffer = Buffer.alloc(CAP + 1, 97);
    const decode = jest.spyOn(buffer, 'toString');
    const err = await importPage(upload(name, buffer)).catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeException);
    expect(err.message).toBe(`File too large. '${name}' is 4.1 MB; each page file in an import is limited to 4 MB`);
    expect(decode).not.toHaveBeenCalled();
    expect(toHtml).not.toHaveBeenCalled();
    expect(importOp).not.toHaveBeenCalled(); // no DOM pass was queued
  });

  it("fastify's 413 from toBuffer() is the 30 MB limit's own message", async () => {
    const fastify413 = Object.assign(new Error('request file too large'), { code: 'FST_REQ_FILE_TOO_LARGE', statusCode: 413 });
    const file = { filename: 'big.html', file: {}, toBuffer: () => Promise.reject(fastify413) };
    const err = await importPage(Promise.resolve(file as any)).catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeException);
    expect(err.message).toBe('File too large. The import limit is 30 MB');
  });

  it('a buffer the multipart parser silently truncated is never imported', async () => {
    const err = await importPage(upload('a.html', Buffer.from('<p>cut</p>'), true)).catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeException);
    expect(pageRepo.insertPage).not.toHaveBeenCalled();
  });

  it('a .md at exactly the cap is accepted, and its HTML is capped at 2× the file cap', async () => {
    toHtml.mockResolvedValueOnce('<p>hi</p>');
    parse.mockResolvedValueOnce(DOC);
    const page = await importPage(upload('ok.md', Buffer.alloc(CAP, 97)));
    expect(page).toMatchObject({ id: 'page-1' });
    // wiki-v2 issue 1032: one import-class queue for the import's every conversion and DOM pass
    const queue = toHtml.mock.calls[0][1];
    expect(queue).toMatchObject({ principal: 'user:user-1', class: 'import' });
    expect(toHtml).toHaveBeenCalledWith(expect.any(String), queue, { maxChars: 2 * CAP });
    expect(importOp).toHaveBeenCalledWith('import-format', expect.objectContaining({ html: '<p>hi</p>' }), queue);
    expect(parse).toHaveBeenCalledWith('<p>hi</p>', 'html', queue);
    // wiki-v2 issue 1032: the page's title, text and Yjs state are built in the child (any heading level is a title)
    expect(convertImportPage).toHaveBeenCalledWith('<p>hi</p>', 'html', queue, { anyHeadingLevel: true });
    expect(pageRepo.insertPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ textContent: 'hi', ydoc: expect.any(Buffer), content: DOC }),
    );
  });

  it('Markdown under the cap that expands past 2× the cap is refused by the real worker (422), before cheerio', async () => {
    const md = Buffer.from('a\n\n'.repeat(Math.floor((3 * 1024 * 1024) / 3))); // 3 MiB → ~9 Mi characters of HTML
    expect(md.length).toBeLessThanOrEqual(CAP);
    const err = await importPage(upload('wide.md', md)).catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(importOp).not.toHaveBeenCalled(); // no DOM pass was queued
  });

  it('HTML with more tags than the bound is 422 before cheerio builds a DOM', async () => {
    const html = Buffer.from('<b>'.repeat(IMPORT_LIMITS.maxHtmlTags + 1));
    expect(html.length).toBeLessThanOrEqual(CAP);
    const err = await importPage(upload('dense.html', html)).catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(importOp).not.toHaveBeenCalled(); // refused before any DOM pass was queued
    expect(parse).not.toHaveBeenCalled();
  });

  it('wiki-v2 issue 1032: no DOM is built here — the normalize pass is the child op, then its output is converted', async () => {
    const out = await processHTML('<p>x</p>');
    expect(out).toBeDefined();
    expect(importOp).toHaveBeenCalledTimes(1);
    const [op, payload, queue] = importOp.mock.calls[0];
    expect(op).toBe('import-format');
    expect(payload).toEqual({ html: '<p>x</p>', maxChars: expect.any(Number) });
    expect(payload).not.toHaveProperty('zip'); // the single-file stage only
    expect(queue).toMatchObject({ class: 'import' });
    expect(parse).toHaveBeenCalledWith('<p>x</p>', 'html', queue);
  });

  it('wiki-v2 issue 1032: through the REAL converter child — the pre-pass output is what is converted', async () => {
    importOp.mockImplementation((...a: unknown[]) => actual.runImportOp(...a));
    const json = await processHTML('<div><p>a <b>b</b></p></div>');
    expect(importOp).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0][0]).toBe('<html><head></head><body><div><p>a <b>b</b></p></div></body></html>');
    expect(JSON.stringify(json)).toContain('"text":"b"');
  });

  // wiki-v2 issue 1105: a request's import is attributed by the audit context (AuditContextMiddleware creates it, the
  // AuditActorInterceptor names the signed-in user), not by `withImporter`. Both run here, in a real CLS context.
  describe('attributed through the request audit context, as in production', () => {
    const cls = ClsServiceManager.getClsService();
    const asRequest = <T>(userId: string | undefined, fn: () => Promise<T>): Promise<T> =>
      cls.run(async () => {
        new AuditContextMiddleware(cls).use({ headers: {} } as any, {} as any, () => undefined);
        const request = { user: userId ? { user: { id: userId } } : undefined };
        const ctx = { switchToHttp: () => ({ getRequest: () => request }) } as any;
        return lastValueFrom(new AuditActorInterceptor(cls).intercept(ctx, { handle: () => defer(fn) }));
      });

    it("the signed-in user's import converts on their own key", async () => {
      const page = await asRequest('user-1', () => service.importPage(upload('a.md', Buffer.from('# T\n\nhi')), 'user-1', 'space-1', 'ws-1'));
      expect(page).toMatchObject({ id: 'page-1' });
      expect(toHtml.mock.calls[0][1]).toMatchObject({ principal: 'user:user-1', class: 'import' });
      expect(parse.mock.calls[0][2]).toMatchObject({ principal: 'user:user-1', class: 'import' });
    });

    it('a request with no signed-in user is refused 500 CONVERTER_IMPORT_UNATTRIBUTED, nothing converted', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const err = await asRequest(undefined, () => service.importPage(upload('a.md', Buffer.from('hi')), undefined as unknown as string, 'space-1', 'ws-1')).catch((e) => e);
        expect(err).toBeInstanceOf(InternalServerErrorException); // passed through as is, never relabeled 400
        expect(error).toHaveBeenCalledWith(expect.stringMatching(/^CONVERTER_IMPORT_UNATTRIBUTED principal=background /));
        expect(toHtml).toHaveBeenCalledTimes(1); // refused at the converter's gate: no conversion ran
        expect(parse).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });
  });

  it('wiki-v2 issue 1032: a refusal in the child op is the 422 it always was, and nothing is converted', async () => {
    importOp.mockImplementation((...a: unknown[]) => actual.runImportOp(...a));
    const err = await processHTML('<div>'.repeat(600)).catch((e) => e); // depth 512 in the bounded loader
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(err.getResponse()).toMatchObject({ code: 'content_too_complex' });
    expect(parse).not.toHaveBeenCalled();
  });
});

describe('#643 zip import (seam #176)', () => {
  let extractDir: string;
  beforeEach(() => {
    extractDir = mkdtempSync(join(tmpdir(), 'docmost-extract-'));
    mkdirSync(join(extractDir, 'docs'), { recursive: true });
  });
  afterEach(() => rmSync(extractDir, { recursive: true, force: true }));
  const write = (rel: string, content: string | Buffer) => writeFileSync(join(extractDir, rel), content);

  const setup = () => {
    const inserted: Array<{ id: string; parentPageId: string | null; title: string; position: string; ydoc: Buffer }> = [];
    // wiki-v2 #1051: `failInsertAt` fails the insert of that row (0-based); the transaction's own reads are recorded
    let failInsertAt = -1;
    let insertCalls = 0;
    const userRead = (row: unknown) => {
      const q: any = { select: () => q, where: () => q, executeTakeFirst: async () => row };
      return q;
    };
    let importer: Record<string, unknown> | undefined = { id: 'user-1', deactivatedAt: null, deletedAt: null };
    const trxReads: string[] = [];
    const trx = {
      insertInto: () => ({
        values: (v: { id: string; parentPageId: string | null; title: string; position: string; ydoc: Buffer }) => {
          const at = insertCalls++;
          return {
            execute: async () => {
              if (at === failInsertAt) throw new Error('insert refused (stands in for a constraint or connection failure)');
              inserted.push(v);
            },
          };
        },
      }),
      selectFrom: (table: string) => (trxReads.push(table), userRead(table === 'users' ? importer : undefined)),
    };
    // #716 I2: `commitError` stands for a failure raised BY the COMMIT (a reset or timeout after it was sent): the
    // callback ran to its end, then the transaction rejected. The server may have committed.
    let commitError: Error | null = null;
    const failCommit = (e: Error) => (commitError = e);
    let txOpen = false; // wiki-v2 #1051: whether the import's transaction callback is running
    const db = {
      selectFrom: jest.fn((table: string) => {
        if (table === 'users') return userRead(importer);
        // `execute` would answer "these pages do not exist" — the rollback must never rely on such a read.
        const q: any = {
          select: () => q,
          where: () => q,
          executeTakeFirst: async () => ({ slug: 's' }),
          execute: async () => [],
        };
        return q;
      }),
      transaction: jest.fn(() => ({
        execute: async (fn: (t: unknown) => unknown) => {
          txOpen = true;
          try {
            const out = await fn(trx);
            if (commitError) throw commitError;
            return out;
          } finally {
            txOpen = false;
          }
        },
      })),
    };
    // wiki-v2 #1051: the importer's space decision (SpaceAbilityFactory.createForUser), per call: true = may edit pages,
    // false = may not, 'none' = no role (the factory's 404), an Error = the decision failed (thrown as is)
    const decisions: Array<boolean | 'none' | Error> = [];
    const decided: Array<{ userId: string; spaceId: string; txOpen: boolean }> = [];
    const spaceAbility = {
      createForUser: jest.fn(async (user: { id: string }, spaceId: string) => {
        decided.push({ userId: user.id, spaceId, txOpen });
        const d = decisions.length ? decisions.shift()! : true;
        if (d instanceof Error) throw d;
        if (d === 'none') throw new NotFoundException('Space permissions not found');
        return { cannot: () => !d };
      }),
    };
    const moduleRef = { get: jest.fn(() => spaceAbility) };
    // wiki-v2 issue 1032: the loop calls `rewriteAttachments` (the html, and the paths it links to)
    const importAttachmentService = {
      rewriteAttachments: jest.fn(async ({ html }: { html: string }) => ({ html, linkTargets: [] as string[] })),
    };
    parse.mockImplementation(async () => DOC); // the page's conversion to JSON
    const importService = {
      processHTML: jest.fn(async () => {
        throw new Error('the zip loop converts through the child ops and parseUntrustedContent, never processHTML');
      }),
      extractTitleAndRemoveHeading: (s: unknown) => ({ title: null, prosemirrorJson: s }),
      createYdoc: async () => null,
    };
    const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
    const attachmentQueue = { add: jest.fn(async () => undefined) }; // #716 I2
    const backlinkRepo = { insertBacklink: jest.fn(async () => undefined) };
    let emittedWithTxOpen = false;
    const emitter = { emit: jest.fn((..._a: unknown[]) => void (emittedWithTxOpen ||= txOpen)) };
    // wiki-v2 #1051: the conversion phase reads the first root position outside the transaction (as before), the insert
    // phase reads it again inside it (the root chain is rebuilt there)
    const pageService = {
      nextPagePosition: jest.fn(async (_space: string, _parent?: string, inTrx?: unknown) => (inTrx === trx ? 'a5' : 'a0')),
    };
    const service = new FileImportTaskService(
      {} as any, // storageService
      importService as any,
      pageService as any,
      backlinkRepo as any,
      db as any,
      importAttachmentService as any,
      moduleRef as any,
      emitter as any,
      { logBatchWithContext: jest.fn() } as any,
      attachmentQueue as any,
    );
    (service as any).logger = logger;
    const fileTask = { id: 'task-1', source: 'generic', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1' };
    const run = (opts: { source?: string; extractedBytes?: number; deadline?: ImportDeadline } = {}) =>
      service.processGenericImport({
        extractDir,
        fileTask: { ...fileTask, source: opts.source ?? fileTask.source } as any,
        extractedBytes: opts.extractedBytes,
        deadline: opts.deadline, // wiki-v2 #1035
      });
    const setAudit = (audit: unknown) => ((service as any).auditService = audit);
    return {
      db, importAttachmentService, importService, logger, run, attachmentQueue, inserted, setAudit, failCommit, backlinkRepo,
      service, spaceAbility, decisions, decided, emitter, pageService, trxReads,
      failInsert: (at: number) => (failInsertAt = at),
      setImporter: (row: Record<string, unknown> | undefined) => (importer = row),
      emittedWithTxOpen: () => emittedWithTxOpen,
    };
  };

  it('refuses an oversize page file by its path in the archive, before the transaction and any upload', async () => {
    write('docs/ok.md', '# ok');
    write('docs/big.html', Buffer.alloc(CAP + 1, 97));
    const { db, importAttachmentService, run } = setup();
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeException);
    expect(err.message).toBe("'docs/big.html' is 4.1 MB; each page file in an import is limited to 4 MB");
    expect(err.message).not.toContain(extractDir);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(importAttachmentService.rewriteAttachments).not.toHaveBeenCalled();
    expect(toHtml).not.toHaveBeenCalled();
  });

  it('imports a page file at exactly the cap, converting its Markdown with the 2× HTML cap', async () => {
    write('docs/a.md', Buffer.alloc(CAP, 97));
    toHtml.mockResolvedValueOnce('<p>a</p>');
    const { db, importAttachmentService, run, inserted } = setup();
    mockBounded.length = 0;
    await run();
    expect(db.transaction).toHaveBeenCalledTimes(1);
    // wiki-v2 issue 1035: the transaction is bounded (its first statement, on the trx; the cancel through the pool) and
    // released before COMMIT
    expect(mockBounded).toEqual([{ trx: expect.objectContaining({ insertInto: expect.any(Function) }), pool: db, released: true }]);
    expect(inserted.length).toBeGreaterThan(0);
    expect(toHtml).toHaveBeenCalledWith(expect.any(String), expect.anything(), { maxChars: 2 * CAP });
    expect(importAttachmentService.rewriteAttachments).toHaveBeenCalledTimes(1);
  });

  it('a page with more tags than the bound fails naming the page, before its first cheerio pass', async () => {
    write('docs/dense.html', '<b>'.repeat(IMPORT_LIMITS.maxHtmlTags + 1));
    const { importAttachmentService, run } = setup();
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toMatch(/^Import failed: docs\/dense\.html: The content is too large or complex/);
    expect(importAttachmentService.rewriteAttachments).not.toHaveBeenCalled();
  });

  it('any other error fails with an authored message naming the page; the extract dir is only in the log', async () => {
    write('docs/a.html', '<p>a</p>');
    const { importAttachmentService, logger, run } = setup();
    const raw = Object.assign(new Error(`EACCES: permission denied, open '${extractDir}/docs/img.png'`), { code: 'EACCES' });
    importAttachmentService.rewriteAttachments.mockRejectedValueOnce(raw);
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe('Import failed: docs/a.html: it could not be read; try again later');
    expect(err.message).not.toContain(extractDir);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('IMPORT_TASK_FAILED'), raw);
  });

  it('no stored task error carries the extract dir, whatever the failure', async () => {
    write('docs/a.md', 'x');
    const failures: unknown[] = [
      Object.assign(new Error(`ENOENT: no such file or directory, open '${extractDir}/docs/a.md'`), { code: 'ENOENT' }),
      new SyntaxError(`Unexpected token in ${extractDir}/docs-metadata.json`),
      Object.assign(new Error(`duplicate key value violates unique constraint (${extractDir})`), { code: '23505' }),
      new ContentTooComplexException(),
    ];
    for (const failure of failures) {
      const { run } = setup();
      parse.mockRejectedValueOnce(failure);
      toHtml.mockResolvedValueOnce('<p>x</p>');
      const err = await run().catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toMatch(/^Import failed: docs\/a\.md: /);
      expect(err.message).not.toContain(extractDir);
      expect(err.message).not.toContain(tmpdir());
    }
  });

  it('wiki-v2 issue 1032: a page file nested more than 64 levels deep is refused by its archive path, before the transaction', async () => {
    const deep = (n: number) => Array.from({ length: n - 1 }, (_, i) => `d${i}`).join('/');
    mkdirSync(join(extractDir, deep(64)), { recursive: true });
    write(`${deep(64)}/ok.md`, '# ok'); // 64 segments: imported
    const ok = setup();
    await ok.run();
    expect(ok.db.transaction).toHaveBeenCalledTimes(1);

    mkdirSync(join(extractDir, deep(65)), { recursive: true });
    write(`${deep(65)}/deep.md`, '# deep'); // 65 segments
    const t = setup();
    const err = await t.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toMatch(/^Import failed: '…?[^']*\/deep\.md' is nested more than 64 levels deep; an import is limited to 64 levels of folders and files$/);
    expect(err.message).not.toContain(extractDir);
    expect(t.db.transaction).not.toHaveBeenCalled();
    expect(t.importAttachmentService.rewriteAttachments).not.toHaveBeenCalled();
  });

  it('wiki-v2 issue 1032: a metadata file over 16 MiB is refused before the transaction; at 16 MiB it is read', async () => {
    write('docs/a.md', '# a');
    write('docmost-metadata.json', Buffer.alloc(MAX_IMPORT_METADATA_BYTES, 32)); // whitespace: parses to nothing
    const ok = setup();
    await ok.run();
    expect(ok.db.transaction).toHaveBeenCalledTimes(1);

    write('docmost-metadata.json', Buffer.alloc(MAX_IMPORT_METADATA_BYTES + 1, 32));
    const t = setup();
    const err = await t.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(
      "Import failed: 'docmost-metadata.json' is 16.1 MB; the metadata file of an import is limited to 16 MB",
    );
    expect(t.db.transaction).not.toHaveBeenCalled();
  });

  it('wiki-v2 issue 1032: past the backlink cap the import fails before its transaction (nothing commits), worded', async () => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    write('docs/c.html', '<p>c</p>');
    mockBacklinkLimit = 2;
    try {
      // each page links to itself: three distinct pairs, one past the (lowered) cap
      // (each page's link targets name the page itself, so the engine accepts the backlink: it is to a page it sent)
      importOp.mockImplementation(async (op: string, payload: { html: string; zip: { sourcePageId: string } }) =>
        op !== 'import-format'
          ? echoImportOp(op, payload)
          : {
              html: payload.html,
              backlinks: [{ sourcePageId: payload.zip.sourcePageId, targetPageId: payload.zip.sourcePageId, workspaceId: 'ws-1' }],
            },
      );
      const linkSelf = (x: ReturnType<typeof setup>) =>
        x.importAttachmentService.rewriteAttachments.mockImplementation((async ({ html, pageRelativePath }: { html: string; pageRelativePath: string }) => ({
          html,
          linkTargets: [pageRelativePath],
        })) as never);
      const t = setup();
      linkSelf(t);
      const err = await t.run().catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe(
        'Import failed: this export has more than 2 links between pages; split it into smaller exports and import them one at a time',
      );
      expect(t.backlinkRepo.insertBacklink).not.toHaveBeenCalled();
      // wiki-v2 #1051: the cap is reached while converting (phase 1), so no transaction began and no row was written
      expect(t.inserted).toHaveLength(0);
      expect(t.db.transaction).not.toHaveBeenCalled();
      expect(t.attachmentQueue.add).toHaveBeenCalledTimes(3); // the failed import's uploads are cleaned up
      // anti-vacuity: at the cap the same import commits and inserts its pairs
      mockBacklinkLimit = 3;
      const ok = setup();
      linkSelf(ok);
      await ok.run();
      expect(ok.backlinkRepo.insertBacklink).toHaveBeenCalledTimes(1);
      expect((ok.backlinkRepo.insertBacklink.mock.calls[0] as unknown[])[0]).toHaveLength(3);
    } finally {
      mockBacklinkLimit = undefined;
    }
  });

  it('wiki-v2 issue 1080: the deadline is checked before each backlink batch, so none runs after it passes', async () => {
    // 11 pages that each link to all 11: 121 distinct pairs, two batches of at most 100
    const files = Array.from({ length: 11 }, (_, i) => `docs/p${i}.html`);
    for (const f of files) write(f, '<p>x</p>');
    importOp.mockImplementation(async (op: string, payload: { html: string; zip: { sourcePageId: string; links: Array<[string, { id: string }]> } }) =>
      op !== 'import-format'
        ? echoImportOp(op, payload)
        : {
            html: payload.html,
            backlinks: payload.zip.links.map(([, meta]) => ({ sourcePageId: payload.zip.sourcePageId, targetPageId: meta.id, workspaceId: 'ws-1' })),
          },
    );
    const linkAll = (x: ReturnType<typeof setup>) =>
      x.importAttachmentService.rewriteAttachments.mockImplementation((async ({ html }: { html: string }) => ({ html, linkTargets: files })) as never);

    // anti-vacuity: with time left, both batches are inserted and the import commits
    const ok = setup();
    linkAll(ok);
    await ok.run();
    expect(ok.backlinkRepo.insertBacklink).toHaveBeenCalledTimes(2);
    expect(ok.backlinkRepo.insertBacklink.mock.calls.map((c) => ((c as unknown[])[0] as unknown[]).length)).toEqual([100, 21]);

    const t = setup();
    linkAll(t);
    const deadline = new ImportDeadline();
    mockBounded.length = 0;
    try {
      t.backlinkRepo.insertBacklink.mockImplementation(async () => deadline.expire()); // passes during the first batch
      const err = await t.run({ deadline }).catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe(IMPORT_DEADLINE_MESSAGE);
      expect(t.backlinkRepo.insertBacklink).toHaveBeenCalledTimes(1);
      expect(mockBounded.map((b) => b.released)).toEqual([false]); // never reached the release before COMMIT
      expect(t.logger.log).toHaveBeenCalledWith(expect.stringContaining('IMPORT_ROLLBACK_CLEANUP outcome=rolled_back'));
      expect(t.emitter.emit).not.toHaveBeenCalled();
    } finally {
      deadline.dispose();
    }
  });

  it('#716 I5: one shared batch queue for the whole import — the creator’s turn, admitted once', async () => {
    write('docs/a.md', '# a');
    write('docs/b.md', '# b');
    write('docs/c.md', '# c');
    const { importAttachmentService, run } = setup();
    await run();
    expect(toHtml).toHaveBeenCalledTimes(3);
    expect(parse).toHaveBeenCalledTimes(3);
    expect(importOp.mock.calls.map((c) => c[0])).toEqual(['import-metadata', 'import-format', 'import-format', 'import-format']);
    expect(pageOps()).toHaveLength(3);
    const queues = new Set([
      ...toHtml.mock.calls.map((c) => c[1]),
      ...parse.mock.calls.map((c) => c[2]),
      ...importOp.mock.calls.map((c) => c[2]),
      ...importAttachmentService.rewriteAttachments.mock.calls.map((c) => (c[0] as unknown as { conversions: unknown }).conversions),
    ]);
    expect(queues.size).toBe(1); // the SAME object for every conversion and DOM pass of the import
    const [queue] = [...queues] as Array<{ principal: string; batch: boolean; budgetTurn: { admitted: boolean } }>;
    expect(queue).toMatchObject({ principal: 'user:user-1', batch: true });
    expect(queue.budgetTurn.admitted).toBe(true); // the real pool admitted it, once, and the turn is shared
  });

  it('#716 I1: nested folders insert every parent before its child (linear levels)', async () => {
    mkdirSync(join(extractDir, 'docs', 'x', 'y'), { recursive: true });
    write('docs/x/y/z.html', '<p>z</p>');
    write('docs/x/y.html', '<p>y</p>');
    write('docs/x.html', '<p>x</p>');
    write('docs/top.html', '<p>t</p>');
    const { inserted, run } = setup();
    await run();
    const at = new Map(inserted.map((p, i) => [p.id, i]));
    const withParent = inserted.filter((p) => p.parentPageId);
    expect(withParent).toHaveLength(2); // y under x, z under y
    for (const p of withParent) expect(at.get(p.parentPageId!)).toBeLessThan(at.get(p.id)!);
    expect(importPageLevels).toHaveBeenCalled(); // through the linear helper, not upstream's O(N²) BFS
  });

  // wiki-v2 #1035: the page cap (10,000, placeholders included) is enforced WHILE the tree is built
  const PAGE_REFUSAL =
    'Import failed: the archive holds more than 10,000 pages (page files and folders); an import is limited to ' +
    '10,000 pages. Split the export into smaller exports and import them one at a time.';

  it('wiki-v2 #1035: an archive of deep, distinct folders is refused while its folders are collected, before any placeholder', async () => {
    // 200 files, each 61 folders deep under its own top folder: 12,200 distinct folders from 200 page files
    const chain = Array.from({ length: 60 }, () => 'd').join('/');
    for (let i = 0; i < 200; i++) {
      mkdirSync(join(extractDir, `f${i}`, chain), { recursive: true });
      write(`f${i}/${chain}/p.html`, '<p>p</p>');
    }
    const build = jest.spyOn(NotionFolderIndex, 'build');
    try {
      for (const source of ['generic', 'notion']) {
        const t = setup();
        const err = await t.run({ source }).catch((e) => e);
        expect(err).toBeInstanceOf(ImportTaskFailure);
        expect(err.message).toBe(PAGE_REFUSAL);
        expect(t.pageService.nextPagePosition).not.toHaveBeenCalled();
        expect(t.importAttachmentService.rewriteAttachments).not.toHaveBeenCalled();
        expect(t.db.transaction).not.toHaveBeenCalled();
      }
      expect(build).not.toHaveBeenCalled(); // the Notion folder index comes after the folders are collected
    } finally {
      build.mockRestore();
    }
  });

  it('wiki-v2 #1035: 10,000 pages with their folder placeholders pass the tree build; 10,002 are refused', async () => {
    rmSync(join(extractDir, 'docs'), { recursive: true });
    const pages = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        mkdirSync(join(extractDir, `d${i}`));
        write(`d${i}/p.html`, '<p>p</p>'); // one page file and one placeholder ('d<i>.md') per folder
      }
    };
    pages(0, 5_000);
    const atCap = setup();
    // the tree was built and checked: the first step after it reads the space's first root position
    atCap.pageService.nextPagePosition.mockRejectedValueOnce(new Error('stop: the tree was built'));
    await expect(atCap.run()).rejects.toThrow('stop: the tree was built');

    pages(5_000, 5_001); // 5,001 files + 5,001 placeholders
    const over = setup();
    const err = await over.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(PAGE_REFUSAL);
    expect(over.pageService.nextPagePosition).not.toHaveBeenCalled();
  });

  it('wiki-v2 #1035: one upload budget for the whole import, its byte cap from what the archive unpacked to', async () => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    const t = setup();
    await t.run({ extractedBytes: 100 * 1024 * 1024 });
    const budgets = t.importAttachmentService.rewriteAttachments.mock.calls.map((c) => (c[0] as { budget?: unknown }).budget);
    expect(budgets).toHaveLength(2);
    expect(budgets[0]).toBeInstanceOf(ImportBudget);
    expect(budgets[1]).toBe(budgets[0]);
    expect((budgets[0] as ImportBudget).maxImportBytes).toBe(400 * 1024 * 1024);
  });

  // ── wiki-v2 #1035: every point where an import can fail before COMMIT, and the cleanup its rollback queues ───────────
  // Three Markdown pages; the failure is at the SECOND page in processing order (or after all three). Each row asserts
  // the EXACT pages queued for DELETE_PAGE_ATTACHMENTS (those whose attachment pass began: `attempted`, seam #176),
  // in processing order, that nothing committed (the callback never finished: `outcome=rolled_back`, no event), and the
  // message the task stores.
  describe('wiki-v2 #1035 failure points: what a rolled-back import queues for deletion', () => {
    type T = ReturnType<typeof setup>;
    /** 'first': the first page only (the second never reached its attachment pass); 'two': the first two; 'all': every page. */
    type Queued = 'first' | 'two' | 'all';
    const nth = (n: number, fn: () => unknown) => {
      let calls = 0;
      return () => (++calls === n ? fn() : undefined);
    };
    let exitPool: InstanceType<typeof ContentParsePool> | undefined;
    afterAll(() => exitPool?.close());
    const rows: Array<{
      name: string;
      queued: Queued;
      /** whether the insert transaction began */
      tx: boolean;
      /** the stored message, given the second page's archive path (the archive's listing order is the file system's) */
      message: (second: string) => string | RegExp;
      arm: (t: T, ctx: { deadline: ImportDeadline }) => void;
    }> = [
      {
        name: "the Markdown conversion of the second page (it never reached its attachment pass, so it is not queued)",
        queued: 'first',
        tx: false,
        message: (second) =>
          `Import failed: ${second}: The content is too large or complex to convert in one write, so it was not applied. ` +
          'Split it into smaller pages, or add it in parts with append.',
        arm: () => {
          const second = nth(2, () => {
            throw new ContentTooComplexException();
          });
          toHtml.mockImplementation(async (md: string) => (second(), `<p>${md}</p>`));
        },
      },
      {
        name: 'the import-attachments op of the second page (refused in the child)',
        queued: 'two',
        tx: false,
        message: (second) => new RegExp(`^Import failed: ${second.replace('.', '\\.')}: The content is too large or complex`),
        arm: (t) => {
          // the attachment pass's child op, through its real runner (attachment-engine.ts → runImportOp)
          const second = nth(2, () => {
            throw new ContentTooComplexException();
          });
          importOp.mockImplementation(async (op: string, payload: { html: string }) =>
            op === 'import-attachments' ? (second(), echoImportOp(op, payload)) : echoImportOp(op, payload),
          );
          t.importAttachmentService.rewriteAttachments.mockImplementation((async (o: { html: string; conversions: never }) => {
            const reply = (await importAttachmentsRunner({ html: o.html, maxChars: 1 << 20 } as never, o.conversions)) as { html: string };
            return { html: reply.html, linkTargets: [] };
          }) as never);
        },
      },
      {
        name: "a converter CHILD EXIT during the second page's import-format op (the real child, ended by a test-only op)",
        queued: 'two',
        tx: false,
        // what the converter answers for an abnormal exit (`exited`: ContentParseBusyException, 503 engine_busy), worded by
        // importTaskError and stored on the task (wiki-v2 issue 1080: it says the converter stopped, not "retry shortly")
        message: (second) =>
          `Import failed: ${second}: the content converter stopped while converting this content, so it was not applied; ` +
          'if it happens again, split it into smaller pages',
        arm: () => {
          exitPool ??= new ContentParsePool(
            { ...CONTENT_PARSE_LIMITS, startupMs: 90_000, spareChildren: 0 },
            (opts) => spawnContentParseChild({ ...opts, env: { ...opts.env, [CONVERTER_TEST_OPS_ENV]: '1' } }),
          );
          let formats = 0;
          importOp.mockImplementation(async (op: string, payload: { html: string }, queue: unknown) =>
            op === 'import-format' && ++formats === 2
              ? exitPool!.runChildOp('test-exit' as never, {}, queue as never) // the batch's own queue: an import-class op
              : echoImportOp(op, payload),
          );
        },
      },
      {
        name: "the second page's import-format op (the batch's converter budget overdrawn: 429)",
        queued: 'two',
        tx: false,
        message: (second) => `Import failed: ${second}: this account is using the content converter heavily; retry in 60 s`,
        arm: () => {
          const second = nth(2, () => {
            throw new ConversionBudgetExhaustedException(60);
          });
          importOp.mockImplementation(async (op: string, payload: { html: string }) =>
            op === 'import-format' ? (second(), echoImportOp(op, payload)) : echoImportOp(op, payload),
          );
        },
      },
      {
        name: "the second page's to-json conversion",
        queued: 'two',
        tx: false,
        message: (second) => `Import failed: ${second}: it could not be imported`,
        arm: () => {
          const second = nth(2, () => {
            throw new Error('boom on page 2');
          });
          parse.mockImplementation(async () => (second(), DOC));
        },
      },
      {
        name: "the import budget, charged before the second page's uploads (an attachment past the per-file cap)",
        queued: 'two',
        tx: false,
        message: (second) =>
          new RegExp(
            `^Import failed: '${second.replace('.', '\\.')}' attaches 'docs/big\\.mp4' \\([\\d.]+ MB\\); each attachment in an import is limited to [\\d.]+ MB$`,
          ),
        arm: (t) => {
          let pages = 0;
          t.importAttachmentService.rewriteAttachments.mockImplementation((async (o: any) => {
            if (++pages === 2) o.budget.charge(o.pageRelativePath, [{ name: 'docs/big.mp4', bytes: o.budget.maxAttachmentBytes + 1 }]);
            return { html: o.html, linkTargets: [] };
          }) as never);
        },
      },
      {
        name: "the deadline, passing during the second page's import-format op (its wait ends; nothing converts)",
        queued: 'two',
        tx: false,
        message: () => IMPORT_DEADLINE_MESSAGE,
        arm: (_t, { deadline }) => {
          let formats = 0;
          importOp.mockImplementation(async (op: string, payload: { html: string }, queue: unknown) => {
            if (op !== 'import-format' || ++formats !== 2) return echoImportOp(op, payload);
            deadline.expire();
            return actual.runImportOp(op, payload, queue); // the real pool: the aborted queue is refused at once
          });
        },
      },
      {
        name: 'between the phases: the re-check before the insert transaction refuses the importer',
        queued: 'all',
        tx: false,
        message: () => 'Import failed: the importing user can no longer create pages in this space; nothing was imported',
        arm: (t) => void t.decisions.push(false),
      },
      {
        name: "inside executeTx: the second row's insert fails (rolled back; the callback never finished)",
        queued: 'all',
        tx: true,
        message: (second) => `Import failed: ${second}: it could not be imported`, // the second row's insert names its page
        arm: (t) => void t.failInsert(1),
      },
    ];

    it.each(rows)('$name', async (row) => {
      write('docs/a.md', 'a');
      write('docs/b.md', 'b');
      write('docs/c.md', 'c');
      const t = setup();
      toHtml.mockImplementation(async (md: string) => `<p>${md}</p>`);
      const deadline = new ImportDeadline();
      mockBounded.length = 0;
      (importPageLevels as jest.Mock).mockClear();
      try {
        row.arm(t, { deadline });
        const err = await t.run({ deadline }).catch((e) => e);
        expect(err).toBeInstanceOf(ImportTaskFailure);

        // the pages in processing order, from the levels the import computed (parents first, then map order)
        const levels = (await (importPageLevels as jest.Mock).mock.results[0].value) as Map<number, Array<[string, { id: string }]>>;
        const order = [...levels.keys()].sort((a, b) => a - b).flatMap((l) => levels.get(l)!.map(([file, p]) => ({ file, id: p.id })));
        expect(order.map((p) => p.file).sort()).toEqual(['docs/a.md', 'docs/b.md', 'docs/c.md']);
        const message = row.message(order[1].file);
        if (typeof message === 'string') expect(err.message).toBe(message);
        else expect(err.message).toMatch(message);
        const expected = order.slice(0, row.queued === 'first' ? 1 : row.queued === 'two' ? 2 : 3).map((p) => p.id);
        expect(t.attachmentQueue.add.mock.calls).toEqual(
          expected.map((id) => [
            QueueJob.DELETE_PAGE_ATTACHMENTS,
            { pageId: id },
            expect.objectContaining({ jobId: `delete-page-attachments-${id}` }),
          ]),
        );

        // nothing committed: the callback never finished (a certain rollback), no page event, no insert outside the tx
        expect(t.logger.log).toHaveBeenCalledWith(
          expect.stringContaining(`IMPORT_ROLLBACK_CLEANUP outcome=rolled_back cleanup=queued pages=${expected.length}`),
        );
        expect(t.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('outcome=unknown'));
        expect(t.emitter.emit).not.toHaveBeenCalled();
        expect(t.backlinkRepo.insertBacklink).not.toHaveBeenCalled();
        expect(t.db.transaction).toHaveBeenCalledTimes(row.tx ? 1 : 0);
        // the insert's bounds were never released, which happens only right before COMMIT
        expect(mockBounded.map((b) => b.released)).toEqual(row.tx ? [false] : []);
      } finally {
        deadline.dispose();
      }
    });
  });

  it('#716 I2: a committed import queues no deletion, and a refusal before any upload queues none', async () => {
    write('docs/a.html', '<p>a</p>');
    const ok = setup();
    await ok.run();
    expect(ok.importAttachmentService.rewriteAttachments).toHaveBeenCalledTimes(1);
    expect(ok.attachmentQueue.add).not.toHaveBeenCalled();

    write('docs/big.html', Buffer.alloc(CAP + 1, 97));
    const refused = setup();
    await expect(refused.run()).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(refused.attachmentQueue.add).not.toHaveBeenCalled();
  });

  it('#716 I2: a failure AFTER the commit never deletes the committed pages’ attachments', async () => {
    write('docs/a.html', '<p>a</p>');
    const t = setup();
    const audit = {
      logBatchWithContext: jest.fn(() => {
        throw new Error('audit sink down');
      }),
    };
    t.setAudit(audit);
    await t.run().catch(() => undefined);
    expect(t.importAttachmentService.rewriteAttachments).toHaveBeenCalledTimes(1);
    expect(audit.logBatchWithContext).toHaveBeenCalled(); // the transaction committed, then the audit threw
    expect(t.attachmentQueue.add).not.toHaveBeenCalled();
  });

  it('#716 I2: a failure raised by COMMIT deletes NOTHING, even though the pages look absent (the outcome is unknown)', async () => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    const t = setup();
    t.failCommit(new Error('Connection terminated unexpectedly')); // the reset arrived after COMMIT was sent
    const err = await t.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(t.importAttachmentService.rewriteAttachments).toHaveBeenCalledTimes(2); // both pages uploaded files
    expect(t.attachmentQueue.add).not.toHaveBeenCalled();
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('IMPORT_ROLLBACK_CLEANUP outcome=unknown cleanup=skipped pages=2'),
    );
  });

  it('#716 I2: a certain rollback decides from the transaction alone, never from a "which pages exist?" read', async () => {
    write('docs/a.html', '<p>a</p>');
    const t = setup();
    parse.mockRejectedValueOnce(new Error('boom'));
    await expect(t.run()).rejects.toBeInstanceOf(ImportTaskFailure);
    expect(t.attachmentQueue.add).toHaveBeenCalledTimes(1);
    expect(t.db.selectFrom.mock.calls.map((c: unknown[]) => c[0])).not.toContain('pages');
    expect(t.logger.log).toHaveBeenCalledWith(
      expect.stringContaining('IMPORT_ROLLBACK_CLEANUP outcome=rolled_back cleanup=queued pages=1'),
    );
  });

  it('#716 I2: a failing queue never masks the import error (logged, best effort)', async () => {
    write('docs/a.html', '<p>a</p>');
    const { attachmentQueue, logger, run } = setup();
    parse.mockRejectedValueOnce(new Error('boom'));
    attachmentQueue.add.mockRejectedValueOnce(new Error('redis down'));
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('PAGE_ATTACHMENT_CLEANUP_ENQUEUE_FAILED'));
  });
  // ── wiki-v2 #1051: the conversion phase holds no transaction; the inserts are one short transaction ──────────────────

  it('wiki-v2 #1051: every page is converted before the transaction opens, then inserted in level order inside it', async () => {
    mkdirSync(join(extractDir, 'docs', 'x'), { recursive: true });
    write('docs/x/y.html', '<p>y</p>');
    write('docs/x.html', '<p>x</p>');
    write('docs/top.html', '<p>t</p>');
    const t = setup();
    const convertedWithTx: boolean[] = [];
    parse.mockImplementation(async () => (convertedWithTx.push(t.db.transaction.mock.calls.length > 0), DOC));
    await t.run();
    expect(convertedWithTx).toEqual([false, false, false]); // no page was converted after the transaction began
    expect(t.db.transaction).toHaveBeenCalledTimes(1);
    expect(t.inserted).toHaveLength(3);
    const at = new Map(t.inserted.map((p, i) => [p.id, i]));
    for (const p of t.inserted.filter((r) => r.parentPageId)) expect(at.get(p.parentPageId!)).toBeLessThan(at.get(p.id)!);
    // the ydoc survives the spill byte for byte (a Buffer, as the converter's reply hands it over)
    for (const p of t.inserted) expect(Buffer.isBuffer(p.ydoc) && p.ydoc.length > 0).toBe(true);
  });

  it('wiki-v2 #1051: the root pages take a chain rebuilt inside the transaction; child positions are the spilled ones', async () => {
    mkdirSync(join(extractDir, 'docs', 'a'), { recursive: true });
    write('docs/a.html', '<p>a</p>');
    write('docs/a/child.html', '<p>child</p>');
    write('docs/b.html', '<p>b</p>');
    write('docs/c.html', '<p>c</p>');
    // the single `docs/` folder is skipped (no file at the archive root): a, b and c are root pages, child is a's
    const t = setup();
    const spilled = new Map<string, string>();
    const real = t.service.importPageSpill;
    t.service.importPageSpill = async () => {
      const spill = await real();
      return {
        append: (f: string, p: any) => (spilled.set(p.id, p.position), spill.append(f, p)),
        get written() {
          return spill.written;
        },
        read: () => spill.read(),
        dispose: () => spill.dispose(),
      };
    };
    await t.run();
    const roots = t.inserted.filter((p) => !p.parentPageId);
    expect(roots).toHaveLength(3);
    const children = t.inserted.filter((p) => p.parentPageId);
    expect(children).toHaveLength(1);
    expect(children[0].position).toBe(spilled.get(children[0].id)); // a child keeps its spilled position
    for (const r of roots) expect(r.position).not.toBe(spilled.get(r.id)); // a root's was rebuilt
    // the first root takes the position read IN the transaction ('a5'), never the one read while converting ('a0')
    expect(t.pageService.nextPagePosition).toHaveBeenCalledWith('space-1', undefined, expect.anything());
    const sortedRoots = [...roots].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
    expect(sortedRoots[0].position).toBe('a5');
    for (const r of roots) expect(r.position >= 'a5').toBe(true);
  });

  it('wiki-v2 #1051: an insert-phase failure rolls back and queues the attachment deletion of EVERY page (all N)', async () => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    write('docs/c.html', '<p>c</p>');
    const t = setup();
    t.failInsert(1); // the second row's insert
    const err = await t.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toMatch(/^Import failed: docs\/[abc]\.html: /); // names the page whose insert failed
    expect(err.message).not.toContain(extractDir);
    const attempted = t.importAttachmentService.rewriteAttachments.mock.calls.map((c) => (c[0] as unknown as { pageId: string }).pageId);
    expect(attempted).toHaveLength(3); // every page was converted (phase 1) before the inserts began
    expect(t.attachmentQueue.add.mock.calls.map((c: unknown[]) => (c[1] as { pageId: string }).pageId).sort()).toEqual([...attempted].sort());
    expect(t.emitter.emit).not.toHaveBeenCalled(); // nothing committed: no PAGE_CREATED
  });

  it('wiki-v2 #1051: PAGE_CREATED is emitted only after COMMIT, never inside the transaction or on an unknown outcome', async () => {
    write('docs/a.html', '<p>a</p>');
    const ok = setup();
    await ok.run();
    expect(ok.emitter.emit).toHaveBeenCalledTimes(1);
    expect(ok.emittedWithTxOpen()).toBe(false);

    const unknown = setup();
    unknown.failCommit(new Error('Connection terminated unexpectedly'));
    await expect(unknown.run()).rejects.toBeInstanceOf(ImportTaskFailure);
    expect(unknown.emitter.emit).not.toHaveBeenCalled();
  });

  it('wiki-v2 #1051: a spill cleanup that throws after COMMIT never fails the committed import (logged)', async () => {
    write('docs/a.html', '<p>a</p>');
    const t = setup();
    const real = t.service.importPageSpill;
    t.service.importPageSpill = async () => {
      const spill = await real();
      return {
        append: (f: string, p: never) => spill.append(f, p),
        get written() {
          return spill.written;
        },
        read: () => spill.read(),
        dispose: async () => {
          await spill.dispose();
          throw new Error('EBUSY: the spill could not be removed');
        },
      };
    };
    await expect(t.run()).resolves.toBeUndefined();
    expect(t.inserted).toHaveLength(1);
    expect(t.attachmentQueue.add).not.toHaveBeenCalled();
    expect(t.logger.warn).toHaveBeenCalledWith(expect.stringContaining('IMPORT_SPILL_CLEANUP_FAILED step=dispose'));
  });

  it.each<[string, 'failed' | 'ok', (t: ReturnType<typeof setup>) => void]>([
    ['a page that fails to convert (phase 1)', 'failed', () => void parse.mockRejectedValueOnce(new Error('conversion failed'))],
    ['an insert that fails (phase 2)', 'failed', (t) => t.failInsert(1)],
    ['a COMMIT whose outcome is unknown', 'failed', (t) => t.failCommit(new Error('Connection terminated unexpectedly'))],
    ['a committed import (control)', 'ok', () => undefined],
  ])('wiki-v2 #1066: the spill file is removed after %s', async (_name, outcome, arm) => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    const t = setup();
    arm(t);
    const before = mockTmpPaths.length;
    expect(await t.run().then(() => 'ok', () => 'failed')).toBe(outcome);
    const spills = mockTmpPaths.slice(before).filter((p) => /docmost-import-spill-/.test(p));
    expect(spills).toHaveLength(1);
    expect(existsSync(spills[0])).toBe(false);
  });

  it('wiki-v2 #1051: a spill that reads back short fails the import before COMMIT (no partial import), all N queued', async () => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    write('docs/c.html', '<p>c</p>');
    const t = setup();
    const real = t.service.importPageSpill;
    t.service.importPageSpill = async () => {
      const spill = await real();
      return {
        append: (f: string, p: never) => spill.append(f, p),
        get written() {
          return spill.written;
        },
        read: async function* () {
          let n = 0;
          for await (const row of spill.read()) if (n++ < 2) yield row; // the third row never arrives
        },
        dispose: () => spill.dispose(),
      };
    };
    const err = await t.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(t.logger.error).toHaveBeenCalledWith(expect.stringContaining('IMPORT_TASK_FAILED'), expect.objectContaining({ name: 'ImportSpillCorruptError' }));
    expect(t.attachmentQueue.add).toHaveBeenCalledTimes(3); // the callback threw: a certain rollback
    expect(t.emitter.emit).not.toHaveBeenCalled();
  });

  it('wiki-v2 #1051: the importer is re-checked before the transaction and inside it, right before COMMIT', async () => {
    write('docs/a.html', '<p>a</p>');
    const t = setup();
    await t.run();
    expect(t.decided).toEqual([
      { userId: 'user-1', spaceId: 'space-1', txOpen: false }, // before the inserts
      { userId: 'user-1', spaceId: 'space-1', txOpen: true }, // inside the transaction
    ]);
    expect(t.trxReads).toContain('users'); // the in-transaction check reads the importer through the transaction
  });

  it('wiki-v2 #1051: an importer who lost the space (or Edit on pages) is refused before the inserts: no transaction', async () => {
    for (const d of ['none', false] as const) {
      write('docs/a.html', '<p>a</p>');
      const t = setup();
      t.decisions.push(d);
      const err = await t.run().catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe('Import failed: the importing user can no longer create pages in this space; nothing was imported');
      expect(t.db.transaction).not.toHaveBeenCalled();
      expect(t.inserted).toHaveLength(0);
      expect(t.attachmentQueue.add).toHaveBeenCalledTimes(1); // the converted page's uploads are cleaned up
    }
  });

  it('wiki-v2 #1051: a deactivated or deleted importer is refused before the inserts', async () => {
    for (const row of [{ id: 'user-1', deactivatedAt: new Date(), deletedAt: null }, { id: 'user-1', deactivatedAt: null, deletedAt: new Date() }, undefined]) {
      write('docs/a.html', '<p>a</p>');
      const t = setup();
      t.setImporter(row);
      const err = await t.run().catch((e) => e);
      expect(err?.message).toBe('Import failed: the importing user can no longer create pages in this space; nothing was imported');
      expect(t.db.transaction).not.toHaveBeenCalled();
    }
  });

  it('wiki-v2 #1051: a revocation between the first check and COMMIT is refused by the in-transaction check (rolled back)', async () => {
    write('docs/a.html', '<p>a</p>');
    write('docs/b.html', '<p>b</p>');
    const t = setup();
    t.decisions.push(true, 'none'); // allowed before the inserts, revoked by the time of the second check
    const err = await t.run().catch((e) => e);
    expect(err?.message).toBe('Import failed: the importing user can no longer create pages in this space; nothing was imported');
    expect(t.db.transaction).toHaveBeenCalledTimes(1);
    expect(t.inserted).toHaveLength(2); // written inside the transaction, which threw before COMMIT
    expect(t.attachmentQueue.add).toHaveBeenCalledTimes(2); // a certain rollback: every page's uploads queued
    expect(t.emitter.emit).not.toHaveBeenCalled();
  });

  it('wiki-v2 #1051: a decision the PDP cannot answer (503) fails the import closed with a retry message', async () => {
    for (const at of [0, 1]) {
      write('docs/a.html', '<p>a</p>');
      const t = setup();
      if (at === 1) t.decisions.push(true);
      t.decisions.push(new ServiceUnavailableException('authorization is temporarily unavailable; retry shortly'));
      const err = await t.run().catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe('Import failed: authorization is temporarily unavailable; retry shortly');
      expect(t.db.transaction).toHaveBeenCalledTimes(at); // the second check runs inside the transaction
      expect(t.attachmentQueue.add).toHaveBeenCalledTimes(1);
      expect(t.emitter.emit).not.toHaveBeenCalled();
    }
  });
});

describe('#643 zip import task, end to end: what the file task stores', () => {
  const TASK = { id: 'task-1', source: 'generic', status: 'processing', filePath: 'ws-1/imports/task-1/a.zip', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1' };
  const zipOf = async (files: Record<string, string | Buffer>) => {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(files)) zip.file(name, content);
    return zip.generateAsync({ type: 'nodebuffer' });
  };
  const setup = (readStream: () => Promise<Readable>, task: typeof TASK = TASK) => {
    const db = {
      selectFrom: () => {
        const q: any = { selectAll: () => q, select: () => q, where: () => q, executeTakeFirst: async () => task };
        return q;
      },
      transaction: jest.fn(),
    };
    const service = new FileImportTaskService(
      { readStream: jest.fn(readStream), delete: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      db as any,
      { rewriteAttachments: jest.fn() } as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      { add: jest.fn(async () => undefined) } as any, // #716 I2: attachment queue
    );
    (service as any).logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
    // wiki-v2 issue 1032: the failure is a compare-and-set on the row (import-task-failure.ts), recorded here
    const updates: Array<{ set: Record<string, unknown>; where: unknown[][] }> = [];
    const taskDb = {
      updateTable: (table: string) => {
        expect(table).toBe('fileTasks');
        const u = { set: {} as Record<string, unknown>, where: [] as unknown[][] };
        updates.push(u);
        const q: any = {
          set: (v: Record<string, unknown>) => ((u.set = v), q),
          where: (...w: unknown[]) => (u.where.push(w), q),
          executeTakeFirst: async () => ({ numUpdatedRows: 1n }),
        };
        return q;
      },
    };
    const updateTaskStatus = (id: string, status: string, message: string) =>
      expect(updates[updates.length - 1]).toMatchObject({
        set: { status, errorMessage: message },
        where: [
          ['id', '=', id],
          ['status', '=', 'processing'],
        ],
      });
    const processor = new FileTaskProcessor(
      { getFileTask: async () => null, processZIpImport: (id: string) => service.processZIpImport(id) } as any,
      { delete: jest.fn() } as any,
      {} as any,
      taskDb as any,
      { add: jest.fn() } as any,
    );
    (processor as any).logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn() };
    /**
     * Run the task as the queue does, and return the errorMessage it stores. wiki-v2 issue 1055: the run records it
     * itself (process()), and the failed event that follows (BullMQ's failedReason = err.message) stores the same.
     */
    const stored = async (): Promise<string> => {
      const job = { name: QueueJob.IMPORT_TASK, data: { fileTaskId: TASK.id } };
      const err = await processor.process(job as any).then(
        () => {
          throw new Error('the import was expected to fail');
        },
        (e) => e,
      );
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(updates).toHaveLength(1);
      updateTaskStatus(TASK.id, 'failed', err.message);
      await processor.onFailed({ ...job, failedReason: err.message } as any);
      updateTaskStatus(TASK.id, 'failed', err.message);
      return err.message;
    };
    return { db, service, stored };
  };
  const noServerPath = (message: string) => {
    expect(message).not.toContain(tmpdir());
    expect(message).not.toContain('docmost-extract');
  };

  it('an oversize page file in a real archive: refused by its archive path, before any transaction', async () => {
    const zip = await zipOf({ 'docs/ok.md': '# ok', 'docs/big.html': Buffer.alloc(CAP + 1, 97) });
    const { db, stored } = setup(async () => Readable.from([zip]));
    const message = await stored();
    expect(message).toBe("Import failed: 'docs/big.html' is 4.1 MB; each page file in an import is limited to 4 MB");
    expect(db.transaction).not.toHaveBeenCalled();
    noServerPath(message);
  });

  it('an error carrying the extract dir, from anywhere in the import, is stored without it', async () => {
    const zip = await zipOf({ 'docs/a.md': '# a' });
    const { service, stored } = setup(async () => Readable.from([zip]));
    let seen = '';
    jest.spyOn(service, 'processGenericImport').mockImplementationOnce(async ({ extractDir }) => {
      seen = extractDir;
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${extractDir}/docs'`), { code: 'EACCES' });
    });
    const message = await stored();
    expect(seen).toContain('docmost-extract');
    expect(message).toBe('Import failed: the archive could not be read; try again later');
    expect(message).not.toContain(seen);
  });

  it('wiki-v2 #1035: an archive past the entry cap is refused before extraction, with a stored message naming the limit', async () => {
    const zip = new JSZip();
    for (let i = 0; i <= 50_000; i++) zip.folder(`d${i}`); // 50,001 entries (folders count)
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    const { service, stored } = setup(async () => Readable.from([buf]));
    const generic = jest.spyOn(service, 'processGenericImport');
    expect(await stored()).toBe(
      'Import failed: Import archive has more than 50,000 files and folders; an import is limited to 50,000',
    );
    expect(generic).not.toHaveBeenCalled();
  });

  it('wiki-v2 #1035: the import is handed the bytes the archive unpacked to', async () => {
    const zip = await zipOf({ 'docs/a.md': '# a', 'img/x.bin': Buffer.alloc(1000) });
    const { service } = setup(async () => Readable.from([zip]));
    const generic = jest.spyOn(service, 'processGenericImport').mockResolvedValueOnce(undefined);
    jest.spyOn(service, 'updateTaskStatus').mockResolvedValueOnce(undefined);
    await service.processZIpImport(TASK.id);
    expect(generic).toHaveBeenCalledWith(expect.objectContaining({ extractedBytes: 3 + 1000 }));
  });

  it('wiki-v2 #1035: a Confluence task fails with a worded message, and leaves no temp file behind', async () => {
    const zip = await zipOf({ 'Page.html': '<p>x</p>' });
    const { service, stored } = setup(async () => Readable.from([zip]), { ...TASK, source: 'confluence' });
    const generic = jest.spyOn(service, 'processGenericImport');
    mockTmpPaths.length = 0;
    expect(await stored()).toBe(
      'Import failed: Confluence imports are not supported. Export the space as HTML or Markdown and import that instead.',
    );
    expect(generic).not.toHaveBeenCalled();
    expect(mockTmpPaths).toHaveLength(2); // the downloaded zip and the extract dir
    for (const p of mockTmpPaths) expect(existsSync(p)).toBe(false);
  });

  it('a download/extract failure is stored as an authored archive message', async () => {
    const { stored } = setup(async () => {
      throw new Error(`ENOENT: no such file or directory, open '${tmpdir()}/docmost-import-x.zip'`);
    });
    const message = await stored();
    expect(message).toBe('Import failed: the archive could not be processed');
    noServerPath(message);
  });
});
