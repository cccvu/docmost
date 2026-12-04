/**
 * wiki-v2 issue 1032 — the archive files one imported page's attachment pass can look up, read without building a DOM.
 *
 * Fork-owned. Only `path`, parse5's tokenizer (link-targets.ts) and upstream's `cleanUrlString` are loaded, so both
 * sides can call it: the converter child (the attachment pass, attachment-rewrite.ts, resolves every reference with
 * `resolveAttachmentPath`) and the engine (which sends the child only the candidate entries this page can reach,
 * `attachmentCandidateSubset`, instead of copying the archive's whole map once per page).
 *
 * `attachmentPathKeys` is upstream's `resolveRelativeAttachmentPath` (import.utils.ts) split in two: the keys it tries,
 * in order, and the first one the map holds. Port upstream changes of that function here (UPSTREAM_MODIFICATIONS §325).
 * The split lets the engine collect every key a reference could resolve to without knowing which one the map holds.
 *
 * Why the subset gives the pass the same answers as the whole map. Every lookup the pass makes is keyed by:
 *   - a key of `attachmentPathKeys(ref)` for a reference `ref` read from the attributes `src`, `href`, `data-src` or
 *     `data-attachment-url` (cleaned with `cleanUrlString`, `http…` skipped), or for a `pageAttachments` href;
 *   - a `pageAttachments` href itself (the Draw.io pairing reads the map with the raw href);
 *   - an alias key `<dir of a key above>/<fileName>` (the Confluence alias loop);
 *   - an `/api/files/<new id>/…` path the pass itself wrote (never an archive path: the id is generated per run).
 * The subset holds every one of those keys the map holds, so each `has`/`get` answers the same, and the aliases the
 * pass adds are the ones it would add to the whole map. The references are read with the same two tokenizer passes as
 * the link targets (link-targets.ts), a superset of the attributes the DOM holds; an element only contrived markup
 * hides from both passes keeps its original reference instead of becoming an attachment.
 */
import * as path from 'path';
import { cleanUrlString } from '../../integrations/import/utils/file.utils';
import { collectAttributeValuesSliced } from './link-targets';

/** The attributes the attachment pass reads a file reference from (img/video/audio `src`, `a href`, …). */
const REF_ATTRS: ReadonlySet<string> = new Set(['src', 'href', 'data-src', 'data-attachment-url']);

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

/** References resolved between two turns of the event loop (each is a percent-decode and a path normalize). */
const REFS_PER_TURN = 4096;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Every key the attachment pass may look up for this page (see the header), whether or not the map holds it. Runs on
 * the engine's main thread in bounded slices: the tokenizers 64 Ki characters at a time, the attribute values and the
 * references 4,096 at a time, with a turn of the event loop between slices.
 */
export async function attachmentLookupKeys(opts: {
  html: string;
  pageRelativePath: string;
  pageAttachments?: readonly ImportPageAttachment[];
}): Promise<Set<string>> {
  const pageDir = path.dirname(opts.pageRelativePath);
  const wanted = new Set<string>();
  const refs = new Set<string>();
  let n = 0;
  for (const value of await collectAttributeValuesSliced(opts.html, REF_ATTRS)) {
    if (++n % REFS_PER_TURN === 0) await turn();
    const cleaned = cleanUrlString(value);
    if (!cleaned || cleaned.startsWith('http')) continue;
    refs.add(cleaned);
  }
  for (const ref of refs) {
    for (const key of attachmentPathKeys(ref, pageDir).keys) wanted.add(key);
    if (++n % REFS_PER_TURN === 0) await turn();
  }
  for (const attachment of opts.pageAttachments ?? []) {
    wanted.add(attachment.href);
    for (const key of attachmentPathKeys(attachment.href, pageDir).keys) {
      wanted.add(key);
      if (attachment.fileName) wanted.add(`${path.posix.dirname(key)}/${attachment.fileName}`);
    }
    if (++n % REFS_PER_TURN === 0) await turn();
  }
  return wanted;
}

/**
 * The entries of `attachmentCandidates` this page's attachment pass can reach: what the engine sends the child as
 * `candidates`. Linear in the page's HTML (two tokenizer passes) and its `pageAttachments`, never in the map's size.
 */
export async function attachmentCandidateSubset(opts: {
  html: string;
  pageRelativePath: string;
  attachmentCandidates: ReadonlyMap<string, string>;
  pageAttachments?: readonly ImportPageAttachment[];
}): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  let n = 0;
  for (const key of await attachmentLookupKeys(opts)) {
    if (++n % (4 * REFS_PER_TURN) === 0) await turn();
    const abs = opts.attachmentCandidates.get(key);
    if (abs !== undefined) out.push([key, abs]);
  }
  return out;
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
