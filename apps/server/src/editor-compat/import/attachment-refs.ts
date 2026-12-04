/**
 * wiki-v2 issue 1032 — how one imported page's attachment references resolve to archive paths.
 *
 * Fork-owned, loaded by both sides: the converter child (the attachment pass, attachment-rewrite.ts, and the
 * `import-refs` op, import-refs.ts) resolves references with it; the engine applies the aliases a pass returns
 * (`applyCandidateAliases`).
 *
 * `attachmentPathKeys` is upstream's `resolveRelativeAttachmentPath` (import.utils.ts) split in two: the keys it tries,
 * in order, and the first one the map holds. Port upstream changes of that function here (UPSTREAM_MODIFICATIONS §325).
 * The split lets the child collect every key a reference could resolve to without knowing which one the map holds.
 */
import * as path from 'path';

/** A `pageAttachments` entry (the Confluence importer's metadata for one page). */
export interface ImportPageAttachment {
  href: string;
  fileName: string;
  mimeType: string;
}

export interface AttachmentPathKeys {
  /** The keys upstream's resolution tries, in order. */
  keys: string[];
  /** The percent-decoding failed and the raw text was used (upstream logged a warning). */
  malformed: boolean;
}

/** The keys `resolveRelativeAttachmentPath(raw, pageDir, map)` tries, in its order. */
export function attachmentPathKeys(raw: string, pageDir: string): AttachmentPathKeys {
  let mainRel = raw.replace(/^\.?\/+/, '');
  let malformed = false;
  try {
    mainRel = decodeURIComponent(mainRel);
  } catch {
    malformed = true;
  }

  // Confluence Server uses "/download/attachments/..." in HTML but the ZIP
  // stores files under "attachments/...". Strip the "download/" prefix so
  // the path can match candidates from the archive.
  const confluenceStripped = mainRel.replace(/^download\/attachments\//, 'attachments/');

  const fallback = path.normalize(path.join(pageDir, mainRel)).split(path.sep).join('/');

  const keys = [mainRel];
  if (confluenceStripped !== mainRel) keys.push(confluenceStripped);
  keys.push(fallback);
  return { keys, malformed };
}

/**
 * Upstream's `resolveRelativeAttachmentPath`: the first of `attachmentPathKeys(raw, pageDir)` the map holds, or null.
 * `onMalformed` is told when the percent-decoding failed (upstream logged the path; the child logs nothing).
 */
export function resolveAttachmentPath(
  raw: string,
  pageDir: string,
  candidates: { has(key: string): boolean },
  onMalformed?: () => void,
): string | null {
  const { keys, malformed } = attachmentPathKeys(raw, pageDir);
  if (malformed) onMalformed?.();
  for (const key of keys) if (candidates.has(key)) return key;
  return null;
}

/**
 * Applies the aliases the pass added (`ImportAttachmentsResult.candidateAliases`) to the archive's whole map, as
 * upstream's alias loop wrote them into it, so the next pages see them. Only absent keys are set, as upstream did.
 */
export function applyCandidateAliases(
  attachmentCandidates: Map<string, string>,
  aliases: ReadonlyArray<readonly [string, string]>,
): void {
  for (const [key, abs] of aliases) if (!attachmentCandidates.has(key)) attachmentCandidates.set(key, abs);
}
