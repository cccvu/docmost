/**
 * wiki-v2 #1016: an imported page is held to the content rules every other content write meets (ADR 0036's HTTP twin,
 * its JSON half: attribute values, element depth, table extent), on both import paths, through the REAL converter
 * child. A page past a rule is refused, never stored: the single-file import answers it as `/v1` does (400
 * `content_not_allowed` naming the rule, 422 `content_too_complex` for depth), and a zip import fails its task with a
 * message naming the file and the rule, before its insert transaction (all or nothing, as a per-page 422 already was).
 *
 * Also the dependency the check relies on: the child builds the page's Yjs state from the very JSON object the engine
 * checks (import-page.ts `importPageFromJson`, pinned in import-page.spec.ts), and `toYdoc` only copies or drops values.
 * So whenever the JSON passes, the guard's own Yjs-side walk over the decoded state (`checkElement`, the element depth,
 * `checkYTable`, as update-guard.ts audits a stored page) finds nothing; and where the JSON is refused, the Yjs side
 * refuses it with the same rule.
 */
import { readdirSync, readFileSync, statSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as Y from 'yjs';

// ESM-only, which jest does not transform: a simple slug (only the zip loop's page slugs use it)
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-') }));
jest.mock('../../core/page/services/page.service', () => ({ PageService: class {} }));
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));
// the zip run's transaction is a double, so the insert's bounding statement is too (it runs in import-deadline.pg.spec.ts)
jest.mock('./import-deadline', () => ({
  ...jest.requireActual('./import-deadline'),
  boundImportInsert: async () => () => undefined,
}));

import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson } from '../../collaboration/collaboration.util';
import {
  checkContentJson,
  checkElement,
  checkYTable,
  COLLAB_LIMITS,
  ContentNotAllowedException,
  type Violation,
} from '../../authz/collab-ingress/content-rules';
import { closeContentParser, ContentTooComplexException } from '../content-parse/content-parse.service';
import { withImporter } from '../content-parse/content-parse.testkit';
import { ImportTaskFailure } from '../content-parse/import-limits';
import { ImportService } from '../../integrations/import/services/import.service';
import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { importPageFromJson } from './import-page';
import { runImportFormat } from './import-prepass';

jest.setTimeout(180_000);
afterAll(() => closeContentParser());

const row = (cells: string) => `<tr>${cells}</tr>`;
const PAST_THE_RULES: Array<{ name: string; html: string; rule: Violation['rule']; body: Record<string, unknown> }> = [
  {
    name: 'two cells of colspan 600 in one row',
    html: `<table>${row('<td colspan="600">a</td><td colspan="600">b</td>')}</table>`,
    rule: 'table-size',
    body: { code: 'content_not_allowed', rule: 'table-size', node: 'table' },
  },
  {
    name: '2501 one-cell rows',
    html: `<table>${row('<td>a</td>').repeat(2501)}</table>`,
    rule: 'table-size',
    body: { code: 'content_not_allowed', rule: 'table-size', node: 'table' },
  },
  {
    name: 'a 10,001-entry colwidth',
    html: `<table>${row(`<td colwidth="${new Array(10_001).fill(1).join(',')}">a</td>`)}</table>`,
    rule: 'value-size',
    body: { code: 'content_not_allowed', rule: 'value-size', node: 'tableCell', attribute: 'colwidth' },
  },
];
/** 130 nested blockquotes: past the element depth on both sides (the JSON counts its text one level deeper). */
const DEEP_HTML = '<blockquote>'.repeat(130) + '<p>deep</p>' + '</blockquote>'.repeat(130);

// ───────────────────────────── single-file import (seam §147) ─────────────────────────────

