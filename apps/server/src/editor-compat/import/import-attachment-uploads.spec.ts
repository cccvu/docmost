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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { once } from 'events';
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
  /** storage keys whose upload hangs until its signal aborts (then rejects, as the drivers do) */
  hang: Set<string>;
  /** storage keys whose upload throws (every attempt) before reading any of its stream */
  failBeforeRead: Set<string>;
}

function service(h: Partial<Harness> = {}) {
  const opts: Harness = {
    failUpload: new Set(),
    failInsert: new Set(),
    committed: new Set(),
    failExistsCheck: false,
    failDelete: false,
    hang: new Set(),
    failBeforeRead: new Set(),
    ...h,
  };
  const uploaded: string[] = [];
  const deleted: string[] = [];
  const rows: Array<{ id: string; fileName: string; filePath: string }> = [];
  let hungStarted!: () => void;
  /** resolves once a hung upload has started (the deadline is then expired mid-upload, whatever the machine's load) */
  const hanging = new Promise<void>((resolve) => (hungStarted = resolve));
  const storage = {
    uploadStream: jest.fn(async (key: string, stream: Readable, options?: { signal?: AbortSignal }) => {
      if ([...opts.hang].some((f) => key.endsWith(`/${f}`))) {
        hungStarted();
        await new Promise((_resolve, reject) => {
          const aborted = () => reject(new Error('Failed to upload file: Upload aborted.'));
          if (options?.signal?.aborted) aborted();
          options?.signal?.addEventListener('abort', aborted, { once: true });
        });
      }
      if (options?.signal?.aborted) throw new Error('Failed to upload file: This operation was aborted');
      if ([...opts.failBeforeRead].some((f) => key.endsWith(`/${f}`))) throw new Error('storage unavailable');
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
  return { svc, storage, uploaded, deleted, rows, logger, hanging };
}

const page = async (
  svc: ImportAttachmentService,
  html: string,
  budget?: ImportBudget,
  pageRelativePath = 'docs/page.html',
  signal?: AbortSignal,
) =>
  svc.rewriteAttachments({
    html,
    pageRelativePath,
    extractDir: dir,
    pageId: 'page-1',
    fileTask: FILE_TASK,
    attachmentCandidates: await buildAttachmentCandidates(dir),
    budget,
    signal,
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
    // wiki-v2 issue 1080: one byte past the limit (a sparse file) is refused, and nothing is uploaded
    const limit = new ImportBudget().maxAttachmentBytes;
    writeFileSync(join(dir, 'img', 'big.png'), '');
    truncateSync(join(dir, 'img', 'big.png'), limit + 1);
    const over = service();
    const err = await page(over.svc, imgs('a.png', 'big.png')).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toContain("attaches 'img/big.png'");
    expect(over.storage.uploadStream).not.toHaveBeenCalled();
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

/**
 * wiki-v2 issue 1035: the import's deadline (import-deadline.ts) reaches every upload as the storage driver's `signal`
 * (UPSTREAM_MODIFICATIONS §337). An upload it aborted is never retried and never swallowed: the page fails with the
 * deadline's own failure (not "could not be uploaded"), and the aborted upload's object is deleted when it has no row.
 */
describe('wiki-v2 #1035 uploads stop at the import deadline', () => {
  const deadline = () => {
    const controller = new AbortController();
    const reason = new ImportTaskFailure('Import failed: the import took longer than 30 minutes and was stopped');
    return { signal: controller.signal, expire: () => controller.abort(reason), reason };
  };

  it('a hung upload is aborted at the deadline: the page fails with the deadline failure, the upload is not retried', async () => {
    for (const n of ['hung.png', 'ok.png']) writeFileSync(join(dir, 'img', n), 'x');
    const { svc, storage, deleted, hanging } = service({ hang: new Set(['hung.png']) });
    const d = deadline();
    const run = page(svc, imgs('ok.png', 'hung.png'), undefined, 'docs/page.html', d.signal).catch((e) => e);
    await hanging;
    d.expire();
    expect(await run).toBe(d.reason);
    const calls = storage.uploadStream.mock.calls.map(([key, , options]) => [key.split('/').pop(), (options as { signal?: AbortSignal }).signal]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['ok.png', d.signal],
        ['hung.png', d.signal],
      ]),
    );
    expect(calls).toHaveLength(2); // once each: the aborted upload was not retried
    expect(deleted).toEqual([expect.stringMatching(/\/hung\.png$/)]); // no row: its object (if any part was written) is deleted
  });

  it('a deadline that passed before the uploads began: none starts, and the page fails with the deadline failure', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, storage } = service();
    const d = deadline();
    d.expire();
    expect(await page(svc, imgs('a.png'), undefined, 'docs/page.html', d.signal).catch((e) => e)).toBe(d.reason);
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it('a Draw.io upload gets the signal too, and fails the page at the deadline', async () => {
    const h = service({ hang: new Set(['diagram.drawio.svg']) });
    const d = deadline();
    const run = h.svc
      .rewriteAttachments({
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
        signal: d.signal,
      })
      .catch((e) => e);
    await h.hanging;
    d.expire();
    expect(await run).toBe(d.reason);
    expect(h.deleted).toEqual([expect.stringMatching(/\/diagram\.drawio\.svg$/)]);
  });

  it('a retry backoff ends at the deadline: no second attempt, the page fails with the deadline failure at once', async () => {
    writeFileSync(join(dir, 'img', 'flaky.png'), 'x');
    const { svc, storage, deleted, logger } = service({ failUpload: new Set(['flaky.png']) });
    (svc as any).RETRY_DELAY = 60_000; // a backoff the deadline must cut short (the spec would time out otherwise)
    const d = deadline();
    const run = page(svc, imgs('flaky.png'), undefined, 'docs/page.html', d.signal).catch((e) => e);
    // the first attempt failed and its backoff began
    const by = performance.now() + 10_000;
    while (!logger.warn.mock.calls.some(([m]) => String(m).startsWith('Upload attempt 1/2 failed for flaky.png'))) {
      if (performance.now() > by) throw new Error('the first attempt never failed');
      await new Promise((r) => setTimeout(r, 5));
    }
    const expiredAt = performance.now();
    d.expire();
    expect(await run).toBe(d.reason);
    expect(performance.now() - expiredAt).toBeLessThan(5_000); // not the 60 s backoff
    expect(storage.uploadStream).toHaveBeenCalledTimes(1); // never retried
    expect(deleted).toEqual([expect.stringMatching(/\/flaky\.png$/)]); // settled: no row, so its object is deleted
  });

  it('with the signal and no deadline, uploads run as before', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, uploaded } = service();
    await expect(page(svc, imgs('a.png'), undefined, 'docs/page.html', deadline().signal)).resolves.toMatchObject({ html: expect.any(String) });
    expect(uploaded).toHaveLength(1);
  });
});

describe('wiki-v2 issue 1080: an upload that ends early never keeps its file open', () => {
  const streamOf = (storage: ReturnType<typeof service>['storage'], name: string) =>
    storage.uploadStream.mock.calls.filter(([key]) => key.endsWith(`/${name}`)).map(([, stream]) => stream as Readable);
  /** Each stream's `destroyed`, once its file is closed (a destroyed file stream closes once its open settles). */
  const destroyedOnceClosed = (streams: Readable[]) =>
    Promise.all(streams.map(async (s) => (s.destroyed && !s.closed && (await once(s, 'close')), s.destroyed)));

  it('an upload that fails before reading its stream: every attempt\'s stream is destroyed', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, storage } = service({ failBeforeRead: new Set(['a.png']) });
    await expect(page(svc, imgs('a.png'))).rejects.toBeInstanceOf(ImportTaskFailure);
    const streams = streamOf(storage, 'a.png');
    expect(streams).toHaveLength(2); // two attempts, each with its own stream
    await expect(destroyedOnceClosed(streams)).resolves.toEqual([true, true]);
  });

  it('a hung upload aborted at the deadline: its stream is destroyed', async () => {
    writeFileSync(join(dir, 'img', 'hung.png'), 'x');
    const { svc, storage, hanging } = service({ hang: new Set(['hung.png']) });
    const controller = new AbortController();
    const run = page(svc, imgs('hung.png'), undefined, 'docs/page.html', controller.signal).catch((e) => e);
    await hanging;
    controller.abort(new ImportTaskFailure('Import failed: stopped'));
    await run;
    await expect(destroyedOnceClosed(streamOf(storage, 'hung.png'))).resolves.toEqual([true]);
  });

  it('a hung Draw.io upload aborted at the deadline: its stream is destroyed', async () => {
    const h = service({ hang: new Set(['diagram.drawio.svg']) });
    const controller = new AbortController();
    const run = h.svc
      .rewriteAttachments({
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
        signal: controller.signal,
      })
      .catch((e) => e);
    await h.hanging;
    controller.abort(new ImportTaskFailure('Import failed: stopped'));
    await run;
    await expect(destroyedOnceClosed(streamOf(h.storage, 'diagram.drawio.svg'))).resolves.toEqual([true]);
  });

  it('a successful upload is read to its end and stored as before', async () => {
    writeFileSync(join(dir, 'img', 'a.png'), 'x');
    const { svc, storage, uploaded, rows } = service();
    await page(svc, imgs('a.png'));
    expect(uploaded).toHaveLength(1);
    expect(rows).toHaveLength(1);
    expect(streamOf(storage, 'a.png')[0].readableEnded).toBe(true);
  });
});
