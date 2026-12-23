import { promises as fs, existsSync } from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { Logger } from '@nestjs/common';

/**
 * wiki-v2 issue 1032: the honest-input golden corpus for the import pre-pass.
 *
 * WHY. The import pre-pass (cheerio passes over untrusted HTML: `ImportService.processHTML`'s normalize step,
 * `ImportAttachmentService.processAttachments`, `formatImportHtml`, the zip loop in
 * `FileImportTaskService.processGenericImport`) runs off the engine's main thread, bounded (#1032), and must produce
 * BYTE-IDENTICAL output for honest input to the main-thread code it replaced. These goldens were captured from that
 * code (`expected/*.json`); this spec compares the pipeline to them. Inputs are neutral, synthetic fixtures under
 * `__fixtures__/import-golden/`.
 *
 * WHAT IS COMPARED (per fixture; every id is normalized, see `IdNormalizer`):
 *   single/*.html|md     prepassHtml (what `processHTML` hands the converter) + the final ProseMirror JSON
 *                        (+ `markdownHtml` for Markdown, the worker's `markdown-to-html` result)
 *   format/              `formatImportHtml` alone, on hand-built link-target maps (with and without a space slug)
 *   confluence-style/    `processAttachments` with `pageAttachments` + `isConfluenceImport` (the EE caller's shape:
 *                        Draw.io pairs, alias names, unreferenced attachments appended), then `formatImportHtml`
 *   zip-generic/, zip-notion/, zip-notion-wrapped/
 *                        the whole `processGenericImport` run on fakes: the page tree (Notion folder to page matching,
 *                        parents, sibling order), the final rows, the backlinks, every planned upload, AND, per page,
 *                        the output of each stage (attachments, format, prepass HTML, JSON)
 *
 * RE-POINTED (#1032): each DOM stage runs in the converter child, as the `import-attachments` and `import-format`
 * ops. Every call into the pipeline sits behind one of the small `stage*` functions below, and the zip run's per-stage
 * recorders live in `installZipStageRecorders`: they record at what the loop calls, and the expected files are the
 * ones captured before #1032, unchanged. The files are split so a stage that stops being a separate call can be dropped
 * from `*.stages.json` while `*.final.json` (the tree, rows, backlinks, uploads) still pins the whole.
 *
 * WHAT IS PINNED DETERMINISTICALLY. `fs.readdir` order is platform dependent and the Notion folder matching depends on
 * `pagesMap` insertion order, so the run sorts `collectMarkdownAndHtmlFiles` (a call-through spy). That makes the
 * order-dependent cases reproducible: a plain folder claims the FIRST remaining same-named file in `pagesMap` order; a
 * claimed page moves to the end of that order (delete + set), which is why a plain `Notes/` folder skips the
 * `Notes 9f8e-7a6b` file a partial folder already claimed. The indexed folder matching (notion-folder-index.ts) must
 * keep exactly this.
 *
 * MOCKS (the same ones the goldens were captured with):
 *   - `@sindresorhus/slugify` and `p-limit` are ESM-only and jest does not transform them: replaced by a simple
 *     lower-case/hyphen slug and a small concurrency limiter (same contract).
 *   - the content-parse worker is not spawned: `parseUntrustedContent`/`untrustedMarkdownToHtml` run the SAME functions
 *     the worker runs (`markdownToHtml`, `htmlToJson`) in process, and `runImportOp` runs the child's own op handlers
 *     (`IMPORT_PREPASS_OPS`) in process, through a structured clone as IPC does; everything else of that module is the
 *     real one. import-golden.child.spec.ts runs golden pages through the REAL child process.
 *   - storage, db, queues, page service: recording doubles. Uploads are RECORDED, never performed.
 *
 * NOT COVERED: see the notes at the bottom of this file.
 *
 * Regenerate with `UPDATE_IMPORT_GOLDENS=1` (only when the output is MEANT to change, and say so in the PR).
 * Re-captured for wiki-v2 issue 1053, which fixes four upstream bugs the corpus pinned (a folder-claimed Notion page
 * imported empty, nested to-dos flattened, `#fragment` links never resolved, a Confluence-style page's extra
 * attachments appended after `</html>`). Their fixed behaviour is also asserted readably near the end of this file.
 * Run from docmost/apps/server: `pnpm exec jest --config ../../../scripts/ci/docmost-server-jest.config.cjs
 *   src/editor-compat/import/import-golden.spec.ts` (the CI invocation, TMPDIR per job, is in ci.yml).
 */

// wiki-v2 issue 1035: the transaction here is a double, so the insert's bounding statement (SET LOCAL timeouts, the
// deadline's cancel) is too; it runs for real in import-deadline.pg.spec.ts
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

