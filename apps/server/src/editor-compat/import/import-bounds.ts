/**
 * wiki-v2 issue 1032 — the import size bounds (#643) and the refusals the import pre-pass raises, as plain errors and
 * numbers, with their wording.
 *
 * Fork-owned. Its only import is the editor library's page-file size (one number for the engine and the SPA). The
 * converter child process loads it with the pre-pass (bounded-html.ts, attachment-rewrite.ts, import-prepass.ts) and
 * the engine loads it to word the answer (import-limits.ts documents each bound), so neither side pulls in the
 * other's dependencies (the child never loads Nest or the converter pool). The child turns an `ImportBoundError` into
 * a `too_complex` reply carrying its `detail` (and `limit`, for the per-page attachment cap); the engine answers it
 * 422 `content_too_complex` (content-parse.service.ts `settle`), worded by `importBoundMessage`.
 */
import { IMPORT_PAGE_FILE_BYTES } from '@docmost/editor-ext';

export interface ImportLimits {
  /** The single-file import's upload limit: `import.controller.ts` passes `bytes('30mb')` to `req.file()` (pinned). */
  singleFileBytes: number;
  /** The most bytes one .md/.html page file may have, single-file or in a zip. */
  maxPageFileBytes: number;
  /** The most characters of HTML one imported Markdown file may become. */
  maxMarkdownHtmlChars: number;
  /** The most tags (`<`) in HTML that an importer loads into cheerio. */
  maxHtmlTags: number;
}

// #716 I7: one number for the engine and the SPA's import modal (packages/editor-ext lib/ccc/import).
const MAX_PAGE_FILE_BYTES = IMPORT_PAGE_FILE_BYTES;

export const IMPORT_LIMITS: Readonly<ImportLimits> = Object.freeze({
  singleFileBytes: 30 * 1024 * 1024,
  maxPageFileBytes: MAX_PAGE_FILE_BYTES,
  maxMarkdownHtmlChars: 2 * MAX_PAGE_FILE_BYTES,
  maxHtmlTags: 200_000,
});

/**
 * Which import bound refused the content: `nodes`, `depth` and `chars` are the bounded loader's caps (elements
 * created, open elements at once, characters created) and the output caps; `attachments` is the attachment pass's
 * per-page reference cap; `metadata` the most entries of an export's metadata file the import reads
 * (import-metadata.ts).
 */
export type ImportBoundDetail = 'nodes' | 'depth' | 'chars' | 'attachments' | 'metadata';

/** A refusal raised by the import pre-pass (in the converter child). Answered 422 `content_too_complex`. */
export class ImportBoundError extends Error {
  constructor(
    readonly detail: ImportBoundDetail,
    /** The limit that was passed, when the answer names it (`attachments`). */
    readonly limit?: number,
  ) {
    super(importBoundMessage(detail, limit) ?? `import bound: ${detail}`);
    this.name = 'ImportBoundError';
  }
}

/** The bound an error reports, when it is an import-bound refusal; else null. */
export function importHtmlBoundDetail(err: unknown): ImportBoundDetail | null {
  return err instanceof ImportBoundError ? err.detail : null;
}

/** The most attachment references one imported page may hold (each element the attachment pass rewrites). */
export const MAX_ATTACHMENT_REFS_PER_PAGE = 5_000;

/** The metadata file a Docmost export carries (import-metadata.ts reads it in the child). */
export const IMPORT_METADATA_FILE = 'docmost-metadata.json';

/** The most bytes of a zip import's metadata file (the engine's pre-flight refuses a larger one). */
export const MAX_IMPORT_METADATA_BYTES = 16 * 1024 * 1024;

/**
 * The most metadata entries an import reads: the extractor's entry cap (`extractZip`'s `MAX_ENTRIES`, a literal in
 * upstream file.utils.ts that imports no fork code; import-budget.spec.ts pins the two equal), every one a page file.
 */
export const MAX_IMPORT_METADATA_ENTRIES = 50_000;

/**
 * wiki-v2 issue 1035 — what one zip import may create. Each is checked before the work it bounds, and a refusal fails
 * the whole import (nothing commits; any attachment already uploaded is queued for deletion), naming the limit:
 *   - `MAX_IMPORT_PAGES`: pages, folder placeholders included, refused while the page tree is built
 *     (import-limits.ts `assertImportPageCount`), so an archive of deep, distinct folders never allocates its tree;
 *   - `MAX_IMPORT_UPLOADS`: attachment uploads (each page uploads its own copy of a file it references);
 *   - `MAX_IMPORT_UPLOAD_BYTES`: the most bytes those uploads may store, whatever the archive held; below it the cap is
 *     `IMPORT_UPLOAD_BYTES_RATIO` × what the archive unpacked to, never less than `MIN_IMPORT_UPLOAD_BYTES`
 *     (import-budget.ts `importUploadByteCap`).
 */
export const MAX_IMPORT_PAGES = 10_000;
export const MAX_IMPORT_UPLOADS = 25_000;
export const MAX_IMPORT_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
export const MIN_IMPORT_UPLOAD_BYTES = 256 * 1024 * 1024;
export const IMPORT_UPLOAD_BYTES_RATIO = 4;

/**
 * wiki-v2 issue 1035 — the most wall time one zip import may take, from the start of its run (`processZIpImport`) to
 * the COMMIT of its pages. Past it the import stops wherever it is and nothing is imported (import-deadline.ts).
 */
export const IMPORT_DEADLINE_MS = 30 * 60 * 1000;

/**
 * The answer's message for a bound that names its limit, or undefined for the generic `content_too_complex` text.
 * Only the engine's own wording, from the detail and the number: nothing the child sends is shown as text.
 */
export function importBoundMessage(detail: ImportBoundDetail, limit?: number): string | undefined {
  const named = (fallback: number) => (Number.isSafeInteger(limit) && (limit as number) > 0 ? (limit as number) : fallback);
  if (detail === 'attachments') {
    return (
      `An imported page references more than ${named(MAX_ATTACHMENT_REFS_PER_PAGE).toLocaleString('en-US')} attachments on one page, so the ` +
      'import was not applied. Split the page into smaller pages and import it again.'
    );
  }
  if (detail === 'metadata') {
    return (
      `The export's metadata file describes more than ${named(MAX_IMPORT_METADATA_ENTRIES).toLocaleString('en-US')} pages of this archive, so ` +
      'the import was not applied. Split the export into smaller exports and import them one at a time.'
    );
  }
  return undefined;
}

/** The `too_complex` reply an `ImportBoundError` becomes (structured-clone safe), or null for any other error. */
export function importBoundReply(
  err: unknown,
): { ok: false; reason: 'too_complex'; detail: ImportBoundDetail; limit?: number } | null {
  if (!(err instanceof ImportBoundError)) return null;
  return err.limit === undefined
    ? { ok: false, reason: 'too_complex', detail: err.detail }
    : { ok: false, reason: 'too_complex', detail: err.detail, limit: err.limit };
}

/**
 * Whether `html` holds more than `maxTags` `<` (import-limits.ts `assertImportHtmlWithinBounds`'s count, for the
 * child): one linear scan, no parse.
 */
export function exceedsTagCount(html: string, maxTags: number): boolean {
  let tags = 0;
  for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i + 1)) {
    if (++tags > maxTags) return true;
  }
  return false;
}
