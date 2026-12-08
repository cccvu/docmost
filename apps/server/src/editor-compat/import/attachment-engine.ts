/**
 * wiki-v2 issue 1032 — the engine side of the zip import's attachment pass.
 *
 * Fork-owned; loaded by import-attachment.service.ts (UPSTREAM_MODIFICATIONS §330). Loads no HTML parser: both DOM
 * passes run in the converter child process, under the import's conversion turn, with the same bounds and errors as a
 * conversion. For one page (`planImportAttachments`):
 *   1. the `import-refs` op reads the page's references from its DOM and returns the lookup keys a filter of the
 *      archive's candidate map may hold (import-refs.ts, key-filter.ts);
 *   2. this thread looks them up in the real map: the page's candidate subset, never the whole map;
 *   3. the `import-attachments` op rewrites the page against that subset (attachment-rewrite.ts) and plans its uploads,
 *      under attachment ids minted here (the child never chooses which storage object an upload writes);
 *   4. the reply is checked against what was sent (import-replies.ts), and the aliases it added reach the whole map.
 * The service then performs the checked uploads (drawio-svg.ts streams a diagram's SVG). The types from the child
 * modules are erased at compile time: the engine never loads them.
 */
import type { LoggerService } from '@nestjs/common';
import { v7 } from 'uuid';
import { type ConversionQueue, requestQueue, runImportOp } from '../content-parse/content-parse.service';
import { IMPORT_LIMITS } from './import-bounds';
import type { ImportAttachmentsRequest, ImportAttachmentsResult } from './attachment-rewrite';
import { applyCandidateAliases, type ImportPageAttachment } from './attachment-refs';
import type { ImportRefsRequest, ImportRefsResult } from './import-refs';
import {
  checkAttachmentsReply,
  checkRefsReply,
  maxImportUploads,
  type CheckedImportAttachments,
  type CheckedImportUpload,
} from './import-replies';
import { addKey, createKeyFilter, type KeyFilter } from './key-filter';
import { ImportSlicer } from './import-slices';

export type { CheckedImportUpload, ConversionQueue, ImportAttachmentsRequest, ImportAttachmentsResult, ImportRefsRequest };
export { drawioSvgStream } from './drawio-svg';

/** The most characters of HTML the pass may return for one page (the zip loop's Markdown HTML cap). */
export const IMPORT_ATTACHMENTS_MAX_CHARS = IMPORT_LIMITS.maxMarkdownHtmlChars;

/** Runs the attachment pass for one page. `queue` is the import's conversion turn (the zip import's batch queue). */
export type ImportAttachmentsRunner = (req: ImportAttachmentsRequest, queue?: ConversionQueue) => Promise<unknown>;
/** Reads one page's lookup keys. */
export type ImportRefsRunner = (req: ImportRefsRequest, queue?: ConversionQueue) => Promise<unknown>;

/**
 * THE SEAMS: where the two passes run — the converter child's `import-refs` and `import-attachments` ops, with the
 * same bounds and errors as a conversion (a refusal is 422 `content_too_complex`, the attachment cap's naming its
 * limit). `queue` is the import's turn: the zip import's batch queue; absent, the request's own, import class.
 */
export const importAttachmentsRunner: ImportAttachmentsRunner = async (req, queue) =>
  (await runImportOp('import-attachments', req, queue ?? requestQueue({ class: 'import' }), {
    maxChars: req.maxChars,
  })) as ImportAttachmentsResult;

export const importRefsRunner: ImportRefsRunner = async (req, queue) =>
  (await runImportOp('import-refs', req, queue ?? requestQueue({ class: 'import' }))) as ImportRefsResult;

/**
 * A key filter of `map`'s keys, built once per map (in slices, so a 50,000-entry archive never holds the event loop).
 * Its size is recorded: the aliases `planImportAttachments` applies are added to it, and a map that grew any other way
 * gets a new filter (a filter that missed a key would drop that entry from a page's subset).
 */
const filters = new WeakMap<ReadonlyMap<string, unknown>, { size: number; filter: KeyFilter }>();
export async function keyFilterOf(map: ReadonlyMap<string, unknown>, slicer = new ImportSlicer()): Promise<KeyFilter> {
  const cached = filters.get(map);
  if (cached && cached.size === map.size) return cached.filter;
  const filter = createKeyFilter(map.size);
  for (const key of map.keys()) {
    addKey(filter, key);
    if (slicer.due()) await slicer.pause();
  }
  filters.set(map, { size: map.size, filter });
  return filter;
}