// `p-limit` is ESM-only too: a small concurrency limiter with the same contract (`limit(task)` runs at most N at once).
jest.mock('p-limit', () => ({
  __esModule: true,
  default: (concurrency: number) => {
    let active = 0;
    const waiting: (() => void)[] = [];
    const next = () => {
      active--;
      waiting.shift()?.();
    };
    return async <T>(task: () => Promise<T>): Promise<T> => {
      if (active >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
      active++;
      try {
        return await task();
      } finally {
        next();
      }
    };
  },
}));

// Names starting with `mock` may be read from a jest.mock factory (at call time).
const mockConverterInputs: string[] = [];
let mockOnConvert: ((html: string, json: unknown) => void) | null = null;
const mockImportOps: Array<{ op: string; queue: unknown }> = [];
// wiki-v2 #1051: each converted page's Yjs state, in conversion order (the rows must carry exactly these bytes)
const mockConvertedYdocs: Buffer[] = [];
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  const { markdownToHtml } = jest.requireActual('@docmost/editor-ext');
  const { htmlToJson } = jest.requireActual('../../collaboration/collaboration.util');
  return {
    ...actual,
    batchConversion: () => ({ mockQueue: true }),
    untrustedMarkdownToHtml: async (md: string) => markdownToHtml(md),
    parseUntrustedContent: async (content: string, format: string) => {
      const html = format === 'markdown' ? await markdownToHtml(content) : content;
      mockConverterInputs.push(html);
      const json = htmlToJson(html);
      mockOnConvert?.(html, json);
      return json;
    },
    // wiki-v2 issue 1032: an imported page's conversion with its stored forms (title, text, Yjs state) built as the
    // child builds them (import-page.ts), the reply structured-cloned as IPC does.
    convertImportPage: async (content: string, format: string, _queue: unknown, page: unknown) => {
      const html = format === 'markdown' ? await markdownToHtml(content) : content;
      mockConverterInputs.push(html);
      const json = htmlToJson(html);
      mockOnConvert?.(html, json);
      const { importPageFromJson } = jest.requireActual('./import-page');
      const reply = structuredClone(importPageFromJson(json, page));
      mockConvertedYdocs.push(Buffer.from(reply.ydoc));
      return reply;
    },
    // wiki-v2 issue 1032: the import pre-pass ops, as the converter child dispatches them (the op table's own
    // handlers, `IMPORT_PREPASS_OPS`), in process, with the payload and the result structured-cloned as IPC does.
    // `import-golden.child.spec.ts` runs the same pages through the REAL child process.
    runImportOp: async (op: string, payload: unknown, queue: unknown, options: { maxChars?: number } = {}) => {
      mockImportOps.push({ op, queue });
      const { IMPORT_PREPASS_OPS } = jest.requireActual('./import-prepass');
      const maxChars = Math.min(options.maxChars ?? actual.CONTENT_PARSE_LIMITS.maxChars, actual.CONTENT_PARSE_LIMITS.maxChars);
      const reply = await IMPORT_PREPASS_OPS[op]({ id: 1, op, payload: structuredClone(payload), maxChars });
      if (!reply.ok) throw new Error(`import op ${op} refused: ${JSON.stringify(reply)}`);
      return structuredClone(reply.result);
    },
  };
});

import { load } from 'cheerio';
import { ImportService } from '../../integrations/import/services/import.service';
import { ImportAttachmentService } from '../../integrations/import/services/import-attachment.service';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import * as importFormatter from '../../integrations/import/utils/import-formatter';
import * as importUtils from '../../integrations/import/utils/import.utils';
import * as importPageLevelsModule from './import-page-levels';
import { htmlToJson } from '../../collaboration/collaboration.util';
import { untrustedMarkdownToHtml } from '../content-parse/content-parse.service';
import { loadImportHtml } from './bounded-html';
import { linkTargetsOf } from './import-refs';

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const EXPECTED = path.join(FIXTURES, 'expected');
const UPDATE = process.env.UPDATE_IMPORT_GOLDENS === '1';

// ───────────────────────────── stage functions (re-point these) ─────────────────────────────

type LinkMeta = { id: string; title: string; slugId: string };
type PlannedUpload = {
  abs: string | null; // the file to upload; null when the bytes are generated (a Draw.io SVG)
  storageFilePath: string;
  attachmentId: string;
  fileNameWithExt: string;
  ext: string;
  fileSize: number;
  mimeType: string;
  generatedContent?: string;
};
type PageAttachmentInfo = { href: string; fileName: string; mimeType: string };

/** Markdown to HTML, as the content-parse worker's `markdown-to-html` op (the first step of `processMarkdown`). */
async function stageMarkdown(markdown: string): Promise<string> {
  return untrustedMarkdownToHtml(markdown, undefined, { maxChars: 1 << 30 });
}

/**
 * The single-file import's pre-pass: the HTML `ImportService.processHTML` hands to the converter (the `import-format`
 * op: bounded load + `normalizeImportHtml` + `$.html()`), captured at the converter's input.
 */
async function stageSinglePrepass(html: string): Promise<string> {
  const before = mockConverterInputs.length;
  const ops = mockImportOps.length;
  await newImportService().processHTML(html);
  expect(mockImportOps.slice(ops).map((o) => o.op)).toEqual(['import-format']); // through the child op, once
  return mockConverterInputs[before];
}

/** The converter: HTML to ProseMirror JSON (`htmlToJson`, what the worker's `parse` op returns). */
async function stageToJson(html: string): Promise<any> {
  return htmlToJson(html);
}

/**
 * The attachment pass (`ImportAttachmentService.rewriteAttachments`: the page's candidate subset, the DOM pass of
 * `editor-compat/import/attachment-rewrite.ts` through the service's runner seam, then the uploads it planned) against
 * recording doubles: the rewritten HTML and the uploads the doubles recorded. Its `linkTargets` must be what the
 * format stage's link rewrite reads from that HTML.
 */
