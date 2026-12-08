// `p-limit` is ESM-only and jest does not transform it: a small limiter with the same contract.
jest.mock('p-limit', () => ({
  __esModule: true,
  default: () => async <T>(task: () => Promise<T>): Promise<T> => task(),
}));

import * as path from 'path';
import { Readable } from 'stream';
import { readFileSync } from 'fs';
import { ImportAttachmentService } from '../../integrations/import/services/import-attachment.service';
import { buildAttachmentCandidates } from '../../integrations/import/utils/import.utils';
import { type ImportAttachmentsRequest, runImportAttachments } from './attachment-rewrite';
import { importAttachmentsRunner, importRefsRunner, logImportAttachmentWarnings, planImportAttachments } from './attachment-engine';
import { runImportRefs } from './import-refs';
import { runImportOp } from '../content-parse/content-parse.service';

// wiki-v2 issue 1032: the seam's default sends the `import-attachments` op to the converter child; recorded here (the
// real child runs it in import-golden.child.spec.ts).
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, runImportOp: jest.fn(async () => ({ recorded: true })) };
});

/**
 * wiki-v2 issue 1032: the engine side of the attachment pass (import-attachment.service.ts, attachment-engine.ts):
 * the runner seam gets the page's candidate SUBSET and the import's queue, the aliases it returns reach the archive's
 * whole map, the planned uploads run, and what is logged carries no content.
 */

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const FILE_TASK = { id: 'task-1', spaceId: 'space-1', workspaceId: 'workspace-1', creatorId: 'user-1' } as any;

function service() {
  const uploads: Array<{ storageFilePath: string; content?: string; path?: string }> = [];
  const rows: any[] = [];
  const storage = {
    async uploadStream(storageFilePath: string, stream: Readable & { path?: string }) {
      if (typeof stream.path === 'string') {
        uploads.push({ storageFilePath, path: stream.path });
        stream.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of stream) chunks.push(Buffer.from(c));
      uploads.push({ storageFilePath, content: Buffer.concat(chunks).toString('utf8') });
    },
  };
  const db = { insertInto: () => ({ values: (v: any) => ({ execute: async () => void rows.push(v) }) }) };
  const svc = new ImportAttachmentService(storage as any, db as any, { add: async () => undefined } as any);
  svc.runImportRefs = async (req) => runImportRefs(req); // the op's own function, in process
  return { svc, uploads, rows };
}

