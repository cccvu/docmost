/**
 * wiki-v2 issue 1032 — the import pre-pass's DOM work, as pure functions the converter child process runs.
 *
 * Fork-owned. No Nest and no I/O but the attachment pass's reads: the child (content-parse.child.ts /
 * content-parse.ops.ts) requires this module lazily, on the first import op, and dispatches `IMPORT_PREPASS_OPS` (the
 * `import-format` and `import-attachments` ops) with what the engine sends. Every DOM is loaded with the bounded
 * loader (`bounded-html.ts`), and every output is checked against the caller's `maxChars` with an O(1) length check.
 * Nothing this module loads may load Nest or the converter pool (content-parse.service.ts): a refusal is a plain
 * `ImportBoundError` (import-bounds.ts), which `opReply` turns into a `too_complex` reply carrying its `detail` (and
 * `limit`); the engine answers it 422 `content_too_complex` (import-prepass.child-safety.spec.ts pins the graph).
 *
 * `runImportFormat` reproduces, exactly, the stages the engine used to run on its main thread:
 *   - single-file import (`ImportService.processHTML`): load → `normalizeImportHtml` → `$.html()`;
 *   - zip page (`FileImportTaskService`, after the attachment pass): `formatImportHtml` (page icon, normalize, internal
 *     links to mentions, backlinks) → `.html()`, then the same single-file stage on its output.
 * It calls the real upstream functions (import-formatter.ts); only the loader and the link map's transport differ.
 */
import type { InsertableBacklink } from '@docmost/db/types/entity.types';
import type { OpResult, ParseRequest } from '../content-parse/content-parse.worker';
import type { ChildOpName } from '../content-parse/converter-protocol';
import { IMPORT_LIMITS } from '../content-parse/import-caps';
import { formatImportHtml, normalizeImportHtml } from '../../integrations/import/utils/import-formatter';
import { type ImportAttachmentsRequest, runImportAttachments } from './attachment-rewrite';
import { loadImportHtml } from './bounded-html';
import { exceedsTagCount, ImportBoundError, importBoundReply } from './import-bounds';
import { collectLinkTargets, type ImportLinkMeta, linkTargetsSubset } from './link-targets';
import { takePrepassWarnings } from './prepass-log';

export { collectLinkTargets, type ImportLinkMeta, linkTargetsSubset };

export interface ImportFormatRequest {
  html: string;
  /** Present for a zip page: the `formatImportHtml` step runs first. Absent for a single-file import. */
  zip?: {
    currentFilePath: string;
    /**
     * The archive's page map, or (what the engine sends) only its entries this page's links resolve to: the archive
     * paths from `collectLinkTargets(html, currentFilePath)` that are pages.
     */
    links: Array<[string, ImportLinkMeta]>;
    creatorId: string;
    sourcePageId: string;
    workspaceId: string;
    spaceSlug?: string;
  };
  /** The most characters of HTML this op may return. */
  maxChars: number;
}

export interface ImportFormatResult {
  html: string;
  backlinks?: InsertableBacklink[];
  pageIcon?: string;
  /** What the formatter's upstream code logged, counted by context (prepass-log.ts); never any content. */
  warnings?: Record<string, number>;
}

function withinChars(html: string, maxChars: number): string {
  if (html.length > maxChars) throw new ImportBoundError('chars');
  return html;
}

/** The single-file stage (`ImportService.processHTML`'s pre-pass), on the bounded loader. */
function normalizeStage(html: string, maxChars: number): string {
  const $ = loadImportHtml(html);
  normalizeImportHtml($, $.root());
  return withinChars($.html() || '', maxChars);
}

/**
 * The `import-format` op. Throws `ImportBoundError` (`detail` nodes, depth or chars; answered 422
 * `content_too_complex`) past a bound; `importHtmlBoundDetail` reads it.
 *
 * A zip page's formatted HTML is held to the tag bound before it is loaded again (`IMPORT_LIMITS.maxHtmlTags`, a
 * `nodes` refusal): the engine's `processHTML` checked exactly this string with `assertImportHtmlWithinBounds` when
 * the stage ran on its main thread.
 */
export async function runImportFormat(req: ImportFormatRequest): Promise<ImportFormatResult> {
  takePrepassWarnings(); // a fresh count for this op
  if (!req.zip) return { html: normalizeStage(req.html, req.maxChars) };
  const { currentFilePath, links, creatorId, sourcePageId, workspaceId, spaceSlug } = req.zip;
  const formatted = await formatImportHtml({
    html: req.html,
    currentFilePath,
    filePathToPageMetaMap: new Map(links),
    creatorId,
    sourcePageId,
    workspaceId,
    spaceSlug,
  });
  const warnings = takePrepassWarnings();
  const formattedHtml = withinChars(formatted.html, req.maxChars);
  if (exceedsTagCount(formattedHtml, IMPORT_LIMITS.maxHtmlTags)) throw new ImportBoundError('nodes');
  const html = normalizeStage(formattedHtml, req.maxChars);
  const out: ImportFormatResult = { html, backlinks: formatted.backlinks, pageIcon: formatted.pageIcon };
  if (Object.keys(warnings).length > 0) out.warnings = warnings;
  return out;
}

/** One op's answer: its result, or the `too_complex` reply of an `ImportBoundError`; any other error is rethrown. */
async function opReply(run: () => Promise<unknown>): Promise<OpResult> {
  try {
    return { ok: true, result: await run() };
  } catch (err) {
    const bound = importBoundReply(err);
    if (bound) return bound;
    throw err; // classified by the op table (`classifyThrown`: depth, chars, memory, else invalid)
  }
}

/** The output cap for one op: the engine's per-call cap, never past what the payload asks for. */
function opMaxChars(req: ParseRequest, payload: { maxChars?: unknown }): number {
  const asked = typeof payload.maxChars === 'number' ? payload.maxChars : Infinity;
  return Math.min(asked, req.maxChars);
}

type ImportOpPayload<T> = Omit<T, 'maxChars'> & { maxChars?: number };

function payloadOf<T extends { html: string }>(req: ParseRequest): ImportOpPayload<T> | null {
  const payload = (req as { payload?: unknown }).payload as ImportOpPayload<T> | undefined;
  return payload && typeof payload === 'object' && typeof payload.html === 'string' ? payload : null;
}

/**
 * The import pre-pass ops, as the converter child's op table serves them (content-parse.ops.ts
 * `IMPORT_PREPASS_MODULE`). Each runs one bounded DOM pass over the payload's HTML; its reply's `result` is the
 * function's return value (structured clone).
 */
export const IMPORT_PREPASS_OPS: Partial<Record<ChildOpName, (req: ParseRequest) => Promise<OpResult>>> = {
  'import-format': async (req) => {
    const payload = payloadOf<ImportFormatRequest>(req);
    if (!payload) return { ok: false, reason: 'invalid' };
    return opReply(() => runImportFormat({ ...payload, maxChars: opMaxChars(req, payload) }));
  },
  'import-attachments': async (req) => {
    const payload = payloadOf<ImportAttachmentsRequest>(req);
    if (!payload) return { ok: false, reason: 'invalid' };
    return opReply(() => runImportAttachments({ ...payload, maxChars: opMaxChars(req, payload) }));
  },
};
