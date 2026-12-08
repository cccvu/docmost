/**
 * wiki-v2 issue 1035: the zip import stops at its 30-minute deadline in every phase before COMMIT, through the real
 * `FileImportTaskService` (UPSTREAM_MODIFICATIONS §176). A controllable deadline (`importDeadline`, the service's spec
 * hook) is expired inside each phase; every case ends with the deadline's worded failure, no transaction, and the
 * attachments of every page that reached its uploads queued for deletion. The converter child, the attachment pass and
 * the authorization re-check are doubles; the insert transaction under Postgres's own timeouts is
 * import-deadline.pg.spec.ts.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
const mockHooks: {
  format: ((file: string) => Promise<void>) | null;
  extract: ((signal?: AbortSignal) => Promise<void>) | null;
  queues: Array<{ id: string; options?: { signal?: AbortSignal } }>;
} = { format: null, extract: null, queues: [] };

jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return {
    ...actual,
    batchConversion: (id: string, _userId: string, options?: { signal?: AbortSignal }) => (
      mockHooks.queues.push({ id, options }), { mockQueue: true }
    ),
    untrustedMarkdownToHtml: async (md: string) => md,
  };
});
jest.mock('../../integrations/import/utils/file.utils', () => {
  const actual = jest.requireActual('../../integrations/import/utils/file.utils');
  return {
    ...actual,
    extractZip: async (src: string, dest: string, signal?: AbortSignal) => {
      await mockHooks.extract?.(signal);
      return actual.extractZip(src, dest, signal);
    },
  };
});
jest.mock('./metadata-engine', () => ({ readImportMetadata: async () => null }));
jest.mock('./import-authz-recheck', () => ({ assertImporterMayStillImport: async () => undefined }));
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase() }));
jest.mock('./import-format-engine', () => {
  const actual = jest.requireActual('./import-format-engine');
  return {
    ...actual,
    formatImportPage: async (o: { html: string; currentFilePath: string }) => {
      await mockHooks.format?.(o.currentFilePath);
      return { html: o.html, backlinks: [], pageIcon: undefined };
    },
    parseImportPage: async (html: string) => ({
      title: null,
      prosemirrorJson: { type: 'doc', content: [] },
      textContent: html,
      ydoc: Buffer.from('y'),
    }),
  };
});

import * as JSZip from 'jszip';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { ImportTaskFailure } from '../content-parse/import-limits';
import { IMPORT_DEADLINE_MESSAGE, ImportDeadline } from './import-deadline';
import { ImportSlicer } from './import-slices';

jest.setTimeout(60_000);

const TASK = {
  id: 'task-1',
  source: 'generic',
  status: 'processing',
  filePath: 'ws-1/imports/task-1/a.zip',
  spaceId: 'space-1',
  workspaceId: 'ws-1',
  creatorId: 'user-1',
};

let extractDir: string;
beforeEach(() => {
  extractDir = mkdtempSync(join(tmpdir(), 'import-deadline-'));
  mockHooks.format = null;
  mockHooks.extract = null;
  mockHooks.queues = [];
});
afterEach(() => rmSync(extractDir, { recursive: true, force: true }));

const files = (...rels: string[]) => {
  for (const rel of rels) {
    mkdirSync(join(extractDir, rel, '..'), { recursive: true });
    writeFileSync(join(extractDir, rel), `<p>${rel}</p>`);
  }
};

/** A deadline on a clock the spec moves (`clock.t`), its timer far away: only the clock and `expire()` decide. */
const controllable = (insertMinMs = 60_000) => {
  const clock = { t: 0 };
  const deadline = new ImportDeadline({ ms: 30 * 60_000, insertMinMs, now: () => clock.t });
  return { clock, deadline };
};

function harness(readStream: () => Promise<Readable> = async () => Readable.from([])) {
  const queued: string[] = [];
  const uploads: string[] = [];
  const selectFrom = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'selectAll', 'where']) chain[m] = () => chain;
    chain.executeTakeFirst = async () => ({ ...TASK, slug: 'eng' });
    return chain;
  };
  const db = { selectFrom, transaction: jest.fn() };
  const service = new FileImportTaskService(
    { readStream: jest.fn(readStream), delete: jest.fn() } as never,
    {} as never,
    { nextPagePosition: async () => 'a0' } as never,
    {} as never,
    db as never,
    {
      rewriteAttachments: async (o: { html: string; pageRelativePath: string; signal?: AbortSignal }) => {
        uploads.push(o.pageRelativePath);
        expect(o.signal).toBeDefined();
        return { html: o.html, linkTargets: [] };
      },
    } as never,
    {} as never,
    { emit: jest.fn() } as never,
    { logBatchWithContext: jest.fn() } as never,
    { add: async (_name: string, data: { pageId: string }) => void queued.push(data.pageId) } as never,
  );
  (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const generic = (deadline: ImportDeadline) =>
    service.processGenericImport({ extractDir, fileTask: TASK as never, deadline }).then(
      () => {
        throw new Error('the import was expected to fail');
      },
      (e) => e,
    );
  return { service, db, queued, uploads, generic };
}