describe('ImportAttachmentService through the runner seam', () => {
  it("defaults to the converter child's `import-refs` and `import-attachments` ops, with the import's queue (else an import-class one)", async () => {
    const fresh = new ImportAttachmentService({} as any, {} as any, {} as any);
    expect(fresh.runImportAttachments).toBe(importAttachmentsRunner);
    expect(fresh.runImportRefs).toBe(importRefsRunner);
    const op = runImportOp as jest.Mock;
    const req = { html: '<p>x</p>', maxChars: 123 } as ImportAttachmentsRequest;
    const queue = { principal: 'user:u', waitMs: 1, batch: true } as any;
    await expect(importAttachmentsRunner(req, queue)).resolves.toEqual({ recorded: true });
    expect(op).toHaveBeenLastCalledWith('import-attachments', req, queue, { maxChars: 123 });
    await importAttachmentsRunner(req);
    expect(op.mock.calls[op.mock.calls.length - 1][2]).toMatchObject({ class: 'import' });
    const refs = { html: '<p>x</p>', pageRelativePath: 'p.html', filter: {} } as any;
    await importRefsRunner(refs, queue);
    expect(op).toHaveBeenLastCalledWith('import-refs', refs, queue);
  });

  it('sends the subset and the queue, applies the aliases to the whole map, runs every planned upload', async () => {
    const extractDir = path.join(FIXTURES, 'confluence-style');
    const attachmentCandidates = await buildAttachmentCandidates(extractDir);
    const html = readFileSync(path.join(extractDir, 'Page.html'), 'utf8');
    const pageAttachments = [
      { href: 'attachments/100/diagram.drawio', fileName: 'diagram.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
      { href: 'attachments/100/diagram.drawio.png', fileName: 'diagram.drawio.png', mimeType: 'image/png' },
      { href: 'attachments/200/201', fileName: 'song.mp3', mimeType: 'audio/mpeg' },
    ];
    const { svc, uploads, rows } = service();
    const seen: Array<{ req: ImportAttachmentsRequest; queue: unknown }> = [];
    svc.runImportAttachments = async (req, queue) => {
      seen.push({ req, queue });
      return runImportAttachments(req); // the op's own function, in process
    };
    const queue = { principal: 'user:user-1', waitMs: 1, batch: true } as any;
    const out = await svc.rewriteAttachments({
      html,
      pageRelativePath: 'Page.html',
      extractDir,
      pageId: 'page-1',
      fileTask: FILE_TASK,
      attachmentCandidates,
      pageAttachments,
      isConfluenceImport: true,
      conversions: queue,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].queue).toBe(queue);
    expect(seen[0].req.attachmentFolder).toBe('workspace-1/files');
    // only the entries the page can reach (the scratch .tmp and extra.txt are never referenced or listed)
    expect(seen[0].req.candidates.map(([k]) => k).sort()).toEqual([
      'attachments/100/diagram.drawio',
      'attachments/100/diagram.drawio.png',
      'attachments/100/notes.txt',
      'attachments/100/report.pdf',
      'attachments/200/201',
    ]);
    // the alias the pass added is in the archive's map for the next pages
    expect(attachmentCandidates.get('attachments/200/song.mp3')).toBe(attachmentCandidates.get('attachments/200/201'));
    // the diagram SVG is streamed and its row's size is the streamed length; every file upload ran
    const svg = uploads.find((u) => u.content !== undefined)!;
    expect(svg.content).toContain('content="');
    expect(rows.find((r) => r.fileName === 'diagram.drawio.svg').fileSize).toBe(Buffer.byteLength(svg.content!));
    expect(uploads).toHaveLength(seen[0].req.candidates.length - 1); // the PNG preview is part of the SVG
    expect(out.linkTargets).toEqual(expect.any(Array));

    // the next page finds the alias: the map's cached key filter learned it (a filter missing it would drop the entry)
    await svc.rewriteAttachments({
      html: '<p><audio src="attachments/200/song.mp3"></audio></p>',
      pageRelativePath: 'Next.html',
      extractDir,
      pageId: 'page-2',
      fileTask: FILE_TASK,
      attachmentCandidates,
      conversions: queue,
    });
    expect(seen[1].req.candidates).toEqual([['attachments/200/song.mp3', attachmentCandidates.get('attachments/200/201')]]);
  });

  it('a refusal from the pass plans nothing', async () => {
    const { svc, uploads } = service();
    svc.runImportAttachments = async () => {
      throw new Error('refused');
    };
    await expect(
      svc.processAttachments({
        html: '<img src="a.png">',
        pageRelativePath: 'p.html',
        extractDir: '/x',
        pageId: 'p',
        fileTask: FILE_TASK,
        attachmentCandidates: new Map([['a.png', '/x/a.png']]),
      }),
    ).rejects.toThrow('refused');
    expect(uploads).toEqual([]);
  });
});

describe('logImportAttachmentWarnings', () => {
  it('logs counts only, and nothing when there is nothing to say', () => {
    const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    logImportAttachmentWarnings(logger, { malformedPaths: 0, drawioUnreadable: 0, sizeUnreadable: 0 });
    expect(logger.warn).not.toHaveBeenCalled();
    logImportAttachmentWarnings(logger, { malformedPaths: 2, drawioUnreadable: 0, sizeUnreadable: 1 });
    expect(logger.warn).toHaveBeenCalledWith('Import attachments: malformedPaths=2 sizeUnreadable=1');
  });
});

describe('wiki-v2 issue 1055 a page\'s attachment ids are minted in slices', () => {
  it('a page with many attachments gives the event loop turns while its ids are minted', async () => {
    let turns = 0;
    let running = true;
    const tick = () => {
      if (!running) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const pageAttachments = Array.from({ length: 10_000 }, (_, i) => ({ href: `a/${i}`, fileName: `f${i}.png`, mimeType: 'image/png' }));
    const seen = { refs: -1, attachments: -1, ids: 0, unique: 0 };
    const stop = new Error('stop after the ids are sent');
    try {
      await expect(
        planImportAttachments(
          {
            html: '<p>x</p>',
            pageRelativePath: 'p.html',
            extractDir: '/nowhere',
            pageId: 'page-1',
            attachmentCandidates: new Map(),
            attachmentFolder: 'folder',
            pageAttachments,
          },
          {
            runImportRefs: async () => {
              seen.refs = turns;
              return { keys: [] };
            },
            runImportAttachments: async (req) => {
              seen.attachments = turns;
              seen.ids = req.attachmentIds.length;
              seen.unique = new Set(req.attachmentIds).size;
              throw stop;
            },
          },
        ),
      ).rejects.toBe(stop);
    } finally {
      running = false;
    }
    expect(seen.ids).toBe(20_000); // maxImportUploads(0 candidates, 10,000 page attachments)
    expect(seen.unique).toBe(20_000);
    // Nothing else between the two ops yields (no candidates, no link map): the turns are the minting's own pauses.
    expect(seen.attachments - seen.refs).toBeGreaterThanOrEqual(5);
  });
});
