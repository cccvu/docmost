/**
 * wiki-v2 issue 1032 — the engine side of the `import-format` op and of an imported page's conversion, and the zip
 * import's backlink set.
 *
 * Fork-owned; loaded by import.service.ts (§147) and file-import-task.service.ts (§176). Loads no HTML parser: the
 * formatting itself (import-prepass.ts `runImportFormat`) and the page's title, text and Yjs state (import-page.ts) are
 * built in the converter child process, under the import's conversion turn, with the same bounds and errors as a
 * conversion (422 `content_too_complex` past a bound); every reply is checked (import-replies.ts) before it is used.
 * The types from the child modules are erased at compile time; the engine never loads them.
 */
import type { InsertableBacklink } from '@docmost/db/types/entity.types';
import { checkContentJsonSliced, ContentNotAllowedException } from '../../authz/collab-ingress/content-rules';
import {
  CONTENT_PARSE_LIMITS,
  ContentTooComplexException,
  type ConversionQueue,
  convertImportPage,
  isContentParseRefusal,
  type ParseFormat,
  requestQueue,
  runImportOp,
} from '../content-parse/content-parse.service';
import { IMPORT_LIMITS, ImportTaskFailure } from '../content-parse/import-limits';
import type { ImportFormatRequest, ImportFormatResult, ImportLinkMeta } from './import-prepass';
import type { ImportPageOptions } from './import-page';
import { type CheckedImportPage, checkFormatReply, checkPageReply } from './import-replies';

export type { ImportFormatResult, ImportLinkMeta };

/**
 * The single-file import's pre-pass (`ImportService.processHTML`): the HTML loaded with the bounded loader,
 * `normalizeImportHtml`, `$.html()` — in the converter child. `queue` is the import's turn (import class by default).
 * The output is capped at the converter's character cap, the most any conversion accepts.
 */
export async function prepassImportHtml(html: string, queue: ConversionQueue = requestQueue({ class: 'import' })): Promise<string> {
  const req: ImportFormatRequest = { html, maxChars: CONTENT_PARSE_LIMITS.maxChars };
  return checkFormatReply(await runImportOp('import-format', req, queue), { maxChars: req.maxChars }).html;
}

/**
 * The page-map entries one page needs: its link targets (the attachment pass's `linkTargets`, archive paths in
 * first-seen order) that are pages of the import. What the `import-format` op gets instead of the whole map.
 */
export function pageLinkSubset(
  linkTargets: readonly string[],
  filePathToPageMetaMap: ReadonlyMap<string, ImportLinkMeta>,
): Array<[string, ImportLinkMeta]> {
  const out: Array<[string, ImportLinkMeta]> = [];
  for (const target of linkTargets) {
    const meta = filePathToPageMetaMap.get(target);
    if (meta) out.push([target, meta]);
  }
  return out;
}

/**
 * One zip page's formatting (`formatImportHtml`: page icon, normalize, internal links to mentions; then the
 * single-file pre-pass on its output), in the converter child: what upstream's loop ran on the main thread between
 * the attachment pass and `processHTML`. Returns the HTML to convert, the page's backlinks (one per target page) and
 * its icon, each checked against what was sent (import-replies.ts).
 */
export async function formatImportPage(opts: {
  html: string;
  linkTargets: readonly string[];
  currentFilePath: string;
  filePathToPageMetaMap: ReadonlyMap<string, ImportLinkMeta>;
  creatorId: string;
  sourcePageId: string;
  workspaceId: string;
  spaceSlug?: string;
  queue: ConversionQueue;
}): Promise<{ html: string; backlinks: InsertableBacklink[]; pageIcon?: string }> {
  const links = pageLinkSubset(opts.linkTargets, opts.filePathToPageMetaMap);
  const req: ImportFormatRequest = {
    html: opts.html,
    zip: {
      currentFilePath: opts.currentFilePath,
      links,
      creatorId: opts.creatorId,
      sourcePageId: opts.sourcePageId,
      workspaceId: opts.workspaceId,
      spaceSlug: opts.spaceSlug,
    },
    maxChars: IMPORT_LIMITS.maxMarkdownHtmlChars,
  };
  const reply = await runImportOp('import-format', req, opts.queue, { maxChars: IMPORT_LIMITS.maxMarkdownHtmlChars });
  return checkFormatReply(reply, {
    maxChars: IMPORT_LIMITS.maxMarkdownHtmlChars,
    zip: {
      sourcePageId: opts.sourcePageId,
      workspaceId: opts.workspaceId,
      targetPageIds: new Set(links.map(([, meta]) => meta.id)),
    },
  });
}

/** The most bytes of an imported page's Yjs state the engine accepts from the child (4× the converter's character cap). */
export const MAX_IMPORT_YDOC_BYTES = 4 * CONTENT_PARSE_LIMITS.maxChars;

