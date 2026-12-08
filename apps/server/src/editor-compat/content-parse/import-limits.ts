/**
 * #643 — what one imported page file may cost the engine.
 *
 * Fork-owned. The conversion runs in the bounded converter (`content-parse.service.ts`, #626), and since wiki-v2 issue
 * 1032 so do the importers' DOM passes over the page's HTML (the import pre-pass ops, `editor-compat/import`: one for
 * a single-file import, two for a zip page). Before that they ran on the engine's MAIN thread, where an unbounded page
 * file was an engine restart — a full outage — that any space editor could cause. These bounds still decide what is
 * handed to the converter at all, and they are the refusals the engine answers before any conversion is queued.
 *
 * Bounds, each measured on a dev laptop with `--max-old-space-size=1024` (production Graviton is ~2–2.5× slower):
 *   - `maxPageFileBytes` 4 MiB per .md/.html file, checked on the raw bytes before they are decoded: the single-file
 *     upload's buffer, and every zip page file's `stat` before the import starts. Real content (this repo's docs)
 *     converts up to ~2–2.5 MiB; past that the worker refuses it on its node cap anyway. One cheerio pass over 4 MiB
 *     of that content takes ~0.5 s and ~175 MB of heap.
 *   - `maxMarkdownHtmlChars` = 2 × the file cap, the most HTML one imported Markdown file may become (the worker
 *     refuses more as 422 `content_too_complex`, before any cheerio pass). Real Markdown grows ~1.2× (4 MiB →
 *     5.0 Mi characters), so a file under the cap is never refused for its own expansion; `a\n\n` grows 3×.
 *   - `maxHtmlTags` 200,000 `<` in any HTML an importer is about to load into cheerio. Bytes alone do not bound the
 *     DOM: 4 MiB of `<p>a</p>` is 600 MB of heap and 1.4 s, and 8 Mi characters of it (what 2.7 MiB of `a\n\n` becomes)
 *     exhausted a fresh 1 GiB heap. The DOM grows with the number of tags (~620 bytes each when dense), so this caps a
 *     pass at ~130 MB / ~0.35 s for the densest markup; real content has ~35k tags per MiB of HTML, and the largest
 *     page that converts (~2.5 MiB of Markdown) ~110k. Past it is 422 `content_too_complex`, like the worker's caps.
 *
 * Every refusal names the limit, and none carries a server path: a zip import's message is stored on its file task and
 * shown to the user, so only paths relative to the archive appear in it (`importTaskError`).
 */
import { HttpException, type Logger, PayloadTooLargeException } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { ContentTooComplexException } from './content-parse.service';
import {
  exceedsTagCount,
  IMPORT_LIMITS,
  IMPORT_METADATA_FILE,
  MAX_IMPORT_METADATA_BYTES,
  MAX_IMPORT_METADATA_ENTRIES,
  MAX_IMPORT_PAGES,
} from '../import/import-bounds';
import { ImportSlicer } from '../import/import-slices';

// wiki-v2 issue 1032: the numbers live in a module with no Nest import, which the converter child loads too.
export { IMPORT_LIMITS, type ImportLimits } from '../import/import-bounds';

/** The page formats whose bytes become HTML on the main thread. */
export function isImportPageFile(fileNameOrExt: string): boolean {
  const ext = (path.extname(fileNameOrExt) || fileNameOrExt).toLowerCase();
  return ext === '.md' || ext === '.html';
}

/**
 * A size as people read it: "2 GB", "30 MB", "12.3 MB", "512 KB" (1024-based, as the engine's size settings are). `up`
 * rounds up, so a file just over a limit never reads as the limit itself ("4.1 MB", not "4 MB").
 */
export function formatImportSize(bytes: number, up = false): string {
  const [unit, size] =
    bytes >= 1024 ** 3 ? ['GB', 1024 ** 3] : bytes >= 1024 ** 2 ? ['MB', 1024 ** 2] : bytes >= 1024 ? ['KB', 1024] : ['bytes', 1];
  const tenths = (up ? Math.ceil : Math.round)((bytes / size) * 10) / 10;
  return `${tenths.toFixed(1).replace(/\.0$/, '')} ${unit}`;
}

/** A user-supplied name (a file name, a path inside an archive) made safe to echo in a message. */
export function shown(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(name).replace(/[\u0000-\u001f\u007f]/g, '');
  return clean.length > 120 ? `…${clean.slice(-119)}` : clean;
}

function pageFileTooLargeText(name: string, bytes: number): string {
  return `'${shown(name)}' is ${formatImportSize(bytes, true)}`;
}

const PAGE_FILE_LIMIT_TEXT = (): string =>
  `each page file in an import is limited to ${formatImportSize(IMPORT_LIMITS.maxPageFileBytes)}`;

/**
 * The single-file upload's bytes. Fastify's multipart answers an over-limit file with its own 413 ("request file too
 * large", no limit stated) from `toBuffer()` — or, when the limit is hit on the last chunk, returns the TRUNCATED
 * buffer with `file.truncated` set and no error at all (measured: about 1 in 5 uploads just over the limit). Both
 * become one 413 that names the limit; a truncated file is never imported.
 */