/** The entries of `map` under `keys` (absent ones dropped): a page's candidate subset, looked up in slices. */
export async function candidateSubset(
  keys: readonly string[],
  map: ReadonlyMap<string, string>,
  slicer = new ImportSlicer(),
): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  for (const key of keys) {
    const abs = map.get(key);
    if (abs !== undefined) out.push([key, abs]);
    if (slicer.due()) await slicer.pause();
  }
  return out;
}

/** wiki-v2 issue 1055: `count` attachment ids (uuid v7), minted in slices like the loops above (one unit each). */
export async function mintAttachmentIds(count: number, slicer = new ImportSlicer()): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(v7());
    if (slicer.due()) await slicer.pause();
  }
  return ids;
}

/** What `planImportAttachments` needs from the caller besides the page. */
export interface ImportAttachmentRunners {
  runImportRefs: ImportRefsRunner;
  runImportAttachments: ImportAttachmentsRunner;
}

/**
 * One page's attachment pass, planned and checked (see the header): the rewritten HTML, the uploads to perform (their
 * storage keys built here), the page's link targets among `linkTargetMap`'s keys, and what to log. The aliases the
 * pass added are applied to `attachmentCandidates`.
 */
export async function planImportAttachments(
  opts: {
    html: string;
    pageRelativePath: string;
    extractDir: string;
    pageId: string;
    attachmentCandidates: Map<string, string>;
    attachmentFolder: string;
    pageAttachments?: ImportPageAttachment[];
    isConfluenceImport?: boolean;
    /** The archive's page map: the link targets returned are among its keys. Absent, none are returned. */
    linkTargetMap?: ReadonlyMap<string, unknown>;
    conversions?: ConversionQueue;
  },
  runners: ImportAttachmentRunners,
): Promise<CheckedImportAttachments> {
  const { html, pageRelativePath, attachmentCandidates, pageAttachments = [], conversions } = opts;
  // wiki-v2 issue 1055: one slicer for the page's main-thread loops, so back-to-back loops share one slice's budget.
  const slicer = new ImportSlicer();
  const filter = await keyFilterOf(attachmentCandidates, slicer);
  // At most every key of the map (a filter passes each), plus its false positives (under 1% of what the page holds).
  const maxKeys = attachmentCandidates.size + 4 * IMPORT_LIMITS.maxHtmlTags + 4 * pageAttachments.length + 1;
  const keys = checkRefsReply(
    await runners.runImportRefs({ html, pageRelativePath, pageAttachments, filter }, conversions),
    maxKeys,
  );
  const candidates = await candidateSubset(keys, attachmentCandidates, slicer);
  const linkFilter = opts.linkTargetMap ? await keyFilterOf(opts.linkTargetMap, slicer) : undefined;
  // The page's attachment ids, minted here: the child takes them in order and the reply may name no other.
  const attachmentIds = await mintAttachmentIds(maxImportUploads(candidates.length, pageAttachments.length), slicer);
  const plan = checkAttachmentsReply(
    await runners.runImportAttachments(
      {
        html,
        pageRelativePath,
        extractDir: opts.extractDir,
        pageId: opts.pageId,
        candidates,
        attachmentFolder: opts.attachmentFolder,
        pageAttachments,
        isConfluenceImport: opts.isConfluenceImport,
        maxChars: IMPORT_ATTACHMENTS_MAX_CHARS,
        attachmentIds,
        ...(linkFilter ? { linkFilter } : {}),
      },
      conversions,
    ),
    {
      candidates,
      attachmentFolder: opts.attachmentFolder,
      pageAttachments,
      attachmentIds,
      maxChars: IMPORT_ATTACHMENTS_MAX_CHARS,
      maxLinkTargets: linkFilter ? (opts.linkTargetMap as ReadonlyMap<string, unknown>).size + 4 * IMPORT_LIMITS.maxHtmlTags : 0,
    },
  );
  const before = attachmentCandidates.size;
  applyCandidateAliases(attachmentCandidates, plan.candidateAliases);
  // The map's cached filter learns the aliases too, so the next page needs no rebuild.
  const cached = filters.get(attachmentCandidates);
  if (cached && cached.size === before && attachmentCandidates.size !== before) {
    for (const [key] of plan.candidateAliases) addKey(cached.filter, key);
    cached.size = attachmentCandidates.size;
  }
  return plan;
}

/** Logs what the pass counted (counts only: never a path or a file name from the archive). */
export function logImportAttachmentWarnings(logger: LoggerService, warnings: CheckedImportAttachments['warnings']): void {
  const parts = Object.entries(warnings).filter(([, n]) => n > 0);
  if (parts.length === 0) return;
  logger.warn(`Import attachments: ${parts.map(([k, n]) => `${k}=${n}`).join(' ')}`);
}
