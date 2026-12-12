/**
 * wiki-v2 issue 1032 — main-thread latency harness for imports of large or unusual input.
 *
 * WHAT. The engine's real import entry points — `ImportService.importPage` (single .html/.md file: upload read,
 * `processMarkdown`/`processHTML`, the page's title, text and Yjs state from the child's `to-json`) and
 * `FileImportTaskService.processGenericImport` (the zip pipeline: pre-flight, the `import-metadata` op, Notion folder
 * matching, page levels, then per page the `import-refs`, `import-attachments`, `import-format` and `to-json` child
 * ops, the uploads, the rows and the backlinks) — run against recording doubles
 * for storage, the database and the queues, with the REAL converter child process (content-parse.child.ts, through
 * ts-node from `src`, under the same launcher and limits as production). A corpus of inputs at the import limits runs
 * CONCURRENTLY (two zip pipelines and four single-file imports at a time) while a stall monitor
 * (main-thread-stall.testkit.ts) and `monitorEventLoopDelay` sample the engine's main thread.
 *
 * WHAT IS ASSERTED, per case: the outcome (completed, 422 `content_too_complex`, or a worded failed task), and that
 * the main thread's largest stall seen while the case was in flight, × 2.5 (production Graviton is ~2–2.5× slower
 * than a laptop), stays under 1 s. A stall is an event-loop gap minus ALL the time the thread waited in the run queue
 * for a CPU (wiki-v2 #1119), whoever held the CPU: another process, a CPU quota, or the engine's own converter child
 * and threads (one child converts at a time, content-parse.child-process.spec.ts). The child shares the CPU at the
 * engine's priority on purpose: below it, an honest import near its conversion deadline is killed under contention
 * (wiki-v2 #1119). Hypervisor steal is still charged. The raw wall-clock delay (`monitorEventLoopDelay`) is reported
 * beside it and must stay under RAW_WALL_BACKSTOP_MS (1 s), which bounds what the subtraction discounts. Linux only:
 * elsewhere the cases are skipped, saying why. Each case's figure is an UPPER bound for that case: it is sampled for the case's whole run, so it also sees the other cases' slices (one long slice fails every
 * case in flight with it; the report's "gaps" lines say whose it was). Overall: the engine keeps converting afterwards
 * (the same process, no exit), and the main heap's peak stays bounded. The detector itself must flag a 450 ms CPU
 * hold and a 450 ms blocking wait.
 *
 * RUN. Default: a representative subset (each kind of input once, ~1 min). `IMPORT_LATENCY_FULL=1` adds the heaviest
 * cases (a Notion export at the 10,000-page cap, and one of 49,998 archive entries — just under the extractor's
 * 50,000-entry cap — refused at the page cap (wiki-v2 issue 1035), the 1,000,001st
 * backlink pair, the flat 100k to-do list, a 4 MiB Markdown file, one tag with 700,000 attributes, a 16 MiB metadata
 * file; ~6 min). Inputs are built, and archives written to
 * disk, before the measurement starts.
 * `IMPORT_LATENCY_REPORT=1` prints the per-case table; `IMPORT_LATENCY_ONLY=<regex>` runs only the cases it names. From docmost/apps/server:
 *   pnpm exec jest --config ../../../scripts/ci/docmost-server-jest.config.cjs src/editor-compat/import/import-main-thread-latency.spec.ts
 *
 * The import breaker (import-class child exits from 3 distinct principals per 10 min, then those principals are fenced:
 * imports 429 for the exit cooldown, wiki-v2 issue 1094) is raised for this run, before the converter module loads, so
 * every case reaches the converter: several cases here, each its own
 * principal, end the child on purpose (deadline, heap). The breaker itself is pinned in content-parse.child-process.spec.ts.
 */
process.env.CONTENT_PARSE_IMPORT_BREAKER_PRINCIPALS = '50';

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

// `p-limit` is ESM-only (jest does not transform it): the same contract, at most N tasks at once.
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

