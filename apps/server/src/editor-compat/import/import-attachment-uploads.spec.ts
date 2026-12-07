// `p-limit` is ESM-only and jest does not transform it: a small limiter with the same contract.
jest.mock('p-limit', () => ({
  __esModule: true,
  default: () => async <T>(task: () => Promise<T>): Promise<T> => task(),
}));
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, runImportOp: jest.fn(async () => ({ recorded: true })) };
});

/**
 * wiki-v2 issue 1035: what the import's attachment uploads may cost, and what a failed upload does
 * (import-attachment.service.ts, UPSTREAM_MODIFICATIONS §330):
 *   - each page's planned uploads are charged to the import's budget (import-budget.ts) before the first starts, and a
 *     refusal is never swallowed by upstream's catch around the uploads;
 *   - an upload that fails after its retries fails the import, naming up to 3 files (it used to leave a dangling link);
 *   - after a failed last attempt, an attachment row that exists means it was stored (its INSERT committed but the
 *     answer was lost); otherwise the object is deleted, so none is left without a row.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { ImportAttachmentService } from '../../integrations/import/services/import-attachment.service';
import { buildAttachmentCandidates } from '../../integrations/import/utils/import.utils';
import { ImportTaskFailure } from '../content-parse/import-limits';
import { runImportAttachments } from './attachment-rewrite';
import { ImportBudget } from './import-budget';
import { runImportRefs } from './import-refs';

const FILE_TASK = { id: 'task-1', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1' } as any;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'import-uploads-'));
  mkdirSync(join(dir, 'img'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Harness {
  /** storage keys whose upload throws (every attempt) */
  failUpload: Set<string>;
  /** file names whose row INSERT throws (every attempt); `committed` ones throw AFTER the row was stored */
  failInsert: Set<string>;
  committed: Set<string>;
  /** the existence check after a failed last attempt throws */
  failExistsCheck: boolean;
  failDelete: boolean;
}

function service(h: Partial<Harness> = {}) {
  const opts: Harness = {
    failUpload: new Set(),
    failInsert: new Set(),
    committed: new Set(),
    failExistsCheck: false,
    failDelete: false,
    ...h,
  };
  const uploaded: string[] = [];
  const deleted: string[] = [];
  const rows: Array<{ id: string; fileName: string; filePath: string }> = [];
  const storage = {
    uploadStream: jest.fn(async (key: string, stream: Readable) => {
      for await (const _ of stream); // eslint-disable-line @typescript-eslint/no-unused-vars
      if ([...opts.failUpload].some((f) => key.endsWith(`/${f}`))) throw new Error('storage unavailable');
      uploaded.push(key);
    }),
    delete: jest.fn(async (key: string) => {
      if (opts.failDelete) throw new Error('delete refused');
      deleted.push(key);
    }),
  };
  const db = {
    insertInto: () => ({
      values: (v: { id: string; fileName: string; filePath: string }) => ({
        execute: async () => {
          if (opts.committed.has(v.fileName)) {
            if (!rows.some((r) => r.id === v.id)) rows.push(v); // stored, then the answer was lost
            throw new Error('Connection terminated unexpectedly');
          }
          if (opts.failInsert.has(v.fileName)) throw new Error('insert refused');
          rows.push(v);
        },
      }),
    }),
    selectFrom: (table: string) => {
      expect(table).toBe('attachments');
      let id: unknown;
      const q: any = {
        select: () => q,
        where: (col: string, op: string, value: unknown) => (expect([col, op]).toEqual(['id', '=']), (id = value), q),
        executeTakeFirst: async () => {
          if (opts.failExistsCheck) throw new Error('database unavailable');
          return rows.find((r) => r.id === id);
        },
      };
      return q;
    },
  };
  const logger = { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), log: jest.fn() };
  const svc = new ImportAttachmentService(storage as any, db as any, { add: async () => undefined } as any);
  (svc as any).logger = logger;
  (svc as any).RETRY_DELAY = 0;
  svc.runImportRefs = async (req) => runImportRefs(req);
  svc.runImportAttachments = async (req) => runImportAttachments(req);
  return { svc, storage, uploaded, deleted, rows, logger };
}

const page = async (svc: ImportAttachmentService, html: string, budget?: ImportBudget, pageRelativePath = 'docs/page.html') =>
  svc.rewriteAttachments({
    html,
    pageRelativePath,
    extractDir: dir,
    pageId: 'page-1',
    fileTask: FILE_TASK,
    attachmentCandidates: await buildAttachmentCandidates(dir),
    budget,
  });

