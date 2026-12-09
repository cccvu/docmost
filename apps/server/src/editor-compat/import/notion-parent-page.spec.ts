import * as path from 'path';
import { Readable } from 'stream';
import { Logger } from '@nestjs/common';

/**
 * wiki-v2 issue 1053 (bug 1): a Notion page that has sub-pages imported EMPTY.
 *
 * A current Notion export names a page `A <32 hex id>.html` (or `.md`) and its sub-pages' folder `A/`, without the id.
 * The folder claims the page and moves its `pagesMap` key to `A.md` (upstream's tree key, kept), a path no file has,
 * so reading the body from that key would import the page with no content and no icon, and every link to its file
 * would stay a dead relative link. The page is read from the file it was claimed from (`NotionFolderIndex.sourceOf`),
 * its references resolve from that file's directory, and links to that file name the page.
 *
 * The whole `FileImportTaskService.processGenericImport` runs on the fixtures under `__fixtures__/notion-parent-page/`
 * with the same in-process converter and recording doubles as import-golden.spec.ts (see its header).
 */

// wiki-v2 issue 1035: the transaction here is a double, so the insert's bounding statement (SET LOCAL timeouts, the
// deadline's cancel) is too; it runs for real in import-deadline.pg.spec.ts (as in import-golden.spec.ts)
jest.mock('./import-deadline', () => ({
  ...jest.requireActual('./import-deadline'),
  boundImportInsert: async () => () => undefined,
}));
jest.mock('@sindresorhus/slugify', () => ({
  __esModule: true,
  default: (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, ''),
}));

// `p-limit` is ESM-only: a small concurrency limiter with the same contract.
jest.mock('p-limit', () => ({
  __esModule: true,
  default: (concurrency: number) => {
    let active = 0;
    const waiting: (() => void)[] = [];
    return async <T>(task: () => Promise<T>): Promise<T> => {
      if (active >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
      active++;
      try {
        return await task();
      } finally {
        active--;
        waiting.shift()?.();
      }
    };
  },
}));

// The converter child's own functions and op handlers, in process, structured-cloned as IPC does.
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  const { markdownToHtml } = jest.requireActual('@docmost/editor-ext');
  const { htmlToJson } = jest.requireActual('../../collaboration/collaboration.util');
  return {
    ...actual,
    batchConversion: () => ({ mockQueue: true }),
    untrustedMarkdownToHtml: async (md: string) => markdownToHtml(md),
    convertImportPage: async (content: string, format: string, _queue: unknown, page: unknown) => {
      const html = format === 'markdown' ? await markdownToHtml(content) : content;
      const { importPageFromJson } = jest.requireActual('./import-page');
      return structuredClone(importPageFromJson(htmlToJson(html), page));
    },
    runImportOp: async (op: string, payload: unknown, _queue: unknown, options: { maxChars?: number } = {}) => {
      const { IMPORT_PREPASS_OPS } = jest.requireActual('./import-prepass');
      const maxChars = Math.min(options.maxChars ?? actual.CONTENT_PARSE_LIMITS.maxChars, actual.CONTENT_PARSE_LIMITS.maxChars);
      const reply = await IMPORT_PREPASS_OPS[op]({ id: 1, op, payload: structuredClone(payload), maxChars });
      if (!reply.ok) throw new Error(`import op ${op} refused: ${JSON.stringify(reply)}`);
      return structuredClone(reply.result);
    },
  };
});

import { ImportService } from '../../integrations/import/services/import.service';
import { ImportAttachmentService } from '../../integrations/import/services/import-attachment.service';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';

const FIXTURES = path.join(__dirname, '__fixtures__', 'notion-parent-page');

jest.setTimeout(120_000); // a whole import per test, on a loaded runner

beforeAll(() => {
  Logger.overrideLogger(false);
});