import { promises as fs, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { monitorEventLoopDelay } from 'perf_hooks';
import type { Readable } from 'stream';
import { HttpException, Logger } from '@nestjs/common';
import {
  closeContentParser,
  CONTENT_PARSE_LIMITS,
  convertOnBehalfOf,
  parseUntrustedContent,
} from '../content-parse/content-parse.service';
import { ImportTaskFailure } from '../content-parse/import-limits';
import { ImportService } from '../../integrations/import/services/import.service';
import { ImportAttachmentService } from '../../integrations/import/services/import-attachment.service';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { ImportBacklinkSet, MAX_IMPORT_BACKLINKS } from './import-format-engine';
import { MAX_IMPORT_PAGES } from './import-bounds';
import {
  describeGap,
  RAW_WALL_BACKSTOP_MS,
  readThreadSchedstat,
  STALL_MEASURABLE,
  STALL_SKIP_REASON,
  startStallMonitor,
  type StallReport,
} from './main-thread-stall.testkit';

jest.setTimeout(600_000);

const FULL = process.env.IMPORT_LATENCY_FULL === '1';
const REPORT = process.env.IMPORT_LATENCY_REPORT === '1' || FULL;
const GRAVITON_FACTOR = 2.5;
const SLICE_BUDGET_MS = 1_000;
const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const PIXEL_PNG = readFileSync(path.join(FIXTURES, 'zip-generic', 'assets', 'pixel.png'));

// ───────────────────────────── the corpus ─────────────────────────────

type Expect = 'completed' | 'too_complex' | 'failed_task' | 'stopped';
type Kind = 'single' | 'zip' | 'main';

interface Case {
  name: string;
  kind: Kind;
  /** The outcomes accepted (several when the child may answer either way, e.g. a deadline or a heap exit). */
  expect: Expect[];
  /** For `failed_task`: the stored message must match. */
  message?: RegExp;
  full?: boolean;
  /** single: the file; zip: the archive's files; main: a main-thread step. */
  file?: () => { name: string; content: string };
  zip?: () => Promise<{ files: Record<string, string | Buffer>; source: 'generic' | 'notion'; dir?: string; stopAtTransaction?: boolean }>;
  main?: () => Promise<void>;
}

const hex32 = (i: number) => i.toString(16).padStart(32, '0');

function nestedColumns(depth: number): string {
  let html = '<p>x</p>';
  for (let d = 0; d < depth; d++) {
    html = `<div class="column-list"><div class="column">${html}</div><div class="column"><p>y</p></div></div>`;
  }
  return html;
}

function nestedTables(depth: number): string {
  let html = 'x';
  for (let d = 0; d < depth; d++) {
    html =
      `<table><colgroup>${'<col width="50">'.repeat(10)}</colgroup><tr>` +
      `${'<td colwidth="40">c</td>'.repeat(9)}<td>${html}</td></tr></table>`;
  }
  return html;
}

const TODO_UNIT =
  '<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">t</span>';

/** About 4 MiB of paragraphs, within the tag cap and the converter's node cap (honest content at the size limit). */
function densePage(): string {
  const para = `<p>${'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor inci'.slice(0, 80)}</p>`;
  return `<h1>Dense</h1>${para.repeat(48_000)}`;
}

/**
 * A Notion export of `n` pages, each with a same-named folder holding one child page (matching only): `2n` pages and
 * `3n` archive entries. Within the 10,000-page cap (wiki-v2 issue 1035) the tree is built and the run is stopped where
 * the pages' conversion begins; past it the import fails while the tree is built.
 */
function notionFolders(n: number): Case {
  const overCap = 2 * n > MAX_IMPORT_PAGES;
  return {
    name: `zip: Notion export, ${n.toLocaleString('en-US')} folders + ${(2 * n).toLocaleString('en-US')} pages (${
      overCap ? 'refused at the page cap during the tree build' : "tree build; stopped where the pages' conversion begins"
    })`,
    kind: 'zip',
    expect: overCap ? ['failed_task'] : ['stopped'],
    ...(overCap ? { message: /more than 10,000 pages/ } : {}),
    full: true,
    zip: async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < n; i++) {
        files[`P${i} ${hex32(i)}.html`] = '<p>x</p>';
        files[`P${i}/C ${hex32(i + 10_000_000)}.html`] = '<p>c</p>';
      }
      return { source: 'notion', files, stopAtTransaction: true };
    },
  };
}

