/**
 * wiki-v2 issue 1032 — the archive path an imported page's link points at.
 *
 * Fork-owned, no dependencies but `path`. Used in the converter child by the link rewrite (`import-formatter.ts`
 * `rewriteInternalLinksToMentionHtml`) and by the attachment pass's link targets (import-refs.ts `linkTargetsOf`), so
 * the targets the engine picks from the archive's page map are the paths the rewrite looks up. Extracted unchanged
 * from upstream's `rewriteInternalLinksToMentionHtml` (its warning on a malformed escape dropped: the child logs no
 * content); port upstream changes of that resolution here.
 */
import * as path from 'path';

/**
 * The archive-relative path `raw` (an `href` as the DOM reads it) resolves to from the page at `currentFilePath`, or
 * null for a link that is never internal (`http…`, `/api/…`). A malformed percent-escape falls back to the raw text.
 */
export function resolveInternalLinkPath(raw: string, currentFilePath: string): string | null {
  if (raw.startsWith('http') || raw.startsWith('/api/')) return null;
  let decodedRaw = raw;
  try {
    decodedRaw = decodeURIComponent(raw);
  } catch {
    // upstream logged it and used the raw path
  }
  return path.join(path.dirname(currentFilePath), decodedRaw).replace(/\\/g, '/');
}
