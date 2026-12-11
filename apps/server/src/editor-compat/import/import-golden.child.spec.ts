/**
 * wiki-v2 issue 1032: the import pre-pass through the REAL converter child process — the engine's own entry points
 * (`prepassImportHtml`, `formatImportPage`, `planImportAttachments` with the `import-refs` and `import-attachments`
 * runners) → `runImportOp` → IPC → content-parse.child.ts
 * (loaded through ts-node from `src`, as `dist` loads the compiled file) → the lazily required import-prepass ops —
 * compared with the golden files captured before #1032 (import-golden.spec.ts runs the whole corpus with the
 * same op handlers in process). Also: an attachment-cap refusal in the child is the engine's 422 that names the limit.
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { buildAttachmentCandidates } from '../../integrations/import/utils/import.utils';
import { closeContentParser, ContentTooComplexException, requestQueue } from '../content-parse/content-parse.service';
import { withImporter } from '../content-parse/content-parse.testkit';
import { importTaskError } from '../content-parse/import-limits';
import { importAttachmentsRunner, IMPORT_ATTACHMENTS_MAX_CHARS, importRefsRunner, planImportAttachments } from './attachment-engine';
import { loadImportHtml } from './bounded-html';
import { formatImportPage, type ImportLinkMeta, prepassImportHtml } from './import-format-engine';
import { linkTargetsOf } from './import-refs';
import { stripNotionID } from '../../integrations/import/utils/import.utils';

jest.setTimeout(240_000);
afterAll(() => closeContentParser());
beforeAll(() => Logger.overrideLogger(false));

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const golden = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, 'expected', `${name}.json`), 'utf8'));
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The golden spec's id numbering (by first appearance), continuing after the `id-N` labels already in `seed`. */
function numberIds(seed: string) {
  let next = 1;
  for (const m of seed.matchAll(/(?<![A-Za-z0-9-])id-(\d+)/g)) next = Math.max(next, Number(m[1]) + 1);
  const seen = new Map<string, string>();
  return (s: string) =>
    s.replace(UUID_RE, (m) => {
      const key = m.toLowerCase();
      if (!seen.has(key)) seen.set(key, `id-${next++}`);
      return seen.get(key)!;
    });
}

// wiki-v2 issue 1105: as the request's actor (the pool refuses import work under `background`)
const importQueue = () => withImporter(async () => requestQueue({ class: 'import' }));

describe('wiki-v2 issue 1032: goldens through the real converter child', () => {
  it('a single-file import (notion.html): the pre-pass the converter receives is the golden one', async () => {
    const html = readFileSync(path.join(FIXTURES, 'single', 'notion.html'), 'utf8');
    const out = await prepassImportHtml(html, await importQueue());
    expect(numberIds('')(out)).toBe(golden('single-notion-html').prepassHtml);
  });

  it('a zip page (the generic zip page with the most links): format + pre-pass, its backlinks and icon', async () => {
    const final = golden('zip-generic.final');
    const map = new Map<string, ImportLinkMeta>();
    for (const p of final.pages) {
      map.set(p.filePath, { id: p.page, title: stripNotionID(path.basename(p.filePath, path.extname(p.filePath))), slugId: p.page.replace('page', 'slug') });
    }
    const stages = golden('zip-generic.stages') as any[];
    const page = [...stages].sort((a, b) => b.format.backlinks.length - a.format.backlinks.length)[0];
    expect(page.format.backlinks.length).toBeGreaterThan(0); // a page that links (not a vacuous pick)
    const out = await formatImportPage({
      html: page.attachments.html,
      linkTargets: linkTargetsOf(loadImportHtml(page.attachments.html), page.filePath),
      currentFilePath: page.filePath,
      filePathToPageMetaMap: map,
      creatorId: 'user-1',
      sourcePageId: page.page,
      workspaceId: 'workspace-1',
      spaceSlug: 'eng',
      queue: await importQueue(),
    });
    expect(numberIds(page.attachments.html)(out.html)).toBe(page.prepassHtml);
    expect(out.backlinks).toEqual(page.format.backlinks);
    expect(out.pageIcon ?? null).toEqual(page.format.pageIcon ?? null);
  });

  it('the attachment pass (the Confluence-style golden page): refs, subset, rewrite; the rewritten HTML is the golden one', async () => {
    const extractDir = path.join(FIXTURES, 'confluence-style');
    const candidates = await buildAttachmentCandidates(extractDir);
    const html = readFileSync(path.join(extractDir, 'Page.html'), 'utf8');
    const out = await planImportAttachments(
      {
        html,
        pageRelativePath: 'Page.html',
        extractDir,
        pageId: '22222222-0000-4000-8000-000000000001',
        attachmentCandidates: candidates,
        attachmentFolder: 'workspace-1/files',
        pageAttachments: [
          { href: 'attachments/100/diagram.drawio', fileName: 'diagram.drawio', mimeType: 'application/vnd.jgraph.mxfile' },
          { href: 'attachments/100/diagram.drawio.png', fileName: 'diagram.drawio.png', mimeType: 'image/png' },
          { href: 'attachments/100/report.pdf', fileName: 'report.pdf', mimeType: 'application/pdf' },
          { href: 'attachments/100/notes.txt', fileName: 'notes.txt', mimeType: 'text/plain' },
          { href: 'attachments/100/extra.txt', fileName: 'extra.txt', mimeType: 'text/plain' },
          { href: 'attachments/100/~drawio~scratch.tmp', fileName: '~drawio~scratch.tmp', mimeType: 'application/octet-stream' },
          { href: 'attachments/200/201', fileName: 'song.mp3', mimeType: 'audio/mpeg' },
        ],
        isConfluenceImport: true,
        conversions: await importQueue(),
      },
      { runImportRefs: importRefsRunner, runImportAttachments: importAttachmentsRunner },
    );
    expect(numberIds('')(out.html)).toBe(golden('confluence-style').attachments.html);
    expect(out.uploads.length).toBeGreaterThan(0);
    for (const u of out.uploads) expect(u.storageFilePath).toBe(`workspace-1/files/${u.attachmentId}/${u.kind === 'file' ? u.fileNameWithExt : u.fileName}`);
  });

  it('a page past the attachment cap: 422 content_too_complex naming the limit, and the task message names the page', async () => {
    const html = `<p>${'<img src="a.png" width="10">'.repeat(5_001)}</p>`;
    const err: any = await importAttachmentsRunner(
      {
        html,
        pageRelativePath: 'docs/big.html',
        extractDir: FIXTURES,
        pageId: 'p',
        candidates: [['docs/a.png', path.join(FIXTURES, 'nope.png')]],
        attachmentFolder: 'w/files',
        maxChars: IMPORT_ATTACHMENTS_MAX_CHARS,
      },
      await importQueue(),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toEqual({
      code: 'content_too_complex',
      message:
        'An imported page references more than 5,000 attachments on one page, so the import was not applied. ' +
        'Split the page into smaller pages and import it again.',
    });
    const stored = importTaskError(err, { file: 'docs/big.html', logger: { error: () => undefined } });
    expect(stored.message).toBe(
      'Import failed: docs/big.html: An imported page references more than 5,000 attachments on one page, so the ' +
        'import was not applied. Split the page into smaller pages and import it again.',
    );
  });
});