describe('wiki-v2 #1016 single-file import: refused as /v1 refuses it, nothing stored', () => {
  const pageRepo = { insertPage: jest.fn(async (p: Record<string, unknown>) => ({ ...p, id: 'page-1' })) };
  const db = {
    selectFrom: () => {
      const q: any = { select: () => q, where: () => q, orderBy: () => q, limit: () => q, executeTakeFirst: async () => undefined };
      return q;
    },
  };
  const service = new ImportService(pageRepo as any, {} as any, db as any, {} as any, {} as any);
  const upload = (filename: string, content: string) =>
    Promise.resolve({ filename, file: { truncated: false }, toBuffer: async () => Buffer.from(content) } as any);
  const importPage = (name: string, content: string) =>
    withImporter(() => service.importPage(upload(name, content), 'user-1', 'space-1', 'ws-1'), 'user-1');
  beforeEach(() => pageRepo.insertPage.mockClear());

  it.each(PAST_THE_RULES)('$name: 400 content_not_allowed naming the rule, not "Error processing file content"', async ({ html, body }) => {
    const err = await importPage('wide.html', html).catch((e) => e);
    expect(err).toBeInstanceOf(ContentNotAllowedException);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject(body);
    expect(pageRepo.insertPage).not.toHaveBeenCalled();
  });

  it('a Markdown page with the same table is refused the same way', async () => {
    const md = `| a | b |\n|---|---|\n${'| x | y |\n'.repeat(2501)}`;
    const err = await importPage('wide.md', md).catch((e) => e);
    expect(err).toBeInstanceOf(ContentNotAllowedException);
    expect(err.getResponse()).toMatchObject({ rule: 'table-size', node: 'table' });
    expect(pageRepo.insertPage).not.toHaveBeenCalled();
  });

  it('element depth past the bound is 422 content_too_complex', async () => {
    const err = await importPage('deep.html', DEEP_HTML).catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(err.getResponse()).toMatchObject({ code: 'content_too_complex' });
    expect(pageRepo.insertPage).not.toHaveBeenCalled();
  });

  it('the largest honest table is imported (1000 columns × 50 rows)', async () => {
    const html = `<table>${row('<td colspan="1000">a</td>')}${row('<td>b</td>').repeat(49)}</table>`;
    await expect(importPage('ok.html', html)).resolves.toMatchObject({ id: 'page-1' });
    expect(pageRepo.insertPage).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────── zip import (seam §176) ─────────────────────────────

describe('wiki-v2 #1016 zip import: the task fails naming the file and the rule, before the insert transaction', () => {
  let extractDir: string;
  beforeEach(() => {
    extractDir = mkdtempSync(join(tmpdir(), 'docmost-extract-'));
    mkdirSync(join(extractDir, 'docs'), { recursive: true });
  });
  afterEach(() => rmSync(extractDir, { recursive: true, force: true }));
  const write = (rel: string, content: string) => writeFileSync(join(extractDir, rel), content);

  const setup = () => {
    const inserted: unknown[] = [];
    const userRead = (r: unknown) => {
      const q: any = { select: () => q, where: () => q, executeTakeFirst: async () => r };
      return q;
    };
    const importer = { id: 'user-1', deactivatedAt: null, deletedAt: null };
    const trx = {
      insertInto: () => ({ values: (v: unknown) => ({ execute: async () => void inserted.push(v) }) }),
      selectFrom: (table: string) => userRead(table === 'users' ? importer : undefined),
    };
    const db = {
      selectFrom: jest.fn((table: string) => {
        if (table === 'users') return userRead(importer);
        const q: any = { select: () => q, where: () => q, executeTakeFirst: async () => ({ slug: 's' }), execute: async () => [] };
        return q;
      }),
      transaction: jest.fn(() => ({ execute: async (fn: (t: unknown) => unknown) => fn(trx) })),
    };
    const spaceAbility = { createForUser: jest.fn(async () => ({ cannot: () => false })) };
    const importAttachmentService = {
      rewriteAttachments: jest.fn(async ({ html }: { html: string }) => ({ html, linkTargets: [] as string[] })),
    };
    const service = new FileImportTaskService(
      {} as any, // storageService
      { extractTitleAndRemoveHeading: (s: unknown) => ({ title: null, prosemirrorJson: s }), createYdoc: async () => null } as any,
      { nextPagePosition: jest.fn(async () => 'a0') } as any,
      { insertBacklink: jest.fn(async () => undefined) } as any,
      db as any,
      importAttachmentService as any,
      { get: jest.fn(() => spaceAbility) } as any,
      { emit: jest.fn() } as any,
      { logBatchWithContext: jest.fn() } as any,
      { add: jest.fn(async () => undefined) } as any, // attachment queue
    );
    (service as any).logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
    const fileTask = { id: 'task-1', source: 'generic', spaceId: 'space-1', workspaceId: 'ws-1', creatorId: 'user-1' };
    const run = () => service.processGenericImport({ extractDir, fileTask: fileTask as any });
    return { db, inserted, run };
  };

  it.each(PAST_THE_RULES)('$name: "Import failed: docs/wide.html: … ($rule …)", nothing inserted', async ({ html, rule }) => {
    write('docs/ok.html', '<p>an honest page</p>');
    write('docs/wide.html', html);
    const t = setup();
    const err = await t.run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toMatch(new RegExp(`^Import failed: docs/wide\\.html: The content breaks the editor schema \\(${rule}\\b`));
    expect(t.db.transaction).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
  });

  it('control: the same archive without the oversized page imports', async () => {
    write('docs/ok.html', '<p>an honest page</p>');
    const t = setup();
    await t.run();
    expect(t.db.transaction).toHaveBeenCalledTimes(1);
    expect(t.inserted.length).toBeGreaterThan(0);
  });
});

// ───────────────────────────── the JSON check covers the Yjs state the child builds ─────────────────────────────

/** The guard's Yjs-side rules over a stored page, as update-guard.ts audits one: each element, its depth, each table. */
function yjsViolation(update: Uint8Array): Violation | null {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  const root = doc.getXmlFragment('default');
  const stack: Array<[Y.XmlElement | Y.XmlFragment, number]> = [[root, 0]];
  while (stack.length) {
    const [type, depth] = stack.pop()!;
    if (depth > COLLAB_LIMITS.elementDepth) return { rule: 'element-depth' };
    const check = checkElement(type);
    if (!check.ok) return check.violation!;
    if (type !== root && (type as Y.XmlElement).nodeName === 'table') {
      const v = checkYTable(type as Y.XmlElement);
      if (v) return v;
    }
    for (const child of type.toArray()) if (child instanceof Y.XmlElement) stack.push([child, depth + 1]);
  }
  return null;
}

/** The page as the child builds it: the single-file pre-pass, the conversion, then its stored forms. */
async function childPage(html: string) {
  const { html: prepassed } = await runImportFormat({ html, maxChars: 1 << 30 });
  return importPageFromJson(htmlToJson(prepassed), { anyHeadingLevel: true });
}

const FIXTURES = join(__dirname, '__fixtures__', 'import-golden');
function goldenPages(dir: string = FIXTURES): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...goldenPages(path));
    else if (/\.(html|md)$/.test(name)) out.push(path);
  }
  return out;
}

describe('wiki-v2 #1016: whenever the JSON passes, the Yjs state the child builds from it passes the guard', () => {
  const pages = goldenPages();

  it('is not vacuous: the golden corpus is there', () => {
    expect(pages.length).toBeGreaterThanOrEqual(20);
  });

  it('every golden page: the JSON passes, and so does the Yjs state', async () => {
    for (const path of pages) {
      const source = readFileSync(path, 'utf8');
      const html = path.endsWith('.md') ? await markdownToHtml(source) : source;
      const out = await childPage(html);
      expect({ path, json: checkContentJson(out.content) }).toEqual({ path, json: null });
      expect({ path, yjs: yjsViolation(out.ydoc) }).toEqual({ path, yjs: null });
    }
  });

  it.each([...PAST_THE_RULES, { name: '130 nested blockquotes', html: DEEP_HTML, rule: 'element-depth' as const }])(
    '$name: the JSON and the Yjs state are refused with the same rule ($rule)',
    async ({ html, rule }) => {
      const out = await childPage(html);
      expect(checkContentJson(out.content)?.rule).toBe(rule);
      expect(yjsViolation(out.ydoc)?.rule).toBe(rule);
    },
  );
});