async function stageZipAttachments(opts: {
  html: string;
  pageRelativePath: string;
  extractDir: string;
  pageId: string;
  attachmentCandidates: Map<string, string>;
  pageAttachments?: PageAttachmentInfo[];
  isConfluenceImport?: boolean;
  doubles: ImportDoubles;
}): Promise<{ html: string; uploads: PlannedUpload[] }> {
  const { doubles, ...rest } = opts;
  doubles.beginPage();
  const { html, linkTargets } = await doubles.attachmentService.rewriteAttachments({ ...rest, fileTask: FILE_TASK as any });
  expect(linkTargets).toEqual([]); // no page map given, no link targets
  return { html, uploads: doubles.endPage(rest.extractDir) };
}

/** `formatImportHtml`: page icon, `normalizeImportHtml`, internal links to mentions; and the backlinks it found. */
async function stageZipFormat(opts: {
  html: string;
  currentFilePath: string;
  filePathToPageMetaMap: Map<string, LinkMeta>;
  sourcePageId: string;
  spaceSlug?: string;
}): Promise<{ html: string; backlinks: any[]; pageIcon?: string }> {
  return importFormatter.formatImportHtml({
    ...opts,
    creatorId: FILE_TASK.creatorId,
    workspaceId: FILE_TASK.workspaceId,
  });
}

/**
 * The whole zip import on doubles. Call-through spies record each stage per page, in the order the loop runs them:
 * the attachment pass (`rewriteAttachments`, whose DOM pass is the `import-attachments` op), the formatting (the
 * `import-format` op, recorded at the formatter it runs), then the converter (`parseUntrustedContent`, whose input is
 * the pre-passed HTML).
 */
type ZipPageStages = {
  pageId: string;
  filePath: string; // the page's tree key (`pagesMap`'s; runZipImport sets it after the run)
  sourcePath?: string; // wiki-v2 #1053: the archive file the page was read from (what the passes resolve from)
  inputHtml: string; // the page content the loop hands to processAttachments
  attachments: { html: string; uploads: PlannedUpload[] };
  format: { html: string; backlinks: any[]; pageIcon?: string };
  prepassHtml: string;
  json: any;
};
function installZipStageRecorders(
  importService: ImportService,
  attachmentService: ImportAttachmentService,
  doubles: ImportDoubles,
  extractDir: string,
): { stages: Map<string, ZipPageStages>; restore: () => void } {
  const stages = new Map<string, ZipPageStages>();
  let current: ZipPageStages | null = null;
  const spies: jest.SpyInstance[] = [];

  const realAttachments = attachmentService.rewriteAttachments.bind(attachmentService);
  spies.push(
    jest.spyOn(attachmentService, 'rewriteAttachments').mockImplementation(async (opts: any) => {
      current = {
        pageId: opts.pageId,
        filePath: opts.pageRelativePath,
        inputHtml: opts.html,
        attachments: null as any,
        format: null as any,
        prepassHtml: null as any,
        json: null,
      };
      stages.set(opts.pageId, current);
      doubles.beginPage();
      const out = await realAttachments(opts);
      expect(opts.conversions).toEqual({ mockQueue: true }); // the import's own turn
      // every link of the rewritten page that names a page of the import is a link target
      const pageTargets = linkTargetsOf(loadImportHtml(out.html), opts.pageRelativePath).filter((t) => opts.linkTargetMap.has(t));
      expect(out.linkTargets).toEqual(expect.arrayContaining(pageTargets));
      current.attachments = { html: out.html, uploads: doubles.endPage(extractDir) };
      return out;
    }),
  );
  const realFormat = importFormatter.formatImportHtml;
  spies.push(
    jest.spyOn(importFormatter, 'formatImportHtml').mockImplementation(async (opts: any) => {
      const out = await realFormat(opts);
      current!.format = { html: out.html, backlinks: out.backlinks, pageIcon: out.pageIcon };
      return out;
    }),
  );
  // The page's one conversion to JSON: its input is the pre-passed HTML (the loop converts nothing else to JSON).
  mockOnConvert = (html, json) => {
    expect(current!.prepassHtml).toBeNull();
    current!.prepassHtml = html;
    current!.json = json;
  };
  return {
    stages,
    restore: () => {
      mockOnConvert = null;
      spies.forEach((s) => s.mockRestore());
    },
  };
}

// ───────────────────────────── doubles ─────────────────────────────

const FILE_TASK = {
  id: 'task-1',
  spaceId: 'space-1',
  workspaceId: 'workspace-1',
  creatorId: 'user-1',
  source: 'generic',
  filePath: 'unused',
};

type ImportDoubles = ReturnType<typeof makeDoubles>;

