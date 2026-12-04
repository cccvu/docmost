/**
 * wiki-v2 issue 1032 — the archive path an imported page's link points at.
 *
 * Fork-owned, no dependencies but `path`, so both sides of the import pre-pass can use it: the converter child (the
 * link rewrite in `import-formatter.ts`, which re-exports it) and the engine (which picks the link targets a page
 * needs from the archive's page map, `link-targets.ts`). Extracted unchanged from upstream's
 * `rewriteInternalLinksToMentionHtml`; port upstream changes of that resolution here.
 */
import * as path from 'path';

/**
 * The archive-relative path `raw` (an `href` as the DOM reads it) resolves to from the page at `currentFilePath`, or
 * null for a link that is never internal (`http…`, `/api/…`). A malformed percent-escape falls back to the raw text;
 * `onMalformed` (optional) is told, as upstream logged it.
 */
export function resolveInternalLinkPath(
  raw: string,
  currentFilePath: string,
  onMalformed?: () => void,
): string | null {
  if (raw.startsWith('http') || raw.startsWith('/api/')) return null;
  let decodedRaw = raw;
  try {
    decodedRaw = decodeURIComponent(raw);
  } catch {
    onMalformed?.();
  }
  return path.join(path.dirname(currentFilePath), decodedRaw).replace(/\\/g, '/');
}