/** One zip import of a fixture directory as a Notion export: the stored rows, backlinks and planned uploads. */
async function importNotion(fixture: string) {
  const extractDir = path.join(FIXTURES, fixture);
  const pageRows: any[] = [];
  const backlinkRows: any[] = [];
  const uploads: string[] = []; // archive paths of the files uploaded
  const storage = {
    async uploadStream(_storageFilePath: string, stream: Readable & { path?: string }) {
      if (typeof stream.path === 'string') uploads.push(path.relative(extractDir, stream.path).split(path.sep).join('/'));
      stream.destroy(); // recorded, never performed
    },
    delete: async () => undefined,
  };
  const insert = (table: string) => ({
    values: (v: any) => ({
      execute: async () => void (table === 'pages' && pageRows.push(v)),
    }),
  });
  const selectFrom = () => {
    const q: any = { select: () => q, selectAll: () => q, where: () => q, executeTakeFirst: async () => ({ slug: 'eng' }) };
    return q;
  };
  const db = {
    insertInto: insert,
    selectFrom,
    transaction: () => ({ execute: (cb: (trx: any) => Promise<any>) => cb({ insertInto: insert, selectFrom }) }),
  };
  const attachmentQueue = { add: async () => undefined };
  const attachmentService = new ImportAttachmentService(storage as any, db as any, attachmentQueue as any);
  const service = new FileImportTaskService(
    storage as any,
    new ImportService({} as any, {} as any, {} as any, {} as any, {} as any),
    { nextPagePosition: async () => 'a0' } as any,
    { insertBacklink: async (rows: any[]) => void backlinkRows.push(...rows) } as any,
    db as any,
    attachmentService,
    { get: () => ({ createForUser: async () => ({ cannot: () => false }) }) } as any,
    { emit: () => undefined } as any,
    { logBatchWithContext: () => undefined } as any,
    attachmentQueue as any,
  );
  await service.processGenericImport({
    extractDir,
    fileTask: { id: 'task-1', spaceId: 'space-1', workspaceId: 'workspace-1', creatorId: 'user-1', source: 'notion', filePath: 'unused' } as any,
  });
  const byTitle = (title: string) => {
    const rows = pageRows.filter((r) => r.title === title);
    expect(rows).toHaveLength(1);
    return rows[0];
  };
  return { pageRows, backlinkRows, uploads, byTitle };
}

/** The page ids a row's content mentions. */
function mentionedPageIds(content: unknown): string[] {
  const out: string[] = [];
  const walk = (n: any) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    if (n.type === 'mention' && n.attrs?.entityType === 'page') out.push(n.attrs.entityId);
    Object.values(n).forEach(walk);
  };
  walk(content);
  return out;
}

const hasBacklink = (rows: any[], source: any, target: any) =>
  rows.some((b) => b.sourcePageId === source.id && b.targetPageId === target.id);

describe('wiki-v2 issue 1053: a Notion page with sub-pages imports with its own content', () => {
  it('HTML export: `A <id>.html` + `A/B <id>.html` — A keeps its body and icon; B is its child', async () => {
    const { pageRows, byTitle } = await importNotion('html');
    const a = byTitle('A');
    const b = byTitle('B');
    expect(a.textContent).toContain('Parent body.');
    expect(a.icon).toBe('🌲');
    expect(b.parentPageId).toBe(a.id);
    expect(pageRows).toHaveLength(3); // A, B, Other: no placeholder for the claimed folder
  });

  it('HTML export: links to the parent’s original file name the page, with a backlink (from its child and from a sibling)', async () => {
    const { backlinkRows, byTitle } = await importNotion('html');
    const a = byTitle('A');
    const b = byTitle('B');
    const other = byTitle('Other');
    // link text = the title: a mention (upstream's rule); any other text: an internal link to the page
    expect(mentionedPageIds(b.content)).toEqual([a.id]);
    expect(JSON.stringify(other.content)).toContain(`"href":"/s/eng/p/a-${a.slugId}"`);
    expect(hasBacklink(backlinkRows, b, a)).toBe(true);
    expect(hasBacklink(backlinkRows, other, a)).toBe(true);
  });

  it('Markdown export: `A <id>.md` + `A/` — the same', async () => {
    const { backlinkRows, byTitle } = await importNotion('markdown');
    const a = byTitle('A');
    const b = byTitle('B');
    expect(a.textContent).toContain('Parent body.');
    expect(b.parentPageId).toBe(a.id);
    expect(mentionedPageIds(b.content)).toEqual([a.id]);
    expect(hasBacklink(backlinkRows, b, a)).toBe(true);
  });

  it('a root folder claiming a page from a top-level directory: its image resolves from the file’s own directory', async () => {
    // `Loose/` (at the root) claims `Top/Loose <id>.html` (upstream: a root folder matches pages in any top-level
    // directory); the page's `<img src="pic.png">` is `Top/pic.png`, not `pic.png` at the root.
    const { uploads, backlinkRows, byTitle } = await importNotion('root-claim');
    const loose = byTitle('Loose');
    const child = byTitle('Child');
    expect(loose.textContent).toContain('Loose body.');
    expect(uploads).toEqual(['Top/pic.png']);
    expect(JSON.stringify(loose.content)).toMatch(/"type":"image"[^}]*"src":"\/api\/files\//);
    expect(child.parentPageId).toBe(loose.id);
    expect(mentionedPageIds(child.content)).toEqual([loose.id]);
    expect(hasBacklink(backlinkRows, child, loose)).toBe(true);
  });
});
