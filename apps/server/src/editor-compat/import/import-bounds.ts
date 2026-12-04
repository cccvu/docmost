/**
 * wiki-v2 issue 1032 — the refusals the import pre-pass raises, as plain errors, and their wording.
 *
 * Fork-owned, with NO imports: the converter child process loads it with the pre-pass (bounded-html.ts,
 * attachment-rewrite.ts, import-prepass.ts) and the engine loads it to word the answer, so neither side pulls in the
 * other's dependencies (the child never loads Nest or the converter pool). The child turns an `ImportBoundError`
 * into a `too_complex` reply carrying its `detail` (and `limit`, for the per-page attachment cap); the engine answers
 * it 422 `content_too_complex` (content-parse.service.ts `settle`), worded by `importBoundMessage`.
 */

/**
 * Which import bound refused the content: `nodes`, `depth` and `chars` are the bounded loader's caps (elements
 * created, open elements at once, characters created) and the output caps; `attachments` is the attachment pass's
 * per-page reference cap.
 */
export type ImportBoundDetail = 'nodes' | 'depth' | 'chars' | 'attachments';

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

/**
 * The answer's message for a bound that names its limit, or undefined for the generic `content_too_complex` text.
 * Only the engine's own wording, from the detail and the number: nothing the child sends is shown as text.
 */
export function importBoundMessage(detail: ImportBoundDetail, limit?: number): string | undefined {
  if (detail !== 'attachments') return undefined;
  const n = Number.isSafeInteger(limit) && (limit as number) > 0 ? (limit as number) : MAX_ATTACHMENT_REFS_PER_PAGE;
  return (
    `An imported page references more than ${n.toLocaleString('en-US')} attachments on one page, so the ` +
    'import was not applied. Split the page into smaller pages and import it again.'
  );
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