function makeDoubles() {
  // Everything the services write, recorded. A page's uploads are bracketed by beginPage/endPage.
  let uploadsRaw: { storageFilePath: string; abs: string | null; generatedContent?: string }[] = [];
  let attachmentRows: any[] = [];
  const pageRows: any[] = [];
  const backlinkRows: any[] = [];
  const events: any[] = [];
  const queued: any[] = [];

  const storage = {
    async uploadStream(storageFilePath: string, stream: Readable & { path?: string }) {
      if (typeof stream.path === 'string') {
        uploadsRaw.push({ storageFilePath, abs: stream.path });
        stream.destroy(); // recorded, never performed
      } else {
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(Buffer.from(c));
        uploadsRaw.push({ storageFilePath, abs: null, generatedContent: Buffer.concat(chunks).toString('utf8') });
      }
    },
    delete: async () => undefined,
  };
  const insert = (table: string) => ({
    values(v: any) {
      return {
        async execute() {
          if (table === 'attachments') attachmentRows.push(v);
          else if (table === 'pages') pageRows.push(v);
        },
      };
    },
  });
  const db = {
    insertInto: insert,
    selectFrom() {
      const q: any = {
        select: () => q,
        selectAll: () => q,
        where: () => q,
        executeTakeFirst: async () => ({ slug: 'eng' }),
      };
      return q;
    },
    // wiki-v2 #1051: the transaction reads the importer back (the in-transaction re-check) through the same double
    transaction: () => ({ execute: (cb: (trx: any) => Promise<any>) => cb({ insertInto: insert, selectFrom: db.selectFrom }) }),
  };
  const attachmentQueue = { add: async (...args: any[]) => void queued.push(args[1]) };
  const attachmentService = new ImportAttachmentService(storage as any, db as any, attachmentQueue as any);

  return {
    storage,
    db,
    attachmentQueue,
    attachmentService,
    pageRows,
    backlinkRows,
    events,
    queued,
    beginPage() {
      uploadsRaw = [];
      attachmentRows = [];
    },
    endPage(extractDir: string): PlannedUpload[] {
      const out = uploadsRaw.map((u) => {
        const row = attachmentRows.find((r) => r.filePath === u.storageFilePath);
        return {
          abs: u.abs === null ? null : path.relative(extractDir, u.abs).split(path.sep).join('/'),
          storageFilePath: u.storageFilePath,
          attachmentId: row?.id ?? null,
          fileNameWithExt: row?.fileName ?? null,
          ext: row?.fileExt ?? null,
          fileSize: row?.fileSize ?? null,
          mimeType: row?.mimeType ?? null,
          ...(u.generatedContent !== undefined ? { generatedContent: u.generatedContent } : {}),
        };
      });
      return out;
    },
  };
}

function newImportService(): ImportService {
  return new ImportService({} as any, {} as any, {} as any, {} as any, {} as any);
}

// ───────────────────────────── id normalization ─────────────────────────────

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * v7 ids (attachments, mentions, pages), the editor's unique ids (v4) and the pages' 10-character slug ids are random.
 * Page ids and slug ids are fixed per run, by sorted file path (`page-N`, `slug-N`); every other uuid is numbered by its
 * FIRST APPEARANCE within the normalizer (`id-N`), so one normalizer per page keeps a page's goldens independent of
 * the others'. A fixed order of use per page makes the numbering deterministic.
 */
class IdNormalizer {
  private readonly seen = new Map<string, string>();
  private readonly unique = new Map<string, string>();
  constructor(
    private readonly fixedUuids: Map<string, string>,
    private readonly slugIds: Map<string, string>,
  ) {}
  text(input: string): string {
    let s = input;
    for (const [slug, label] of this.slugIds) {
      s = s.replace(new RegExp(`(?<![A-Za-z0-9])${slug}(?![A-Za-z0-9])`, 'g'), label);
    }
    return s.replace(UUID_RE, (m) => {
      const key = m.toLowerCase();
      const fixed = this.fixedUuids.get(key);
      if (fixed) return fixed;
      let id = this.seen.get(key);
      if (!id) {
        id = `id-${this.seen.size + 1}`;
        this.seen.set(key, id);
      }
      return id;
    });
  }
  value<T>(v: T): T {
    const out = JSON.parse(this.text(JSON.stringify(v ?? null)));
    this.uniqueIds(out);
    return out;
  }
  /** The editor's UniqueID extension gives each heading/paragraph a random 12-letter id: number them (`uid-N`). */
  private uniqueIds(node: any): void {
    if (Array.isArray(node)) return node.forEach((n) => this.uniqueIds(n));
    if (!node || typeof node !== 'object') return;
    const id = node.attrs?.id;
    if (typeof id === 'string' && /^[a-z]{12}$/.test(id)) {
      let label = this.unique.get(id);
      if (!label) {
        label = `uid-${this.unique.size + 1}`;
        this.unique.set(id, label);
      }
      node.attrs.id = label;
    }
    for (const key of Object.keys(node)) this.uniqueIds(node[key]);
  }
}

function plainNormalizer(): IdNormalizer {
  return new IdNormalizer(new Map(), new Map());
}

// ───────────────────────────── golden files ─────────────────────────────

async function expectGolden(name: string, actual: unknown): Promise<void> {
  const file = path.join(EXPECTED, `${name}.json`);
  const serialized = JSON.stringify(actual) + '\n'; // compact: one line per golden file
  if (UPDATE) {
    await fs.mkdir(EXPECTED, { recursive: true });
    await fs.writeFile(file, serialized);
    return;
  }
  if (!existsSync(file)) {
    throw new Error(`missing golden ${file}: capture it from the pre-refactor code with UPDATE_IMPORT_GOLDENS=1`);
  }
  expect(JSON.parse(serialized)).toEqual(JSON.parse(await fs.readFile(file, 'utf8')));
}

const readFixture = (...segments: string[]) => fs.readFile(path.join(FIXTURES, ...segments), 'utf8');

beforeAll(() => {
  Logger.overrideLogger(false); // the import services log (and warn on malformed URIs) by design
});

