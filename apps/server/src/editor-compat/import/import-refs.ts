/**
 * wiki-v2 issue 1032 — what one imported page can look up in the archive's maps, read from its DOM in the converter
 * child process (the `import-refs` op, and the attachment pass's link targets).
 *
 * Fork-owned; loaded only by the child (import-prepass.ts). The engine never parses a page: it sends the page's HTML
 * with a filter of the map's keys (key-filter.ts), the child loads the HTML with the same bounded loader the passes
 * use (bounded-html.ts) and returns the keys the page can look up that the filter may hold. The engine looks each one
 * up in its real map and sends the pass only the entries found: the per-page subset, never the whole map.
 *
 * Why the subset gives the attachment pass the same answers as the whole map. Every lookup the pass makes
 * (attachment-rewrite.ts) is keyed by:
 *   - a key of `attachmentPathKeys(ref)` for a reference `ref` read from an element's `src`, `href`, `data-src` or
 *     `data-attachment-url` (cleaned with `cleanUrlString`, `http…` skipped), or for a `pageAttachments` href;
 *   - a `pageAttachments` href itself (the Draw.io pairing reads the map with the raw href);
 *   - an alias key `<dir of a key above>/<fileName>` (the Confluence alias loop);
 *   - an `/api/files/<new id>/…` path the pass itself wrote (never an archive path: the id is generated per run).
 * `attachmentLookupKeys` collects the first three from the same DOM the pass loads (every element carrying one of
 * those attributes: a superset of the elements the pass selects, which it only moves and re-attributes), so the
 * subset holds every one of those keys the map holds, and each `has`/`get` answers the same.
 *
 * Link targets (`linkTargetsOf`): the archive paths the page's `href` values resolve to (`resolveInternalLinkPath`),
 * read from the attachment pass's output DOM, which the format op loads again; the formatters before the link
 * rewrite only move or copy existing `href` values.
 */
import * as path from 'path';
import type { CheerioAPI } from 'cheerio';
import { cleanUrlString } from '../../integrations/import/utils/file.utils';
import { attachmentPathKeys, type ImportPageAttachment } from './attachment-refs';
import { loadImportHtml } from './bounded-html';
import { resolveInternalLinkPath } from './internal-link-path';
import { isKeyFilter, type KeyFilter, mayContain } from './key-filter';

/** The attributes the attachment pass reads a file reference from (img/video/audio `src`, `a href`, …). */
const REF_SELECTOR = '[src], [href], [data-src], [data-attachment-url]';
const REF_ATTRS = ['src', 'href', 'data-src', 'data-attachment-url'] as const;

/** The `import-refs` op's input. */
export interface ImportRefsRequest {
  html: string;
  /** The page's archive path: references resolve from its directory. */
  pageRelativePath: string;
  pageAttachments?: ImportPageAttachment[];
  /** The candidate map's keys (key-filter.ts): only keys it may hold are returned. */
  filter: KeyFilter;
}

export interface ImportRefsResult {
  /** The lookup keys the filter may hold, de-duplicated, in first-seen order. */
  keys: string[];
}

/** Every key the attachment pass may look up for this page (see the header), whether or not the map holds it. */
export function attachmentLookupKeys($: CheerioAPI, pageRelativePath: string, pageAttachments: readonly ImportPageAttachment[] = []): Set<string> {
  const pageDir = path.dirname(pageRelativePath);
  const refs = new Set<string>();
  for (const el of $(REF_SELECTOR).toArray()) {
    const attribs = (el as { attribs?: Record<string, string> }).attribs ?? {};
    for (const name of REF_ATTRS) {
      const value = attribs[name];
      if (value === undefined) continue;
      const cleaned = cleanUrlString(value);
      if (!cleaned || cleaned.startsWith('http')) continue;
      refs.add(cleaned);
    }
  }
  const wanted = new Set<string>();
  for (const ref of refs) for (const key of attachmentPathKeys(ref, pageDir).keys) wanted.add(key);
  for (const attachment of pageAttachments) {
    wanted.add(attachment.href);
    for (const key of attachmentPathKeys(attachment.href, pageDir).keys) {
      wanted.add(key);
      if (attachment.fileName) wanted.add(`${path.posix.dirname(key)}/${attachment.fileName}`);
    }
  }
  return wanted;
}

/** The `import-refs` op: the page's lookup keys that `req.filter` may hold. */
export function runImportRefs(req: ImportRefsRequest): ImportRefsResult {
  if (!isKeyFilter(req.filter)) throw new TypeError('import-refs: no key filter');
  const $ = loadImportHtml(req.html);
  const keys: string[] = [];
  for (const key of attachmentLookupKeys($, req.pageRelativePath, req.pageAttachments ?? [])) {
    if (mayContain(req.filter, key)) keys.push(key);
  }
  return { keys };
}

/**
 * The archive paths the page's links point at (each `href` resolved with `resolveInternalLinkPath`, null ones
 * dropped), de-duplicated, in first-seen order; with `filter`, only those it may hold (the page map's keys).
 */
export function linkTargetsOf($: CheerioAPI, currentFilePath: string, filter?: KeyFilter): string[] {
  const seen = new Set<string>();
  for (const el of $('[href]').toArray()) {
    const raw = (el as { attribs?: Record<string, string> }).attribs?.href;
    if (raw === undefined) continue;
    const resolved = resolveInternalLinkPath(raw, currentFilePath);
    if (resolved !== null && (!filter || mayContain(filter, resolved))) seen.add(resolved);
  }
  return [...seen];
}