/**
 * An imported page, converted (`content` is the pre-passed HTML, or Markdown) with its stored forms built in the child:
 * its title (any heading level for a single-file import, level 1 for a zip page, as upstream took it), its
 * ProseMirror JSON without the title heading, its plain text and its Yjs state. What upstream's import loops ran on
 * the main thread after the conversion (`extractTitleAndRemoveHeading`, `jsonToText`, `createYdoc`); here only the
 * Yjs bytes are copied, after the reply is checked.
 *
 * wiki-v2 #1016: the page is then held to the content rules every other content write meets (ADR 0036's HTTP twin,
 * its JSON half: attribute values, element depth, table extent; `checkContentJson`, here sliced so a page of ~10^5
 * nodes never holds the main thread in one block, wiki-v2 #1119), on both import paths, before
 * anything is stored: depth past the bound is 422 `content_too_complex`, any other rule 400 `content_not_allowed`.
 * The structure is the parser's, valid by construction, so it is not walked again here. The Yjs state is built by the
 * child from this same object (import-page.ts `importPageFromJson`, pinned in import-page.spec.ts), and `toYdoc` only
 * copies or drops values, so these rules hold for it too; its bytes themselves are trusted as ADR 0031 §9 trusts them
 * (size-capped only).
 */
export async function parseImportPage(
  content: string,
  queue: ConversionQueue,
  options: ImportPageOptions & { format?: ParseFormat } = {},
): Promise<CheckedImportPage> {
  const { format = 'html', ...page } = options;
  const checked = checkPageReply(await convertImportPage(content, format, queue, page), {
    maxYdocBytes: MAX_IMPORT_YDOC_BYTES,
    // the converter caps the characters of every string; the text adds a separator per block
    maxTextChars: CONTENT_PARSE_LIMITS.maxChars + 2 * CONTENT_PARSE_LIMITS.maxNodes,
  });
  const violation = await checkContentJsonSliced(checked.prosemirrorJson);
  if (violation?.rule === 'element-depth') throw new ContentTooComplexException();
  if (violation) throw new ContentNotAllowedException(violation);
  return checked;
}

/**
 * wiki-v2 #1016: the refusals an imported page's conversion answers as they are (the single-file import passes them
 * through, seam §147): the converter's own (`isContentParseRefusal`) and the content rules (400 `content_not_allowed`).
 */
export function isImportPageRefusal(err: unknown): boolean {
  return isContentParseRefusal(err) || err instanceof ContentNotAllowedException;
}

/** The most distinct page-to-page links (backlinks) one zip import may create. */
export const MAX_IMPORT_BACKLINKS = 1_000_000;

/** The import's refusal past `MAX_IMPORT_BACKLINKS`: worded for the user, path-free. */
export function importBacklinksTooManyMessage(limit: number = MAX_IMPORT_BACKLINKS): string {
  return (
    `Import failed: this export has more than ${limit.toLocaleString('en-US')} links between pages; ` +
    'split it into smaller exports and import them one at a time'
  );
}

/**
 * The zip import's backlinks, kept as compact, de-duplicated (source, target) pairs of page indexes instead of one
 * object per link: a number per pair, in first-seen order (upstream's insertion order). Past `limit` distinct pairs
 * `add` throws an `ImportTaskFailure` that names the limit while the pages convert (before the insert transaction,
 * wiki-v2 #1051), so nothing is committed.
 * A pair naming a page outside the import is dropped (upstream filtered those before the insert too).
 */
export class ImportBacklinkSet {
  private readonly index = new Map<string, number>();
  private readonly ids: string[] = [];
  private readonly pairs = new Set<number>();

  constructor(
    pageIds: Iterable<string>,
    private readonly limit: number = MAX_IMPORT_BACKLINKS,
  ) {
    for (const id of pageIds) {
      if (!this.index.has(id)) {
        this.index.set(id, this.ids.length);
        this.ids.push(id);
      }
    }
  }

  get size(): number {
    return this.pairs.size;
  }

  add(backlinks: readonly InsertableBacklink[]): void {
    const n = this.ids.length;
    for (const link of backlinks) {
      const s = this.index.get(link.sourcePageId);
      const t = this.index.get(link.targetPageId);
      if (s === undefined || t === undefined) continue;
      const key = s * n + t;
      if (this.pairs.has(key)) continue;
      if (this.pairs.size >= this.limit) throw new ImportTaskFailure(importBacklinksTooManyMessage(this.limit));
      this.pairs.add(key);
    }
  }

  /** The rows to insert, in first-seen order, for pages in `validPageIds` only, `batchSize` at a time. */
  *batches(workspaceId: string, validPageIds: ReadonlySet<string>, batchSize: number): Generator<InsertableBacklink[]> {
    const n = this.ids.length;
    let batch: InsertableBacklink[] = [];
    for (const key of this.pairs) {
      const sourcePageId = this.ids[Math.floor(key / n)];
      const targetPageId = this.ids[key % n];
      if (!validPageIds.has(sourcePageId) || !validPageIds.has(targetPageId)) continue;
      batch.push({ sourcePageId, targetPageId, workspaceId });
      if (batch.length === batchSize) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) yield batch;
  }
}
