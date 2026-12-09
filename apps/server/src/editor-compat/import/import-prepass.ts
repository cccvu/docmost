/**
 * wiki-v2 issue 1032 — the import pre-pass's work, as functions the converter child process runs.
 *
 * Fork-owned. No Nest and no I/O but the attachment pass's and the metadata read's: the child (content-parse.child.ts
 * / content-parse.ops.ts) requires this module lazily, on the first import op, and dispatches `IMPORT_PREPASS_OPS`
 * (`import-refs`, `import-attachments`, `import-format`, `import-metadata`) with what the engine sends; the engine
 * checks every reply (import-replies.ts) before it uses it. Every DOM is loaded with the bounded
 * loader (`bounded-html.ts`), and every output is checked against the caller's `maxChars` with an O(1) length check.
 * Nothing this module loads may load Nest or the converter pool (content-parse.service.ts): a refusal is a plain
 * `ImportBoundError` (import-bounds.ts), which `opReply` turns into a `too_complex` reply carrying its `detail` (and
 * `limit`); the engine answers it 422 `content_too_complex` (import-prepass.child-safety.spec.ts pins the graph).
 *
 * `runImportFormat` reproduces, exactly, the stages the engine would otherwise run on its main thread:
 *   - single-file import (`ImportService.processHTML`): load → `normalizeImportHtml` → `applyImportAnchors` (#1053) →
 *     `$.html()`;
 *   - zip page (`FileImportTaskService`, after the attachment pass): `formatImportHtml` (page icon, normalize, internal
 *     links to mentions, backlinks) → `.html()`, then the same single-file stage on its output.
 * It calls the real upstream functions (import-formatter.ts); only the loader and the link map's transport differ.
 */
import type { InsertableBacklink } from '@docmost/db/types/entity.types';
import type { OpResult, ParseRequest } from '../content-parse/content-parse.worker';
import type { ChildOpName } from '../content-parse/converter-protocol';
import { formatImportHtml, normalizeImportHtml } from '../../integrations/import/utils/import-formatter';
import { type ImportAttachmentsRequest, runImportAttachments } from './attachment-rewrite';
import { loadImportHtml } from './bounded-html';
import { applyImportAnchors } from './import-anchors';
import { exceedsTagCount, IMPORT_LIMITS, ImportBoundError, importBoundReply } from './import-bounds';
import { type ImportMetadataRequest, runImportMetadata } from './import-metadata';
import { type ImportRefsRequest, runImportRefs } from './import-refs';

/** What a link target page is, as the rewrite reads it (`filePathToPageMetaMap`'s values). */
export interface ImportLinkMeta {
  id: string;
  title: string;
  slugId: string;
}

export interface ImportFormatRequest {
  html: string;
  /** Present for a zip page: the `formatImportHtml` step runs first. Absent for a single-file import. */
  zip?: {
    currentFilePath: string;
    /**
     * The archive's page map, or (what the engine sends) only its entries this page's links resolve to: the
     * attachment pass's `linkTargets` that are pages.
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
}

function withinChars(html: string, maxChars: number): string {
  if (html.length > maxChars) throw new ImportBoundError('chars');
  return html;
}

/**
 * The single-file stage (`ImportService.processHTML`'s pre-pass), on the bounded loader. wiki-v2 issue 1053: then the
 * page's anchors (import-anchors.ts). A zip page reaches this stage once, after `formatImportHtml` rewrote its links to
 * other pages, so the anchor pass runs once on every page (and is idempotent besides).
 */
function normalizeStage(html: string, maxChars: number): string {
  const $ = loadImportHtml(html);
  normalizeImportHtml($, $.root());
  applyImportAnchors($);
  return withinChars($.html() || '', maxChars);
}

/**
 * The `import-format` op. Throws `ImportBoundError` (`detail` nodes, depth or chars; answered 422
 * `content_too_complex`) past a bound; `importHtmlBoundDetail` reads it.
 *
 * A zip page's formatted HTML is held to the tag bound before it is loaded again (`IMPORT_LIMITS.maxHtmlTags`, a
 * `nodes` refusal): the bound `assertImportHtmlWithinBounds` applies to a single-file import in `processHTML`, which
 * a zip page never reaches, so both kinds of import are held to the same tag bound.
 */
export async function runImportFormat(req: ImportFormatRequest): Promise<ImportFormatResult> {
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
  const formattedHtml = withinChars(formatted.html, req.maxChars);
  if (exceedsTagCount(formattedHtml, IMPORT_LIMITS.maxHtmlTags)) throw new ImportBoundError('nodes');
  const html = normalizeStage(formattedHtml, req.maxChars);
  return { html, backlinks: formatted.backlinks, pageIcon: formatted.pageIcon };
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

/** The op's payload when it is an object whose `field` is a string (`html`, or `extractDir`), else null. */
function payloadOf<T>(req: ParseRequest, field: 'html' | 'extractDir' = 'html'): ImportOpPayload<T> | null {
  const payload = (req as { payload?: unknown }).payload as Record<string, unknown> | undefined;
  return payload && typeof payload === 'object' && typeof payload[field] === 'string' ? (payload as ImportOpPayload<T>) : null;
}

/**
 * The import pre-pass ops, as the converter child's op table serves them (content-parse.ops.ts). Each runs one bounded
 * pass over the payload (a DOM pass over its HTML; for `import-metadata`, the export's metadata file); its reply's
 * `result` is the function's return value (structured clone).
 */
export const IMPORT_PREPASS_OPS: Partial<Record<ChildOpName, (req: ParseRequest) => Promise<OpResult>>> = {
  'import-format': async (req) => {
    const payload = payloadOf<ImportFormatRequest>(req);
    if (!payload) return { ok: false, reason: 'invalid' };
    return opReply(() => runImportFormat({ ...payload, maxChars: opMaxChars(req, payload) }));
  },
  'import-refs': async (req) => {
    const payload = payloadOf<ImportRefsRequest>(req);
    if (!payload) return { ok: false, reason: 'invalid' };
    return opReply(async () => runImportRefs(payload));
  },
  'import-metadata': async (req) => {
    const payload = payloadOf<ImportMetadataRequest>(req, 'extractDir');
    if (!payload || !Array.isArray(payload.pageFiles)) return { ok: false, reason: 'invalid' };
    return opReply(() => runImportMetadata(payload));
  },
  'import-attachments': async (req) => {
    const payload = payloadOf<ImportAttachmentsRequest>(req);
    if (!payload) return { ok: false, reason: 'invalid' };
    return opReply(() => runImportAttachments({ ...payload, maxChars: opMaxChars(req, payload) }));
  },
};
