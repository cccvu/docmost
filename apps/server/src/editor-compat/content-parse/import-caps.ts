/**
 * #643 / wiki-v2 issue 1032 — the import size bounds, as plain numbers. Fork-owned.
 *
 * A module of its own with no Nest import, so the converter child process (the import pre-pass: bounded-html.ts,
 * attachment-rewrite.ts) and the engine (import-limits.ts, which documents each bound and words its refusals) read
 * the same numbers without the child loading the engine's HTTP layer or the converter pool.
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

