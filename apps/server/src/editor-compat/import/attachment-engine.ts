/**
 * wiki-v2 issue 1032 — the engine side of the zip import's attachment pass.
 *
 * Fork-owned; loaded by import-attachment.service.ts (UPSTREAM_MODIFICATIONS §325). Loads no HTML parser: the pass
 * itself (attachment-rewrite.ts) runs in the converter child process, reached only through `importAttachmentsRunner`
 * (the `import-attachments` op, under the import's conversion turn). The service sends the pass the page's candidate
 * subset (attachment-refs.ts), applies the aliases it returns and performs the uploads it planned (drawio-svg.ts
 * streams a diagram's SVG). The types below are erased at compile time: the engine never loads attachment-rewrite.ts.
 */
import type { LoggerService } from '@nestjs/common';
import { type ConversionQueue, requestQueue, runImportOp } from '../content-parse/content-parse.service';
import { IMPORT_LIMITS } from '../content-parse/import-limits';
import type {
  ImportAttachmentsRequest,
  ImportAttachmentsResult,
  ImportAttachmentUpload,
  ImportAttachmentWarnings,
} from './attachment-rewrite';

export type { ConversionQueue, ImportAttachmentsRequest, ImportAttachmentsResult, ImportAttachmentUpload };
export { applyCandidateAliases, attachmentCandidateSubset } from './attachment-refs';
export { drawioSvgStream } from './drawio-svg';

/** The most characters of HTML the pass may return for one page (the zip loop's Markdown HTML cap). */
export const IMPORT_ATTACHMENTS_MAX_CHARS = IMPORT_LIMITS.maxMarkdownHtmlChars;

/** Runs the attachment pass for one page. `queue` is the import's conversion turn (the zip import's batch queue). */
export type ImportAttachmentsRunner = (
  req: ImportAttachmentsRequest,
  queue?: ConversionQueue,
) => Promise<ImportAttachmentsResult>;

/**
 * THE SEAM: where the pass runs — the converter child's `import-attachments` op, with the same bounds and errors as a
 * conversion (a refusal is 422 `content_too_complex`, the attachment cap's naming its limit). `queue` is the import's
 * turn: the zip import's batch queue; absent, the request's own, import class.
 */
export const importAttachmentsRunner: ImportAttachmentsRunner = async (req, queue) =>
  (await runImportOp('import-attachments', req, queue ?? requestQueue({ class: 'import' }), {
    maxChars: req.maxChars,
  })) as ImportAttachmentsResult;

/** Logs what the pass counted (counts only: never a path or a file name from the archive). */
export function logImportAttachmentWarnings(logger: LoggerService, warnings: ImportAttachmentWarnings): void {
  const parts = Object.entries(warnings).filter(([, n]) => n > 0);
  if (parts.length === 0) return;
  logger.warn(`Import attachments: ${parts.map(([k, n]) => `${k}=${n}`).join(' ')}`);
}