// ───────────────────────────── single-file imports ─────────────────────────────

describe('import golden: single-file imports (processHTML pre-pass, converter)', () => {
  const htmlFixtures = ['plain.html', 'notion.html', 'xwiki.html', 'tables.html', 'embeds.html', 'attribute-escapes.html'];
  it.each(htmlFixtures)('%s', async (file) => {
    const html = await readFixture('single', file);
    const prepassHtml = await stageSinglePrepass(html);
    const json = await stageToJson(prepassHtml);
    const n = plainNormalizer();
    await expectGolden(`single-${file.replace(/\./g, '-')}`, { prepassHtml: n.text(prepassHtml), json: n.value(json) });
  });

  it('attribute-escapes.html keeps < and > escaped inside attribute values', async () => {
    const html = await readFixture('single', 'attribute-escapes.html');
    const prepassHtml = await stageSinglePrepass(html);
    expect(prepassHtml).toContain('title="a &lt; b &gt; c"');
    expect(prepassHtml).toContain('alt="x &lt; y &gt; z"');
    expect(prepassHtml).toContain('title="p &lt; q &gt; r"');
    expect(prepassHtml).not.toMatch(/="[^"]*[<>][^"]*"/);
  });

  it('markdown.md (markdown to HTML, then the same pre-pass)', async () => {
    const md = await readFixture('single', 'markdown.md');
    const markdownHtml = await stageMarkdown(md);
    const prepassHtml = await stageSinglePrepass(markdownHtml);
    const json = await stageToJson(prepassHtml);
    const n = plainNormalizer();
    await expectGolden('single-markdown-md', {
      markdownHtml: n.text(markdownHtml),
      prepassHtml: n.text(prepassHtml),
      json: n.value(json),
    });
  });
});

// ───────────────────────────── formatImportHtml on hand-built link targets ─────────────────────────────

describe('import golden: internal links (formatImportHtml)', () => {
  const meta = (id: string, title: string, slugId: string): LinkMeta => ({ id, title, slugId });
  const MAP = new Map<string, LinkMeta>([
    ['docs/Target One.html', meta('11111111-0000-4000-8000-000000000001', 'Target One', 'Aa1111Aa11')],
    ['docs/sub/Target Two.md', meta('11111111-0000-4000-8000-000000000002', 'Target Two ', 'Bb2222Bb22')],
    ['Top.md', meta('11111111-0000-4000-8000-000000000003', 'Top', 'Cc3333Cc33')],
    ['docs/Current.html', meta('11111111-0000-4000-8000-000000000004', 'Current', 'Dd4444Dd44')],
    [
      'docs/Long Title.md',
      meta('11111111-0000-4000-8000-000000000005', 'A very long page title '.repeat(5).trim(), 'Ee5555Ee55'),
    ],
  ]);

  it.each([
    ['with a space slug', 'eng' as string | undefined],
    ['without a space slug', undefined],
  ])('%s', async (_label, spaceSlug) => {
    const html = await readFixture('format', 'internal-links.html');
    const out = await stageZipFormat({
      html,
      currentFilePath: 'docs/Current.html',
      filePathToPageMetaMap: MAP,
      sourcePageId: '11111111-0000-4000-8000-000000000004',
      spaceSlug,
    });
    const n = new IdNormalizer(
      new Map(
        [...MAP.values()].map((m, i) => [m.id.toLowerCase(), `page-${i + 1}`] as [string, string]),
      ),
      new Map([...MAP.values()].map((m, i) => [m.slugId, `slug-${i + 1}`] as [string, string])),
    );
    await expectGolden(`format-internal-links-${spaceSlug ? 'space' : 'nospace'}`, n.value(out));
  });
});

// ───────────────────────────── Confluence-style attachments (pageAttachments, Draw.io) ─────────────────────────────