export async function readImportUpload(file: {
  toBuffer(): Promise<Buffer>;
  file?: { truncated?: boolean };
}): Promise<Buffer> {
  const tooLarge = () =>
    new PayloadTooLargeException(
      `File too large. The import limit is ${formatImportSize(IMPORT_LIMITS.singleFileBytes)}`,
    );
  let buffer: Buffer;
  try {
    buffer = await file.toBuffer();
  } catch (err) {
    const e = err as { statusCode?: number; code?: string };
    if (err instanceof PayloadTooLargeException || e?.statusCode === 413 || e?.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw tooLarge();
    }
    throw err;
  }
  if (file.file?.truncated) throw tooLarge();
  return buffer;
}

/** 413 unless a .md/.html page file of `bytes` is within the per-file cap. Call it before decoding the bytes. */
export function assertImportPageFileSize(bytes: number, name: string): void {
  if (bytes > IMPORT_LIMITS.maxPageFileBytes) {
    throw new PayloadTooLargeException(`File too large. ${pageFileTooLargeText(name, bytes)}; ${PAGE_FILE_LIMIT_TEXT()}`);
  }
}

/**
 * 422 `content_too_complex` unless `html` is within the tag bound. Call it on HTML an importer is about to load into
 * cheerio; it is one linear scan (~1.5 ms per MiB) and never parses.
 */
export function assertImportHtmlWithinBounds(html: string, logger?: Pick<Logger, 'warn'>): void {
  if (exceedsTagCount(html, IMPORT_LIMITS.maxHtmlTags)) {
    logger?.warn(
      `IMPORT_TOO_COMPLEX reason=tags chars=${html.length}: more than ${IMPORT_LIMITS.maxHtmlTags} tags; answered 422 content_too_complex`,
    );
    throw new ContentTooComplexException();
  }
}

/** A zip-relative path, POSIX-separated: the only form of a page's location that a message may carry. */
export function importRelativePath(extractDir: string, absPath: string): string {
  return path.relative(extractDir, absPath).split(path.sep).join('/');
}

/**
 * The zip pre-flight: before the import's transaction and before any attachment is uploaded, refuse the whole import
 * if any page file is over the per-file cap, naming up to three of them by their path in the archive. More page files
 * than an import may create are refused first, before any file is stat-ed (wiki-v2 issue 1080).
 */
export async function assertZipPageFilesWithinCap(extractDir: string, pageFiles: readonly string[]): Promise<void> {
  assertImportPageCount(pageFiles.length); // wiki-v2 issue 1080: before any file is stat-ed
  const over: Array<{ rel: string; size: number }> = [];
  for (const absPath of pageFiles) {
    let size: number;
    try {
      ({ size } = await fs.stat(absPath));
    } catch (err) {
      throw new ImportFileError(importRelativePath(extractDir, absPath), err);
    }
    if (size > IMPORT_LIMITS.maxPageFileBytes) over.push({ rel: importRelativePath(extractDir, absPath), size });
  }
  if (over.length === 0) return;
  const named = over.slice(0, 3).map((f) => pageFileTooLargeText(f.rel, f.size));
  const more = over.length > 3 ? `, and ${over.length - 3} more` : '';
  throw new PayloadTooLargeException(`${named.join(', ')}${more}; ${PAGE_FILE_LIMIT_TEXT()}`);
}

/** wiki-v2 issue 1032: the most path segments (folders + the file) of one page file in a zip import. */
export const MAX_IMPORT_PATH_SEGMENTS = 64;

// wiki-v2 issue 1032: the metadata file's name and cap, shared with the converter child (import-metadata.ts).
export { IMPORT_METADATA_FILE, MAX_IMPORT_METADATA_BYTES } from '../import/import-bounds';

/**
 * wiki-v2 issue 1035: refuse the import once it would create more than `MAX_IMPORT_PAGES` pages (page files and the
 * placeholder pages of folders that have none). The tree build calls it as it goes: on the page files, on the distinct
 * folders while it collects them (each folder but a skipped root container becomes a page of its own), and on the
 * built tree, so an archive of many deep, distinct folders is refused before its placeholder pages are allocated.
 */
export function assertImportPageCount(pages: number): void {
  if (pages > MAX_IMPORT_PAGES) {
    const max = MAX_IMPORT_PAGES.toLocaleString('en-US');
    throw new ImportTaskFailure(
      `Import failed: the archive holds more than ${max} pages (page files and folders); an import is limited to ` +
        `${max} pages. Split the export into smaller exports and import them one at a time.`,
    );
  }
}

/**
 * wiki-v2 issue 1032 — the rest of the zip pre-flight, before the import's transaction and any upload: refuse the
 * whole import if it holds more page files than an import may create (wiki-v2 issue 1035), if a page file is nested more than `MAX_IMPORT_PATH_SEGMENTS` deep (the page tree's ancestor walks
 * repeat once per level), or if the export's metadata file is larger than `MAX_IMPORT_METADATA_BYTES` (the converter
 * child parses it whole). Each refusal names its limit and only archive-relative paths. The path walk pauses once a
 * slice's budget is spent (`slicer`, import-slices.ts): an archive may hold 10,000 page files.
 */