// The Draw.io SVG is built only on the Confluence path (attachment-engine.spec.ts runs the same fixture).
const CONFLUENCE = join(__dirname, '__fixtures__', 'import-golden', 'confluence-style');
const confluencePage = async (svc: ImportAttachmentService) =>
  svc.rewriteAttachments({
    html: readFileSync(join(CONFLUENCE, 'Page.html'), 'utf8'),
    pageRelativePath: 'Page.html',
    extractDir: CONFLUENCE,
    pageId: 'page-1',
    fileTask: FILE_TASK,
    attachmentCandidates: await buildAttachmentCandidates(CONFLUENCE),
    pageAttachments: [
      { href: 'attachments/100/diagram.drawio', fileName: 'diagram.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
      { href: 'attachments/100/diagram.drawio.png', fileName: 'diagram.drawio.png', mimeType: 'image/png' },
    ],
    isConfluenceImport: true,
  });

const imgs = (...names: string[]) => names.map((n) => `<img src="../img/${n}">`).join('');

describe('wiki-v2 #1035 the import budget at the upload seam', () => {
  it("charges the page's planned uploads before the first upload; a refusal is thrown, never swallowed", async () => {
    writeFileSync(join(dir, 'img', 'a.png'), Buffer.alloc(10));
    writeFileSync(join(dir, 'img', 'big.png'), Buffer.alloc(101));
    const { svc, storage } = service();
    const budget = new ImportBudget({ maxAttachmentBytes: 100 });
    const err = await page(svc, imgs('a.png', 'big.png'), budget).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(
      "Import failed: 'docs/page.html' attaches 'img/big.png' (101 bytes); each attachment in an import is limited to 100 bytes",
    );
    expect(storage.uploadStream).not.toHaveBeenCalled(); // not even the file within the limit
  });

  it('one budget across pages: the same file referenced from two pages is charged (and uploaded) twice', async () => {
    writeFileSync(join(dir, 'img', 'logo.png'), Buffer.alloc(60));
    const { svc, uploaded } = service();
    const budget = new ImportBudget({ maxAttachmentBytes: 100 });
    (budget as any).maxImportBytes = 100; // stands in for an import's byte cap
    await page(svc, imgs('logo.png'), budget, 'docs/one.html');
    expect(uploaded).toHaveLength(1);
    const err = await page(svc, imgs('logo.png'), budget, 'docs/two.html').catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toContain("'docs/two.html' would take this import's attachments past 100 bytes");
    expect(err.message).toContain('a file referenced from several pages counts once for each page');
    expect(uploaded).toHaveLength(1);
  });

  it('without a budget (a caller that passes none), the per-attachment limit still applies', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), Buffer.alloc(10));
    const { svc, uploaded } = service();
    await page(svc, imgs('a.png'));
    expect(uploaded).toHaveLength(1);
  });
});

describe('wiki-v2 #1035 an upload that fails after its retries fails the import', () => {
  it('names up to 3 files and how many more, and the page', async () => {
    for (const n of ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'ok.png']) writeFileSync(join(dir, 'img', n), 'x');
    const { svc, uploaded, storage } = service({ failUpload: new Set(['a.png', 'b.png', 'c.png', 'd.png']) });
    const err = await page(svc, imgs('a.png', 'b.png', 'ok.png', 'c.png', 'd.png')).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toBe(
      "Import failed: 'docs/page.html': 4 attachments could not be uploaded ('a.png', 'b.png', 'c.png', and 1 more), " +
        'so nothing was imported; try again later',
    );
    expect(uploaded).toEqual([expect.stringMatching(/\/ok\.png$/)]); // the rest still ran (their rows are rolled back)
    expect(storage.uploadStream).toHaveBeenCalledTimes(1 + 4 * 2); // two attempts each
  });

  it('one failed file is named on its own', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc } = service({ failUpload: new Set(['a.png']) });
    const err = await page(svc, imgs('a.png')).catch((e) => e);
    expect(err.message).toBe(
      "Import failed: 'docs/page.html': 1 attachment could not be uploaded ('a.png'), so nothing was imported; try again later",
    );
  });

  it('a Draw.io diagram whose upload fails fails the import too; one whose row committed counts as stored', async () => {
    const failing = service({ failUpload: new Set(['diagram.drawio.svg']) });
    const err = await confluencePage(failing.svc).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toContain("('diagram.drawio.svg')");
    expect(failing.deleted).toEqual([expect.stringMatching(/\/diagram\.drawio\.svg$/)]);

    const committed = service({ committed: new Set(['diagram.drawio.svg']) });
    await expect(confluencePage(committed.svc)).resolves.toMatchObject({ html: expect.any(String) });
    expect(committed.deleted).toEqual([]);
  });
});

describe('wiki-v2 #1035 an object is never left without its row', () => {
  it('a row INSERT that committed but answered an error: the row exists, so the upload counts as stored', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, deleted, rows } = service({ committed: new Set(['a.png']) });
    await expect(page(svc, imgs('a.png'))).resolves.toMatchObject({ html: expect.any(String) });
    expect(rows).toHaveLength(1);
    expect(deleted).toEqual([]); // the committed row's object is kept
  });

  it('a row INSERT that failed for good: the object is deleted, and the import fails naming the file', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, deleted, uploaded, rows } = service({ failInsert: new Set(['a.png']) });
    const err = await page(svc, imgs('a.png')).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toContain("('a.png')");
    expect(rows).toEqual([]);
    expect(deleted).toEqual([uploaded[0]]);
  });

  it('when the existence check itself fails, the object is kept (its row may exist) and the import fails', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, deleted, logger } = service({ failInsert: new Set(['a.png']), failExistsCheck: true });
    await expect(page(svc, imgs('a.png'))).rejects.toBeInstanceOf(ImportTaskFailure);
    expect(deleted).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not be checked'), expect.any(Error));
  });

  it('a delete that fails is logged and never masks the import failure', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, logger } = service({ failInsert: new Set(['a.png']), failDelete: true });
    const err = await page(svc, imgs('a.png')).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not be deleted'), expect.any(Error));
  });
});