const CASES: Case[] = [
  // honest controls, in the same concurrent run
  {
    name: 'honest single notion.html',
    kind: 'single',
    expect: ['completed'],
    file: () => ({ name: 'notion.html', content: readFileSync(path.join(FIXTURES, 'single', 'notion.html'), 'utf8') }),
  },
  {
    name: 'honest single markdown.md',
    kind: 'single',
    expect: ['completed'],
    file: () => ({ name: 'markdown.md', content: readFileSync(path.join(FIXTURES, 'single', 'markdown.md'), 'utf8') }),
  },
  { name: 'honest zip-generic', kind: 'zip', expect: ['completed'], zip: async () => ({ files: {}, source: 'generic', dir: path.join(FIXTURES, 'zip-generic') }) },
  { name: 'honest zip-notion', kind: 'zip', expect: ['completed'], zip: async () => ({ files: {}, source: 'notion', dir: path.join(FIXTURES, 'zip-notion') }) },

  // the parser's own costs (F1, F2)
  { name: 'nested <div> ×190k (950 KB)', kind: 'single', expect: ['too_complex'], file: () => ({ name: 'divs.html', content: '<div>'.repeat(190_000) }) },
  {
    name: 'formatting reconstruction b=p=2000',
    kind: 'single',
    expect: ['too_complex'],
    file: () => {
      let html = '<p>';
      for (let i = 0; i < 2000; i++) html += `<b data-i="${i}">`;
      return { name: 'reconstruct.html', content: html + '<p>x'.repeat(2000) };
    },
  },
  {
    name: '<figure> + 199,990 <br>',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    file: () => ({ name: 'figure.html', content: `<figure>${'<br>'.repeat(199_990)}</figure>` }),
  },
  {
    name: 'adoption agency <b><div> + 99k children + </b>',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    file: () => ({ name: 'adoption.html', content: `<b><div>${'<span>x</span>'.repeat(99_000)}</b>` }),
  },
  // the Notion and table passes (F3, F4, nested tables)
  {
    name: 'Notion to-dos nested, 20 KB',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    file: () => ({ name: 'todos-nested.html', content: TODO_UNIT.repeat(Math.floor(20_000 / TODO_UNIT.length)) }),
  },
  {
    name: 'Notion to-dos flat ×100k',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    full: true,
    file: () => ({ name: 'todos-flat.html', content: `<ul class="to-do-list">${'<li>t'.repeat(100_000)}</ul>` }),
  },
  { name: 'Notion columns 64 deep', kind: 'single', expect: ['completed', 'too_complex'], file: () => ({ name: 'columns.html', content: nestedColumns(64) }) },
  { name: 'nested tables 64 deep', kind: 'single', expect: ['completed', 'too_complex'], file: () => ({ name: 'tables.html', content: nestedTables(64) }) },
  // embeds (F9 the regex, the data-src re-expansion)
  {
    name: 'YouTube URL of 1 MiB',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    file: () => ({ name: 'yt.html', content: `<p><a href="https://www.youtube.com/watch?v=${'a'.repeat(1 << 20)} b">v</a></p>` }),
  },
  {
    name: 'data-src entity re-expansion (3.5 MB of escaped markup)',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    file: () => ({
      name: 'datasrc.html',
      content: `<p><a href="https://www.youtube.com/watch?v=x&quot;&gt;${'&lt;div&gt;'.repeat(320_000)}">v</a></p>`,
    }),
  },
  // size at the limit (honest shape)
  { name: 'dense page ~4 MiB (96k nodes)', kind: 'single', expect: ['completed', 'too_complex'], file: () => ({ name: 'dense.html', content: densePage() }) },
  {
    name: 'dense Markdown ~4 MiB',
    kind: 'single',
    expect: ['completed', 'too_complex'],
    full: true,
    file: () => ({ name: 'dense.md', content: `# Dense\n\n${`${'word '.repeat(16)}\n\n`.repeat(48_000)}` }),
  },
  // zip-only: attachments, folders, paths (F5, wiki-v2 issue 1033, the Notion folder matching)
  {
    name: 'zip: 10k images in one <p> (+1 real image)',
    kind: 'zip',
    expect: ['failed_task'],
    message: /more than 5,000 attachments on one page/,
    zip: async () => ({
      source: 'generic',
      files: { 'Gallery.html': `<p>${'<img src="pixel.png" width="1"> '.repeat(10_000)}</p>`, 'pixel.png': PIXEL_PNG, 'Intro.html': '<h1>Intro</h1><p>ok</p>' },
    }),
  },
  {
    name: 'zip: 5,000 images in one <p> (the cap; +1 real image)',
    kind: 'zip',
    expect: ['completed'],
    zip: async () => ({
      source: 'generic',
      files: { 'Gallery.html': `<p>${'<img src="pixel.png" width="1"> '.repeat(5_000)}</p>`, 'pixel.png': PIXEL_PNG },
    }),
  },
  {
    name: 'zip: 5,001 attachment refs on one page',
    kind: 'zip',
    expect: ['failed_task'],
    message: /more than 5,000 attachments on one page/,
    zip: async () => ({ source: 'generic', files: { 'Refs.html': `<p>${'<img src="pixel.png">'.repeat(5_001)}</p>`, 'pixel.png': PIXEL_PNG } }),
  },
  {
    name: 'zip: path 65 segments deep',
    kind: 'zip',
    expect: ['failed_task'],
    message: /nested more than 64 levels deep/,
    zip: async () => ({ source: 'generic', files: { [`${'d/'.repeat(64)}deep.html`]: '<p>x</p>', 'Top.html': '<p>t</p>' } }),
  },
  {
    name: 'zip: Notion columns 64 deep (kills the page, fails the task)',
    kind: 'zip',
    expect: ['completed', 'failed_task'],
    zip: async () => ({ source: 'notion', files: { [`Cols ${hex32(1)}.html`]: nestedColumns(64), [`Fine ${hex32(2)}.html`]: '<p>fine</p>' } }),
  },
  // wiki-v2 issue 1035: 5,000 × (a page, its folder, the folder's child) = 10,000 pages, the page cap
  notionFolders(5_000),
  // 16,666 × 3 = 49,998 archive entries, just under the extractor's 50,000-entry cap: refused at the page cap
  notionFolders(16_666),
  // reads that run in the converter child, never the engine's main thread (#1032): a page's references, the metadata
  {
    name: 'zip: <svg> + 500k nested <g> (the old reference read’s foreign-content model)',
    kind: 'zip',
    expect: ['failed_task'],
    message: /too large or complex/,
    zip: async () => ({ source: 'generic', files: { 'Frames.html': `<svg>${'<g>'.repeat(500_000)}${'</x>'.repeat(500_000)}`, 'Ok.html': '<p>ok</p>' } }),
  },
  {
    name: 'zip: one tag with 700,000 attributes',
    kind: 'zip',
    expect: ['failed_task'],
    message: /too large or complex/,
    full: true,
    zip: async () => {
      const parts = ['<a'];
      for (let i = 0; i < 700_000; i++) parts.push(` ${i.toString(36)}`);
      return { source: 'generic', files: { 'Attrs.html': `${parts.join('')}>x</a>`, 'Ok.html': '<p>ok</p>' } };
    },
  },
  {
    name: 'zip: Docmost export with a 16 MiB metadata file (5.6M empty entries)',
    kind: 'zip',
    expect: ['completed'],
    full: true,
    zip: async () => ({
      source: 'generic',
      files: {
        'Home.md': '# Home',
        'docmost-metadata.json': `{"source":"docmost","pages":[${'{},'.repeat((16 * 1024 * 1024) / 3 - 20)}{}]}`,
      },
    }),
  },
  {
    name: 'backlinks: 1,000 × 1,000 pairs, then the 1,000,001st',
    kind: 'main',
    expect: ['failed_task'],
    message: /more than 1,000,000 links between pages/,
    full: true,
    main: async () => {
      const ids = Array.from({ length: 1_001 }, (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`);
      const set = new ImportBacklinkSet(ids);
      for (let s = 0; s < 1_000; s++) {
        const page = [];
        for (let t = 0; t < 1_000; t++) page.push({ sourcePageId: ids[s], targetPageId: ids[t], workspaceId: 'w' });
        set.add(page);
        await new Promise((r) => setImmediate(r)); // the zip loop awaits between pages
      }
      expect(set.size).toBe(MAX_IMPORT_BACKLINKS);
      set.add([{ sourcePageId: ids[1_000], targetPageId: ids[0], workspaceId: 'w' }]); // throws the worded failure
    },
  },
];

const ONLY = process.env.IMPORT_LATENCY_ONLY ? new RegExp(process.env.IMPORT_LATENCY_ONLY) : null;
const ACTIVE = CASES.filter((c) => (ONLY ? ONLY.test(c.name) : FULL || !c.full));

// ───────────────────────────── doubles ─────────────────────────────

function makeDoubles(stopAtTransaction = false) {
  const counts = { uploads: 0, pages: 0, attachments: 0, backlinks: 0, stopped: false };
  const storage = {
    async uploadStream(_p: string, stream: Readable & { path?: string }) {
      counts.uploads++;
      if (typeof stream.path === 'string') stream.destroy();
      else for await (const _c of stream) void _c; // a generated file: drain it
    },
    delete: async () => undefined,
  };
  const insert = (table: string) => ({
    values(v: unknown) {
      return {
        async execute() {
          if (table === 'attachments') counts.attachments += Array.isArray(v) ? v.length : 1;
          else if (table === 'pages') counts.pages++;
        },
      };
    },
  });
  // `spaces` (the zip's space slug) answers a row; `pages` (the single-file position) answers none: a first page
  const selectFrom = (table: string) => {
    const chain: any = {};
    for (const m of ['select', 'selectAll', 'where', 'orderBy', 'limit']) chain[m] = () => chain;
    // wiki-v2 #1051: `users` (the importer's re-check) answers an active user
    chain.executeTakeFirst = async () =>
      table === 'spaces' ? { slug: 'eng' } : table === 'users' ? { id: 'u', deactivatedAt: null, deletedAt: null } : undefined;
    return chain;
  };
  const db = {
    insertInto: insert,
    selectFrom,
    transaction: () => ({
      // wiki-v2 #1051: the transaction holds only the inserts (and reads the importer back for its re-check)
      execute: async (cb: (trx: unknown) => Promise<unknown>) => cb({ insertInto: insert, selectFrom }),
    }),
  };
  const attachmentQueue = { add: async () => undefined };
  // wiki-v2 #1051: a tree-build-only case stops where the pages' conversion begins (the spill is made right before the
  // first page is converted into it)
  const stopAtSpill = stopAtTransaction
    ? async (): Promise<never> => {
        counts.stopped = true;
        throw new HarnessStop();
      }
    : null;
  return { counts, storage, db, attachmentQueue, stopAtSpill };
}

class HarnessStop extends Error {}

function newImportService(db: unknown = makeDoubles().db) {
  const pageRepo = { insertPage: async (p: { slugId: string }) => ({ id: 'page-id', slugId: p.slugId }) };
  return new ImportService(pageRepo as any, {} as any, db as any, {} as any, {} as any);
}

// ───────────────────────────── running one case ─────────────────────────────

interface Result {
  outcome: Expect | 'other';
  detail: string;
  /** Raw wall-clock: the largest event-loop delay. */
  maxDelayMs: number;
  stall: StallReport;
  wallMs: number;
}

const withGaps = (head: string, s: StallReport) => [`${head}; gaps over 100 ms:`, ...s.gaps.map((g) => `  ${describeGap(g)}`)].join('\n');

function stallVerdict(s: StallReport): string {
  if (s.maxStallMs * GRAVITON_FACTOR < SLICE_BUDGET_MS) return 'within budget';
  return withGaps(`max stall ${s.maxStallMs.toFixed(0)} ms × ${GRAVITON_FACTOR} ≥ ${SLICE_BUDGET_MS} ms`, s);
}

function rawVerdict(maxDelayMs: number, s: StallReport): string {
  if (maxDelayMs < RAW_WALL_BACKSTOP_MS) return 'within backstop';
  return withGaps(`max raw loop delay ${maxDelayMs.toFixed(0)} ms ≥ ${RAW_WALL_BACKSTOP_MS} ms`, s);
}

function classify(err: unknown): { outcome: Expect | 'other'; detail: string } {
  if (err instanceof HarnessStop) return { outcome: 'stopped', detail: 'reached the page spill' };
  if (err instanceof ImportTaskFailure) return { outcome: 'failed_task', detail: err.message };
  if (err instanceof HttpException) {
    const body = err.getResponse() as { code?: string; message?: string };
    if (err.getStatus() === 422 && body?.code === 'content_too_complex') return { outcome: 'too_complex', detail: `422 ${body.message}` };
    return { outcome: 'other', detail: `${err.getStatus()} ${JSON.stringify(body)}` };
  }
  return { outcome: 'other', detail: String((err as Error)?.stack ?? err) };
}

async function runSingle(c: Case, principal: string): Promise<string> {
  const { name, content } = preparedFiles.get(c)!;
  const buffer = Buffer.from(content);
  const file = { filename: name, toBuffer: async () => buffer, file: { truncated: false } };
  // A client retries a 503 engine_busy (the converter is shared, one conversion at a time, an 8 s wait), as the SPA's
  // user would: at most 5 times, 1 s apart. The retries are reported.
  for (let attempt = 0; ; attempt++) {
    try {
      const page = await convertOnBehalfOf(principal, () =>
        newImportService().importPage(Promise.resolve(file as any), 'u', 'space-1', 'workspace-1'),
      );
      return `page ${page ? 'created' : 'none'} (${buffer.length.toLocaleString('en-US')} B${attempt ? `, after ${attempt} busy retries` : ''})`;
    } catch (err) {
      if (!(err instanceof HttpException && err.getStatus() === 503) || attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

const tmpRoots: string[] = [];

type PreparedZip = { dir: string; source: 'generic' | 'notion'; stopAtTransaction?: boolean };
/** Inputs are built (and archives written to disk) before the measurement starts: only the engine's work is timed. */
const preparedZips = new Map<Case, PreparedZip>();
const preparedFiles = new Map<Case, { name: string; content: string }>();

async function prepareZip(c: Case): Promise<PreparedZip> {
  const spec = await c.zip!();
  if (spec.dir) return { dir: spec.dir, source: spec.source, stopAtTransaction: spec.stopAtTransaction };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'import-latency-'));
  tmpRoots.push(dir);
  const entries = Object.entries(spec.files);
  const dirs = new Set(entries.map(([rel]) => path.dirname(path.join(dir, rel))));
  for (const d of dirs) await fs.mkdir(d, { recursive: true });
  for (let k = 0; k < entries.length; k += 256) {
    await Promise.all(entries.slice(k, k + 256).map(([rel, data]) => fs.writeFile(path.join(dir, rel), data)));
  }
  return { dir, source: spec.source, stopAtTransaction: spec.stopAtTransaction };
}

async function prepare(c: Case): Promise<void> {
  if (c.kind === 'zip' && !preparedZips.has(c)) preparedZips.set(c, await prepareZip(c));
  if (c.kind === 'single' && !preparedFiles.has(c)) preparedFiles.set(c, c.file!());
}

async function runZip(c: Case, creatorId: string): Promise<string> {
  const spec = preparedZips.get(c)!;
  const dir = spec.dir;
  const d = makeDoubles(spec.stopAtTransaction);
  const importService = newImportService(d.db);
  const attachments = new ImportAttachmentService(d.storage as any, d.db as any, d.attachmentQueue as any);
  const task = new FileImportTaskService(
    d.storage as any,
    importService,
    { nextPagePosition: async () => 'a0' } as any,
    { insertBacklink: async (rows: unknown[]) => void (d.counts.backlinks += rows.length) } as any,
    d.db as any,
    attachments,
    // wiki-v2 #1051: the importer's space decision (re-checked before and inside the insert transaction): allowed
    { get: () => ({ createForUser: async () => ({ cannot: () => false }) }) } as any,
    { emit: () => undefined } as any,
    { logBatchWithContext: () => undefined } as any,
    d.attachmentQueue as any,
  );
  if (d.stopAtSpill) task.importPageSpill = d.stopAtSpill;
  const fileTask = { id: `task-${creatorId}`, spaceId: 'space-1', workspaceId: 'workspace-1', creatorId, source: spec.source, filePath: 'unused' };
  try {
    await task.processGenericImport({ extractDir: dir, fileTask: fileTask as any });
  } catch (err) {
    // the import words every error as a failed task; the spill double records that it stopped there (wiki-v2 #1051)
    if (d.counts.stopped) throw new HarnessStop();
    throw err;
  }
  return `${d.counts.pages} pages, ${d.counts.uploads} uploads, ${d.counts.backlinks} backlinks`;
}

/** The cases in flight, noted on the overall run's long gaps (for the report: which slice was whose). */
const inFlight = new Set<string>();
let recent = '';
const inFlightNote = () => `in flight: ${[...inFlight].join('; ')} (last finished: ${recent})`;

async function runCase(c: Case, i: number): Promise<Result> {
  inFlight.add(c.name);
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const stalls = startStallMonitor();
  const started = performance.now();
  let outcome: Result['outcome'];
  let detail: string;
  const principal = `lat-${i}`;
  try {
    if (c.kind === 'single') detail = await runSingle(c, `user:${principal}`);
    else if (c.kind === 'zip') detail = await runZip(c, principal);
    else {
      await c.main!();
      detail = 'returned';
    }
    outcome = 'completed';
  } catch (err) {
    ({ outcome, detail } = classify(err));
  }
  const wallMs = performance.now() - started;
  // let the histogram's timer fire once more: a slice that ended this case is recorded only when the next tick runs
  await new Promise((r) => setTimeout(r, 30));
  h.disable();
  const stall = stalls.stop();
  inFlight.delete(c.name);
  recent = c.name;
  return { outcome, detail, maxDelayMs: h.max / 1e6, stall, wallMs };
}

// ───────────────────────────── the concurrent run ─────────────────────────────

const results = new Map<string, Result>();
const logs: string[] = [];
let overall = { maxDelayMs: 0, p99DelayMs: 0, heapBefore: 0, heapPeak: 0, heapAfter: 0, rssPeak: 0, wallMs: 0 };
let overallStall: StallReport = { maxStallMs: 0, gaps: [] };

const describeStalls = STALL_MEASURABLE ? describe : describe.skip;
if (!STALL_MEASURABLE) console.info(STALL_SKIP_REASON);

beforeAll(async () => {
  if (!STALL_MEASURABLE) return;
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      logs.push(String(args[0]));
      if (process.env.IMPORT_LATENCY_DEBUG === '1' && level === 'error') process.stdout.write(`${args.map((a) => (a as Error)?.stack ?? String(a)).join(' | ')}\n`);
    });
  }
  // The child and its spare loaded, and the lazily required modules of both sides warm (ts-jest compiles on first
  // require, on this thread): one honest single-file import and one honest zip first, outside the measurement.
  for (const [n, warm] of [CASES[0], CASES[1], CASES[2], CASES[3]].entries()) {
    await prepare(warm);
    const r = await runCase(warm, 1_000 + n);
    expect(`${warm.name}: ${r.outcome}`).toBe(`${warm.name}: completed`);
  }
  expect(CONTENT_PARSE_LIMITS.importBreakerPrincipals).toBe(50); // set before the module loaded (see the header)

  for (const c of ACTIVE) await prepare(c);

  const heapBefore = process.memoryUsage().heapUsed;
  let heapPeak = heapBefore;
  let rssPeak = process.memoryUsage().rss;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    heapPeak = Math.max(heapPeak, m.heapUsed);
    rssPeak = Math.max(rssPeak, m.rss);
  }, 50);
  const all = monitorEventLoopDelay({ resolution: 10 });
  all.enable();
  const overallStalls = startStallMonitor({ note: inFlightNote });
  const started = performance.now();

  // Two zip pipelines and four single-file imports at a time; main-thread steps run beside them.
  const lane = (queue: Array<[Case, number]>, width: number) =>
    Promise.all(
      Array.from({ length: width }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const [c, i] = next;
          results.set(c.name, await runCase(c, i));
        }
      }),
    );
  const indexed = ACTIVE.map((c, i) => [c, i] as [Case, number]);
  await Promise.all([
    lane(indexed.filter(([c]) => c.kind === 'zip'), 2),
    lane(indexed.filter(([c]) => c.kind === 'single'), 4),
    lane(indexed.filter(([c]) => c.kind === 'main'), 1),
  ]);

  overall.wallMs = performance.now() - started;
  all.disable();
  overallStall = overallStalls.stop();
  clearInterval(sampler);
  overall = { ...overall, maxDelayMs: all.max / 1e6, p99DelayMs: all.percentile(99) / 1e6, heapBefore, heapPeak, rssPeak, heapAfter: process.memoryUsage().heapUsed };

  if (REPORT) {
    const mb = (b: number) => `${Math.round(b / 1048576)} MB`;
    const rows = ACTIVE.map((c) => {
      const r = results.get(c.name)!;
      return `| ${c.name} | ${r.outcome}: ${r.detail.slice(0, 110)} | ${r.maxDelayMs.toFixed(0)} | ${r.stall.maxStallMs.toFixed(0)} | ${(r.stall.maxStallMs * GRAVITON_FACTOR).toFixed(0)} | ${(r.wallMs / 1000).toFixed(1)} s |`;
    });
    const exits = logs.filter((l) => l.startsWith('CONVERTER_CHILD_EXIT'));
    process.stdout.write(
      [
        `\nimport main-thread latency (node ${process.version}, ${process.platform}/${process.arch}, ${FULL ? 'full' : 'default'} corpus)`,
        '| case | outcome | max loop delay ms (raw wall) | max stall ms | stall ×2.5 | wall |',
        '|---|---|---|---|---|---|',
        ...rows,
        `overall: loop delay (raw wall) max ${overall.maxDelayMs.toFixed(0)} ms, p99 ${overall.p99DelayMs.toFixed(0)} ms; ` +
          `stall max ${overallStall.maxStallMs.toFixed(0)} ms; wall ${(overall.wallMs / 1000).toFixed(1)} s; ` +
          `heap ${mb(heapBefore)} → peak ${mb(heapPeak)} → ${mb(overall.heapAfter)}; rss peak ${mb(rssPeak)}`,
        `gaps over 100 ms: ${overallStall.gaps.length}`,
        ...overallStall.gaps.map((g) => `  ${describeGap(g)}`),
        `child exits: ${exits.length}`,
        ...exits.map((l) => `  ${l}`),
        '',
      ].join('\n'),
    );
  }
});

afterAll(async () => {
  await closeContentParser();
  await Promise.all(tmpRoots.map((d) => fs.rm(d, { recursive: true, force: true })));
  jest.restoreAllMocks();
});

describeStalls('wiki-v2 issue 1032: imports of large or unusual input never hold the engine’s main thread', () => {
  it.each(ACTIVE.map((c) => [c.name, c] as const))('%s: the expected outcome, and max stall × 2.5 < 1 s', (_name, c) => {
    const r = results.get(c.name)!;
    expect((c.expect as string[]).includes(r.outcome) ? 'as expected' : `${r.outcome}: ${r.detail}`).toBe('as expected');
    if (c.message) expect(r.detail).toMatch(c.message);
    expect(stallVerdict(r.stall)).toBe('within budget');
    expect(rawVerdict(r.maxDelayMs, r.stall)).toBe('within backstop');
  });

  it('over the whole run: max stall × 2.5 < 1 s, and the main heap stays bounded', () => {
    expect(stallVerdict(overallStall)).toBe('within budget');
    expect(rawVerdict(overall.maxDelayMs, overallStall)).toBe('within backstop');
    expect(overall.heapPeak - overall.heapBefore).toBeLessThan(768 * 1024 * 1024);
  });

  it('the engine is still converting afterwards (same process, a fresh conversion succeeds)', async () => {
    const pid = process.pid;
    await expect(parseUntrustedContent('<p>after</p>', 'html', { principal: 'user:after', waitMs: 60_000 })).resolves.toMatchObject({ type: 'doc' });
    expect(process.pid).toBe(pid);
  });
});

describeStalls('wiki-v2 #1119: the stall detector flags a main-thread hold over budget', () => {
  const HOLD_MS = 450; // × 2.5 > 1 s
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function stallAround(block: () => void): Promise<StallReport> {
    const stalls = startStallMonitor();
    try {
      await tick(30);
      block();
      await tick(30);
    } catch (err) {
      stalls.stop(); // a failed hold must not leave the sampling timer running
      throw err;
    }
    return stalls.stop();
  }

  it('450 ms of this thread’s CPU time (counted on CPU time, so a shared core cannot shorten it)', async () => {
    const s = await stallAround(() => {
      const start = readThreadSchedstat().cpuNs;
      const giveUpAt = performance.now() + 10_000; // a counter that stopped advancing must not hang the worker
      while (readThreadSchedstat().cpuNs - start < HOLD_MS * 1e6) {
        if (performance.now() > giveUpAt) throw new Error('this thread’s CPU time did not reach 450 ms within 10 s');
      }
    });
    expect(stallVerdict(s)).not.toBe('within budget');
  });

  it('450 ms blocked in Atomics.wait (a blocked thread is not waiting for a CPU, so it is not discounted)', async () => {
    const s = await stallAround(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
    });
    expect(stallVerdict(s)).not.toBe('within budget');
  });
});