export async function assertZipArchiveWithinBounds(
  extractDir: string,
  pageFiles: readonly string[],
  slicer: ImportSlicer = new ImportSlicer(),
): Promise<void> {
  assertImportPageCount(pageFiles.length); // wiki-v2 issue 1035: before any per-file work
  for (const absPath of pageFiles) {
    if (slicer.due()) await slicer.pause();
    const rel = importRelativePath(extractDir, absPath);
    if (rel.split('/').length > MAX_IMPORT_PATH_SEGMENTS) {
      throw new ImportTaskFailure(
        `Import failed: '${shown(rel)}' is nested more than ${MAX_IMPORT_PATH_SEGMENTS} levels deep; ` +
          `an import is limited to ${MAX_IMPORT_PATH_SEGMENTS} levels of folders and files`,
      );
    }
  }
  let size: number;
  try {
    const st = await fs.stat(path.join(extractDir, IMPORT_METADATA_FILE));
    if (!st.isFile()) return;
    size = st.size;
  } catch {
    return; // none (an export from elsewhere), or unreadable: `readDocmostMetadata` then reads none either
  }
  if (size > MAX_IMPORT_METADATA_BYTES) {
    throw new ImportTaskFailure(
      `Import failed: '${IMPORT_METADATA_FILE}' is ${formatImportSize(size, true)}; ` +
        `the metadata file of an import is limited to ${formatImportSize(MAX_IMPORT_METADATA_BYTES)}`,
    );
  }
}

/** A failure we have already worded for the user. Its message is shown as is. */
export class ImportTaskFailure extends Error {}

/** A non-HTTP error while handling one page file; `importTaskError` words it with the file's archive path. */
export class ImportFileError extends Error {
  constructor(
    readonly relPath: string,
    readonly cause: unknown,
  ) {
    super('import file error');
  }
}

const ENTRIES = MAX_IMPORT_METADATA_ENTRIES.toLocaleString('en-US'); // the extractor's own literal (import-bounds.ts)
/** Upstream `extractZip`'s own refusals: worded for the user, and path-free. */
const AUTHORED_ARCHIVE_ERRORS = new Set([
  'Import archive exceeds the allowed extracted size limit',
  // wiki-v2 issue 1035: the entry cap (UPSTREAM_MODIFICATIONS §336), which names its limit
  `Import archive has more than ${ENTRIES} files and folders; an import is limited to ${ENTRIES}`,
]);

const TRANSIENT_CODES = new Set(['EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'ENOSPC', 'EIO', 'EBUSY']);

/** A short reason for an error we did not word, from its code only — never its message, which may carry a path. */
function shortReason(err: unknown, file: string | null): string {
  const code = String((err as { code?: unknown })?.code ?? '');
  if (TRANSIENT_CODES.has(code)) return `${file ? 'it' : 'the archive'} could not be read; try again later`;
  if (!file) return 'the archive could not be processed';
  switch (code) {
    case 'ENOENT':
      return 'it is missing from the archive';
    case 'ENAMETOOLONG':
      return 'its path is too long';
    case 'EISDIR':
    case 'ENOTDIR':
      return 'it is not a file';
    case 'ERR_STRING_TOO_LONG':
      return 'it is too large';
    default:
      return 'it could not be imported';
  }
}

/**
 * The error a zip import task fails with. Its message becomes the task's stored `errorMessage`, which the SPA shows,
 * so it is always one we wrote: our HTTP refusals (413/422/503/400) as they are, prefixed with the page's archive path
 * when known; `extractZip`'s own refusals; and for anything else (fs, database, parser errors, whose messages can
 * carry the server's extract path or content) "Import failed: <path>: <reason>", with the raw error logged here only.
 */
export function importTaskError(err: unknown, ctx: { file?: string | null; logger: Pick<Logger, 'error'> }): Error {
  if (err instanceof ImportTaskFailure) return err;
  let file = ctx.file ?? null;
  let cause = err;
  if (err instanceof ImportFileError) {
    file = err.relPath;
    cause = err.cause;
  }
  const where = file ? `${shown(file)}: ` : '';
  if (cause instanceof HttpException) {
    return new ImportTaskFailure(`Import failed: ${where}${httpMessage(cause)}`);
  }
  if (cause instanceof Error && AUTHORED_ARCHIVE_ERRORS.has(cause.message)) {
    return new ImportTaskFailure(`Import failed: ${cause.message}`);
  }
  ctx.logger.error(`IMPORT_TASK_FAILED${file ? ` file=${JSON.stringify(shown(file))}` : ''}`, cause);
  return new ImportTaskFailure(`Import failed: ${where}${shortReason(cause, file)}`);
}

function httpMessage(err: HttpException): string {
  const body = err.getResponse() as string | { message?: unknown };
  const message = typeof body === 'string' ? body : body?.message;
  return Array.isArray(message) ? message.join('; ') : String(message ?? err.message);
}