describe('import golden: attachments with page metadata (Confluence-style caller)', () => {
  it('processAttachments + formatImportHtml', async () => {
    const extractDir = path.join(FIXTURES, 'confluence-style');
    const doubles = makeDoubles();
    const attachmentCandidates = await importUtils.buildAttachmentCandidates(extractDir);
    const html = await readFixture('confluence-style', 'Page.html');
    const pageAttachments: PageAttachmentInfo[] = [
      { href: 'attachments/100/diagram.drawio', fileName: 'diagram.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
      { href: 'attachments/100/diagram.drawio.png', fileName: 'diagram.drawio.png', mimeType: 'image/png' },
      { href: 'attachments/100/report.pdf', fileName: 'report.pdf', mimeType: 'application/pdf' },
      { href: 'attachments/100/notes.txt', fileName: 'notes.txt', mimeType: 'text/plain' },
      { href: 'attachments/100/extra.txt', fileName: 'extra.txt', mimeType: 'text/plain' },
      { href: 'attachments/100/~drawio~scratch.tmp', fileName: '~drawio~scratch.tmp', mimeType: 'application/octet-stream' },
      { href: 'attachments/200/201', fileName: 'song.mp3', mimeType: 'audio/mpeg' },
    ];
    const attachments = await stageZipAttachments({
      html,
      pageRelativePath: 'Page.html',
      extractDir,
      pageId: '22222222-0000-4000-8000-000000000001',
      attachmentCandidates,
      pageAttachments,
      isConfluenceImport: true,
      doubles,
    });
    const format = await stageZipFormat({
      html: attachments.html,
      currentFilePath: 'Page.html',
      filePathToPageMetaMap: new Map(),
      sourcePageId: '22222222-0000-4000-8000-000000000001',
    });
    const n = plainNormalizer();
    const normalizedAttachments = {
      html: n.text(attachments.html),
      uploads: sortUploads(n.value(attachments.uploads)),
    };
    await expectGolden('confluence-style', {
      attachments: normalizedAttachments,
      format: n.value(format),
      // the alias loop writes into the caller's candidate map
      candidateKeysAfter: [...attachmentCandidates.keys()].sort(),
    });
  });
});

function sortUploads(uploads: PlannedUpload[]): PlannedUpload[] {
  const key = (u: PlannedUpload) => `${u.abs ?? ''}\u0000${u.fileNameWithExt}\u0000${u.storageFilePath}`;
  return [...uploads].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

// ───────────────────────────── zip imports (processGenericImport on doubles) ─────────────────────────────

async function runZipImport(fixtureDir: string, source: 'generic' | 'notion') {
  const extractDir = path.join(FIXTURES, fixtureDir);
  const doubles = makeDoubles();
  const importService = newImportService();
  const attachmentService = doubles.attachmentService;
  const recorders = installZipStageRecorders(importService, attachmentService, doubles, extractDir);
  // readdir order is platform dependent; the matching below depends on it (see the header comment)
  const realCollect = importUtils.collectMarkdownAndHtmlFiles;
  const collectSpy = jest
    .spyOn(importUtils, 'collectMarkdownAndHtmlFiles')
    .mockImplementation(async (dir: string) => (await realCollect(dir)).sort());
  // wiki-v2 #1053: the passes get a folder-claimed Notion page's FILE path; the goldens keep labelling each page by its
  // tree key, read from the map the loop levels (a call-through spy)
  const treeKeys = new Map<string, string>();
  const realLevels = importPageLevelsModule.importPageLevels as (...args: any[]) => any;
  const levelsSpy = jest.spyOn(importPageLevelsModule, 'importPageLevels').mockImplementation(((pagesMap: Map<string, any>, ...rest: any[]) => {
    for (const [key, page] of pagesMap) treeKeys.set(page.id, key);
    return realLevels(pagesMap, ...rest);
  }) as any);
  const backlinkRows: any[] = [];
  const events: any[] = [];
  const taskService = new FileImportTaskService(
    doubles.storage as any,
    importService,
    { nextPagePosition: async () => 'a0' } as any,
    { insertBacklink: async (rows: any[]) => void backlinkRows.push(...rows) } as any,
    doubles.db as any,
    attachmentService,
    // wiki-v2 #1051: the importer's space decision (re-checked before and inside the insert transaction): allowed
    { get: () => ({ createForUser: async () => ({ cannot: () => false }) }) } as any,
    { emit: (name: string, payload: any) => void events.push({ name, payload }) } as any,
    { logBatchWithContext: () => undefined } as any,
    doubles.attachmentQueue as any,
  );
  mockConvertedYdocs.length = 0;
  try {
    await taskService.processGenericImport({ extractDir, fileTask: { ...FILE_TASK, source } as any });
    // wiki-v2 #1051: the pages go through the spill (a temporary file) between conversion and insert; every row carries
    // EXACTLY the Yjs bytes its conversion produced, in the same (level) order. (`hasYdoc` below stays the golden's pin:
    // the bytes carry a random client id, so they cannot be part of the stored golden.)
    const rows = doubles.pageRows as any[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toHaveLength(mockConvertedYdocs.length);
    rows.forEach((r, i) => {
      expect(Buffer.isBuffer(r.ydoc)).toBe(true);
      expect(Buffer.compare(r.ydoc, mockConvertedYdocs[i])).toBe(0);
    });
  } finally {
    collectSpy.mockRestore();
    levelsSpy.mockRestore();
    recorders.restore();
  }
  for (const st of recorders.stages.values()) {
    st.sourcePath = st.filePath; // recorded from the attachment pass's `pageRelativePath`
    st.filePath = treeKeys.get(st.pageId)!;
  }
  return { extractDir, doubles, stages: recorders.stages, backlinkRows, events };
}

async function captureZip(name: string, fixtureDir: string, source: 'generic' | 'notion') {
  const { extractDir, doubles, stages, backlinkRows, events } = await runZipImport(fixtureDir, source);
  const rows = doubles.pageRows as any[];
  const byId = new Map<string, ZipPageStages>(stages);
  // every row has its stages (the loop ran each page through them)
  expect(rows.length).toBe(stages.size);

  const sorted = [...rows].sort((a, b) => {
    const fa = byId.get(a.id)!.filePath;
    const fb = byId.get(b.id)!.filePath;
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });
  const fixedUuids = new Map<string, string>();
  const slugIds = new Map<string, string>();
  sorted.forEach((r, i) => {
    fixedUuids.set(r.id.toLowerCase(), `page-${i + 1}`);
    slugIds.set(r.slugId, `slug-${i + 1}`);
  });
  const pageLabel = (id: string | null) => (id ? fixedUuids.get(id.toLowerCase())! : null);

  // sibling order: by position (byte order, the database's collation C), the page's own list order on ties
  const siblingIndex = new Map<string, number>();
  const groups = new Map<string | null, any[]>();
  for (const r of rows) groups.set(r.parentPageId, [...(groups.get(r.parentPageId) ?? []), r]);
  for (const g of groups.values()) {
    g.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
    g.forEach((r, i) => siblingIndex.set(r.id, i));
  }

  const finalPages: any[] = [];
  const stagePages: any[] = [];
  for (const r of sorted) {
    const st = byId.get(r.id)!;
    const n = new IdNormalizer(fixedUuids, slugIds); // one per page: ids numbered by first appearance in this page
    const attachments = { html: n.text(st.attachments.html), uploads: sortUploads(n.value(st.attachments.uploads)) };
    const format = n.value(st.format);
    const prepassHtml = n.text(st.prepassHtml);
    const json = n.value(st.json);
    stagePages.push({
      filePath: st.filePath,
      // wiki-v2 #1053: a folder-claimed Notion page's file, which the passes resolve its links from (absent otherwise)
      sourcePath: st.sourcePath !== st.filePath ? st.sourcePath : undefined,
      page: pageLabel(r.id),
      inputHtml: n.text(st.inputHtml),
      attachments,
      format,
      prepassHtml,
      json,
    });
    finalPages.push({
      page: pageLabel(r.id),
      filePath: st.filePath,
      hasFileOnDisk: existsSync(path.join(extractDir, st.sourcePath!)), // wiki-v2 #1053: the file it was read from
      parent: pageLabel(r.parentPageId),
      siblingIndex: siblingIndex.get(r.id),
      title: r.title,
      icon: r.icon,
      textContent: n.text(r.textContent),
      hasYdoc: Buffer.isBuffer(r.ydoc) && r.ydoc.length > 0,
      content: n.value(r.content),
      spaceId: r.spaceId,
      workspaceId: r.workspaceId,
    });
  }

  // uploads over the whole import, in a fixed order; backlinks as the repo received them (post-filter)
  const allUploads = sorted.flatMap((r) => {
    const n = new IdNormalizer(fixedUuids, slugIds);
    n.text(byId.get(r.id)!.attachments.html);
    return sortUploads(n.value(byId.get(r.id)!.attachments.uploads)).map((u) => ({ page: pageLabel(r.id), ...u }));
  });
  const backlinks = backlinkRows
    .map((b) => ({ source: pageLabel(b.sourcePageId), target: pageLabel(b.targetPageId), workspaceId: b.workspaceId }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  await expectGolden(`${name}.final`, {
    pages: finalPages,
    backlinks,
    uploads: allUploads,
    events: events.map((e) => ({ name: e.name, pageCount: e.payload.pageIds.length })),
    queuedForIndexing: doubles.queued.length,
  });
  await expectGolden(`${name}.stages`, stagePages);
}

describe('import golden: zip imports', () => {
  it('generic zip: tree, attachments, internal links, markdown and html pages', async () => {
    await captureZip('zip-generic', 'zip-generic', 'generic');
  });

  it('notion zip: duplicate-name folders claim their pages in the pinned order', async () => {
    await captureZip('zip-notion', 'zip-notion', 'notion');
  });

  it('notion zip with a single container folder (the folder is skipped)', async () => {
    await captureZip('zip-notion-wrapped', 'zip-notion-wrapped', 'notion');
  });

  it('notion tree shape: the cases the folder matching must keep (readable assertions, beside the golden)', async () => {
    const { stages, doubles } = await runZipImport('zip-notion', 'notion');
    const pathOf = new Map([...stages.values()].map((s) => [s.pageId, s.filePath]));
    const rows = doubles.pageRows as any[];
    const tree = rows
      .map((r) => `${pathOf.get(r.id)} <- ${r.parentPageId ? pathOf.get(r.parentPageId) : '(root)'}`)
      .sort();
    expect(tree).toEqual(
      [
        // a partial id that matches no file: a placeholder page, children kept
        'Ghost 0000-1111.md <- (root)',
        'Ghost 0000-1111/Ghost Child 33333333333333333333333333333333.html <- Ghost 0000-1111.md',
        // a folder with no page file: a placeholder page
        'Loose.md <- (root)',
        'Loose/Loose Child 44444444444444444444444444444444.html <- Loose.md',
        // the partial folder claims the file whose id is 9f8e....7a6b (moved to the END of pagesMap order) ...
        'Notes 9f8e-7a6b.md <- (root)',
        'Notes 9f8e-7a6b/Deep 8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d.html <- Notes 9f8e-7a6b.md',
        // ... so the plain folder claims the remaining file (1a2b....3c4d), never the already-claimed one
        'Notes.md <- (root)',
        'Notes/Plain Child 9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e.html <- Notes.md',
        'Project Alpha.md <- (root)',
        'Project Alpha/Journal e1e1-2f2f.md <- Project Alpha.md',
        'Project Alpha/Journal e1e1-2f2f/Entry 6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b6b.html <- Project Alpha/Journal e1e1-2f2f.md',
        'Project Alpha/Journal.md <- Project Alpha.md',
        'Project Alpha/Journal/Entry Two 7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c.html <- Project Alpha/Journal.md',
        // another directory: never claimed by a root folder named Notes
        'Project Alpha/Notes 77770000000000000000000000008888.html <- Project Alpha.md',
        'Project Alpha/Task One.md <- Project Alpha.md',
        'Project Alpha/Task One/Subtask 5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a.html <- Project Alpha/Task One.md',
        // two same-named files and ONE plain folder: it claims the first in pagesMap (sorted) order; the other stays
        'Reports 0000aaaa0000aaaa0000aaaa0000aaaa.html <- (root)'.replace('0000aaaa0000aaaa0000aaaa0000aaaa.html', 'ffffbbbbffffbbbbffffbbbbffffbbbb.html'),
        'Reports.md <- (root)',
        'Reports/Quarter 1010101010101010101010101010101a.html <- Reports.md',
        'Standalone Rich Page 0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a.html <- (root)',
      ].sort(),
    );
  });
});

// ───────────────────────────── wiki-v2 issue 1053 (readable assertions, beside the goldens) ─────────────────────────────

describe('import golden: the issue 1053 fixes (readable assertions, beside the goldens)', () => {
  const nodesOf = (node: any, out: any[] = []): any[] => {
    if (node && typeof node === 'object') {
      if (typeof node.type === 'string') out.push(node);
      for (const v of Object.values(node)) nodesOf(v, out);
    }
    return out;
  };
  const textOf = (node: any) => nodesOf(node).filter((n) => n.type === 'text').map((n) => n.text).join('');
  const rowsByKey = async (fixture: string, source: 'generic' | 'notion') => {
    const { stages, doubles } = await runZipImport(fixture, source);
    const keyOf = new Map([...stages.values()].map((s) => [s.pageId, s.filePath]));
    return new Map((doubles.pageRows as any[]).map((r) => [keyOf.get(r.id)!, r]));
  };

  it('a folder-claimed Notion page keeps its body and icon, and links to its file reach it', async () => {
    const rows = await rowsByKey('zip-notion', 'notion');
    const alpha = rows.get('Project Alpha.md')!;
    expect(alpha.textContent).toContain('Container page.');
    expect(alpha.icon).toBe('📁');
    for (const key of [
      'Notes.md',
      'Notes 9f8e-7a6b.md',
      'Project Alpha/Journal.md',
      'Project Alpha/Journal e1e1-2f2f.md',
      'Project Alpha/Task One.md',
      'Reports.md',
    ]) {
      expect(rows.get(key)!.textContent.trim()).not.toBe('');
    }
    // Task One links to `../Project Alpha <id>.html`, the claimed page's own file
    const mentions = nodesOf(rows.get('Project Alpha/Task One.md')!.content).filter((n) => n.type === 'mention');
    expect(mentions.map((m) => m.attrs.entityId)).toContain(alpha.id);
  });

  it('nested Notion to-dos stay nested, each with its own checked state', async () => {
    const json = await stageToJson(await stageSinglePrepass(await readFixture('single', 'notion.html')));
    const open = nodesOf(json).find((n) => n.type === 'taskItem' && textOf(n.content[0]) === 'Open task')!;
    expect(open.attrs.checked).toBe(false); // its checked child no longer marks it
    const nested = open.content.find((n: any) => n.type === 'taskList');
    expect(nested.content.map((i: any) => [textOf(i), i.attrs.checked])).toEqual([
      ['Nested finished child', true],
      ['Nested open child', false],
    ]);
  });

  it('a cross-page #fragment points at the id the target heading gets, as a mention and as a link', async () => {
    const rows = await rowsByKey('zip-generic', 'generic');
    const section = nodesOf(rows.get('Guide.md')!.content).find(
      (n) => n.type === 'heading' && textOf(n) === 'Section',
    )!;
    expect(section.attrs.id).toBe('anchor-section');
    const home = nodesOf(rows.get('Home.md')!.content);
    const mention = home.find((n) => n.type === 'mention' && n.attrs.anchorId);
    expect(mention.attrs.anchorId).toBe(section.attrs.id);
    const link = home.flatMap((n) => n.marks ?? []).find((m: any) => m.type === 'link' && m.attrs.href.includes('#'));
    expect(link.attrs.href).toMatch(new RegExp(`/p/[^/#]+#${section.attrs.id}$`));
    expect(link.attrs.internal).toBe(true);
  });
});

// ───────────────────────────── NOT COVERED ─────────────────────────────
//
//  - The 2 EE importers (docx, pdf, Confluence) are not in this tree: only the SHAPE of the Confluence caller is
//    exercised, through `processAttachments({ pageAttachments, isConfluenceImport })`.
//  - Worker behaviour: the real conversion worker (deadline, caps, budgets) has its own specs; here the converter is
//    the same `markdownToHtml`/`htmlToJson` in process.
//  - Unusual and over-cap input (that is the bounds corpus); the `"` in a URL embedded by string building is
//    omitted on purpose: #1032 escapes `data-src`, so its output differs and it is not an honest golden.
//  - The goldens were captured with whole-file `fs.readFile` + `image-dimensions`; the attachment pass reads at
//    most 1 MiB of each image (image-head.ts). The golden pins the WIDTHS (including the JPEG whose SOF marker sits
//    past 128 KB of APP segments), not how they were read; attachment-rewrite.spec.ts pins the bounded read.
//  - Page `position` strings are jittered (`fractional-indexing-jittered`): only the sibling ORDER is pinned.
//  - `ydoc` bytes carry a random client id: only their presence is pinned. Dates are not part of these rows.
//  - The `fileTasks` status, BullMQ and the transaction are doubles.
//  - Real uploads and `uploadWithRetry`'s retry timing (an upload failure is not simulated).