const isDeadline = (err: unknown) => {
  expect(err).toBeInstanceOf(ImportTaskFailure);
  expect((err as Error).message).toBe(IMPORT_DEADLINE_MESSAGE);
};

describe('wiki-v2 #1035 the import stops at its deadline, in each phase', () => {
  it('download: a hung archive download is stopped (its source destroyed); nothing is extracted or imported', async () => {
    const source = new Readable({ read() {} }); // the storage read never ends
    source.push(Buffer.from('PK'));
    const { service } = harness(async () => source);
    const { deadline } = controllable();
    service.importDeadline = () => deadline;
    const generic = jest.spyOn(service, 'processGenericImport');
    const run = service.processZIpImport(TASK.id).catch((e) => e);
    await new Promise((r) => setTimeout(r, 30));
    deadline.expire();
    isDeadline(await run);
    expect(source.destroyed).toBe(true);
    expect(generic).not.toHaveBeenCalled();
  });

  it('extraction: the extractor gets the signal, and an extraction stopped at the deadline fails the import with its message', async () => {
    const zip = new JSZip();
    zip.file('docs/a.html', '<p>a</p>');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    const { service } = harness(async () => Readable.from([buf]));
    const { deadline } = controllable();
    service.importDeadline = () => deadline;
    let seen: AbortSignal | undefined;
    mockHooks.extract = async (signal) => {
      seen = signal;
      deadline.expire(); // the deadline passes as the extraction starts
    };
    const generic = jest.spyOn(service, 'processGenericImport');
    isDeadline(await service.processZIpImport(TASK.id).catch((e) => e));
    expect(seen).toBe(deadline.signal);
    expect(generic).not.toHaveBeenCalled();
  });

  it('the run hands its deadline to the page import, whose conversions and tree build stop at its signal', async () => {
    const zip = new JSZip();
    zip.file('docs/a.html', '<p>a</p>');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    const { service } = harness(async () => Readable.from([buf]));
    const { deadline } = controllable();
    service.importDeadline = () => deadline;
    const generic = jest.spyOn(service, 'processGenericImport').mockResolvedValueOnce(undefined);
    jest.spyOn(service, 'updateTaskStatus').mockResolvedValueOnce(undefined);
    await service.processZIpImport(TASK.id);
    expect(generic).toHaveBeenCalledWith(expect.objectContaining({ deadline }));
  });

  it('tree build: stopped at the slice pause after the deadline, before any page is converted', async () => {
    files('docs/a.html', 'docs/b.html', 'docs/c/d.html', 'e.html');
    const { service, uploads, queued, db, generic } = harness();
    const { deadline } = controllable();
    let pauses = 0;
    let slicerSignal: AbortSignal | undefined;
    service.importSlicer = (signal) => {
      slicerSignal = signal;
      return new ImportSlicer(1, async () => {
        if (++pauses === 3) deadline.expire();
      }, signal);
    };
    isDeadline(await generic(deadline));
    expect(slicerSignal).toBe(deadline.signal);
    expect(pauses).toBe(3); // nothing ran after the pause that saw it
    expect(uploads).toEqual([]);
    expect(queued).toEqual([]);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('pages: a deadline passed while a page converts stops the import before the next page; the pages that uploaded are queued for cleanup', async () => {
    files('a.html', 'b.html', 'c.html');
    const { uploads, queued, db, generic } = harness();
    const { clock, deadline } = controllable();
    mockHooks.format = async (file) => {
      if (file === 'a.html') clock.t = 30 * 60_000; // the time runs out while the first page converts
    };
    isDeadline(await generic(deadline));
    expect(uploads).toEqual(['a.html']); // no later page started
    expect(queued).toHaveLength(1); // the first page's uploads, outside any transaction: deleted
    expect(db.transaction).not.toHaveBeenCalled();
    // the import's conversions carry the signal (content-parse.service.spec.ts: a wait stops at it)
    expect(mockHooks.queues.map((q) => q.id)).toEqual([`file-task:${TASK.id}`]);
    expect(mockHooks.queues[0].options?.signal).toBe(deadline.signal);
  });

  it('insert: with less than a minute left the transaction is never opened; every page is queued for cleanup', async () => {
    files('a.html', 'b.html');
    const { uploads, queued, db, generic } = harness();
    const { clock, deadline } = controllable();
    mockHooks.format = async (file) => {
      if (file === 'b.html') clock.t = 30 * 60_000 - 59_999; // the last page leaves 59.999 s
    };
    isDeadline(await generic(deadline));
    expect(uploads).toEqual(['a.html', 'b.html']);
    expect(queued).toHaveLength(2);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('a run with time left is not touched: the error it fails with stands', async () => {
    files('a.html');
    const { generic } = harness();
    const { deadline } = controllable();
    mockHooks.format = async () => {
      throw new ImportTaskFailure('Import failed: something else');
    };
    const err = await generic(deadline);
    expect(err.message).toBe('Import failed: something else');
    expect(deadline.signal.aborted).toBe(false);
  });
});
