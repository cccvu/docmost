/**
 * wiki-v2 issue 1032 — the archive path an imported page's link points at.
 *
 * Fork-owned, no dependencies but `path` and the anchor rule (import-anchors.ts). Used in the converter child by the
 * link rewrite (`import-formatter.ts` `rewriteInternalLinksToMentionHtml`) and by the attachment pass's link targets
 * (import-refs.ts `linkTargetsOf`), so the targets the engine picks from the archive's page map are the paths the
 * rewrite looks up. Extracted from upstream's `rewriteInternalLinksToMentionHtml` (its warning on a malformed escape
 * dropped: the child logs no content); port upstream changes of that resolution here.
 *
 * wiki-v2 issue 1053: the `#fragment` is split off the RAW href first (so an escaped `%23` stays part of a file name)
 * and resolved separately, as the id the target page gives it (`targetIdFor`). Upstream kept it in the path, so a
 * link with a fragment never matched a page.
 */
import * as path from 'path';
import { decodeFragment, targetIdFor } from './import-anchors';

export interface InternalLink {
  /** The archive-relative path, or null for a same-page `#…` link. */
  path: string | null;
  /** The anchor id on the target page (`targetIdFor` of the decoded fragment), or null without a fragment. */
  anchorId: string | null;
}

/**
 * Where `raw` (an `href` as the DOM reads it) points from the page at `currentFilePath`, or null for a link that is
 * never internal (`http…`, `/api/…`). A malformed percent-escape falls back to the raw text, in the path and in the
 * fragment separately.
 */
export function resolveInternalLink(raw: string, currentFilePath: string): InternalLink | null {
  if (raw.startsWith('http') || raw.startsWith('/api/')) return null;
  const hash = raw.indexOf('#');
  const rawPath = hash < 0 ? raw : raw.slice(0, hash);
  const fragment = hash < 0 ? '' : decodeFragment(raw.slice(hash + 1));
  const anchorId = fragment ? targetIdFor(fragment) : null;
  if (!rawPath) return { path: null, anchorId };
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    // upstream logged it and used the raw path
  }
  return { path: path.join(path.dirname(currentFilePath), decodedPath).replace(/\\/g, '/'), anchorId };
}

/** The archive-relative path of `resolveInternalLink`, or null (never internal, or a same-page `#…` link). */
export function resolveInternalLinkPath(raw: string, currentFilePath: string): string | null {
  return resolveInternalLink(raw, currentFilePath)?.path ?? null;
}
