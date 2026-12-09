/**
 * wiki-v2 issue 1032 — the Notion zip import's folder-to-page matching, indexed.
 *
 * Fork-owned; used by file-import-task.service.ts (UPSTREAM_MODIFICATIONS §176). Upstream matched each folder that
 * has no page file of its own against EVERY page in `pagesMap` (`for … of pagesMap.entries()`), so an archive with n
 * page files and n such folders cost O(n²) on the engine's main thread. This index answers the same question in O(1)
 * per folder and keeps `pagesMap` exactly as upstream's loop left it.
 *
 * Upstream's rule, kept: for a folder `<parentDir>/<name>` (Notion's stripped name `strippedName`, and its optional
 * partial id "{first4}-{last4}"), the claimed page is the FIRST entry of `pagesMap`, in its current order,
 *   - whose directory is the folder's (`path.dirname(key) === parentDir`), or, for a folder at the archive root
 *     (`parentDir === '.'`), any directory without a `/` (the root itself or a top-level folder: upstream's
 *     `isSameDir`);
 *   - whose page name is `strippedName`;
 *   - and, with a partial id, whose file name ends in a 32-hex id that starts with its prefix and ends with its
 *     suffix (case-insensitive).
 * The claimed page is moved to the folder's `.md` path: deleted and set again, so it goes to the END of `pagesMap`'s
 * order (a later folder may claim it again by its new path, as upstream allowed). Placeholder pages are appended.
 *
 * How: every entry sits in ordered buckets keyed by (directory, name) and, when its file name ends in a full id, by
 * (directory, name, first 4, last 4) — plus the same two keyed without the directory when its directory has no `/`.
 * A bucket is a `Set`, kept in `pagesMap`'s relative order: built in that order, a removal deletes, and a (re)insert
 * appends, exactly as `pagesMap.delete` + `pagesMap.set` move an entry to its end. The bucket's first entry is the
 * answer. Two inputs upstream's loop accepted are never produced by the import, and are refused here with an internal
 * error instead of being answered: a partial id that is not 4 + 4 characters (`extractNotionPartialId` only matches
 * `{4 hex}-{4 hex}`), and a `set` or a move onto a key `pagesMap` already holds (the caller handles only folders whose
 * `.md`/`.html` page is absent).
 *
 * wiki-v2 issue 1053: the move leaves the page with a key no file has (`<folder>.md`), so its body would be read from
 * nowhere and imported empty (every Notion page with sub-pages). The index records, on a page's FIRST claim, the key it
 * held then: the archive file it came from (`sourceOf`). A placeholder page (`set`) has no file and never gets one,
 * even if a later folder claims it. `pagesMap` and the claim order are unchanged.
 */
import * as path from 'path';
import type { ImportSlicer } from './import-slices';

export interface NotionFolderPage {
  /** Notion's stripped page name (`stripNotionID`). */
  name: string;
  /** The page's key in `pagesMap`. */
  filePath: string;
}

const FULL_ID = /[a-f0-9]{32}$/i;
const SEP = '\u0000';

export class NotionFolderIndex<P extends NotionFolderPage> {
  private readonly byDir = new Map<string, Set<string>>();
  private readonly byRoot = new Map<string, Set<string>>();
  /** wiki-v2 issue 1053: a claimed page's archive file (its key at its first claim); null for a placeholder page. */
  private readonly sources = new Map<P, string | null>();
  /** Bucket operations performed (lookups, inserts, removals): what the linear-time spec counts. */
  ops = 0;

  constructor(
    private readonly pagesMap: Map<string, P>,
    fill = true,
  ) {
    if (fill) for (const [key, page] of pagesMap) this.insert(key, page);
  }

  /**
   * wiki-v2 issue 1032: the index of `pagesMap`, built in slices (import-slices.ts) with a turn of the event loop
   * between them: the import's tree build runs on the engine's main thread. Same buckets as the constructor's.
   */
  static async build<P extends NotionFolderPage>(pagesMap: Map<string, P>, slicer: ImportSlicer): Promise<NotionFolderIndex<P>> {
    const index = new NotionFolderIndex(pagesMap, false);
    for (const [key, page] of pagesMap) {
      index.insert(key, page);
      if (slicer.due()) await slicer.pause();
    }
    return index;
  }

  /** `pagesMap.set(key, page)` for a new key (a placeholder page), appended in the index too. */
  set(key: string, page: P): void {
    assertNewKey(this.pagesMap, key);
    this.pagesMap.set(key, page);
    this.insert(key, page);
    this.sources.set(page, null); // wiki-v2 issue 1053: no file behind it
  }

  /**
   * wiki-v2 issue 1053: the archive file a claimed page's content is read from (its key before its first claim), or
   * undefined for a page never claimed (its key is its file) and for a placeholder page (no file).
   */
  sourceOf(page: P): string | undefined {
    return this.sources.get(page) ?? undefined;
  }

  /**
   * Upstream's matching loop for one folder: claims the first matching page (see the header), moves it to `mdPath`
   * (delete + set, as upstream did, with `page.filePath = mdPath`) and returns true; false when no page matches.
   */
  claim(folder: {
    parentDir: string;
    strippedName: string;
    partialId: { prefix: string; suffix: string } | null;
    mdPath: string;
  }): boolean {
    const key = this.findFirst(folder.parentDir, folder.strippedName, folder.partialId);
    if (key === null) return false;
    assertNewKey(this.pagesMap, folder.mdPath);
    const page = this.pagesMap.get(key)!;
    if (!this.sources.has(page)) this.sources.set(page, key); // wiki-v2 issue 1053: the first claim's key is the file
    this.remove(key, page);
    this.pagesMap.delete(key);
    page.filePath = folder.mdPath;
    this.pagesMap.set(folder.mdPath, page);
    this.insert(folder.mdPath, page);
    return true;
  }

  private findFirst(
    parentDir: string,
    name: string,
    partialId: { prefix: string; suffix: string } | null,
  ): string | null {
    if (partialId && (partialId.prefix.length !== 4 || partialId.suffix.length !== 4)) {
      throw new Error('NotionFolderIndex: a partial id must be 4 + 4 characters');
    }
    // As given: upstream compares the partial id with the LOWER-cased full id, so an upper-case one never matches.
    const id = partialId ? `${SEP}${partialId.prefix}${SEP}${partialId.suffix}` : '';
    const buckets = parentDir === '.' ? this.byRoot : this.byDir;
    const bucketKey = parentDir === '.' ? `${name}${id}` : `${parentDir}${SEP}${name}${id}`;
    this.ops++;
    const bucket = buckets.get(bucketKey);
    if (!bucket || bucket.size === 0) return null;
    return bucket.values().next().value as string;
  }

  private keysOf(key: string, page: P): Array<[Map<string, Set<string>>, string]> {
    const dir = path.dirname(key);
    const fileBase = path.basename(key, path.extname(key));
    const full = fileBase.match(FULL_ID)?.[0].toLowerCase();
    const ids = full ? ['', `${SEP}${full.slice(0, 4)}${SEP}${full.slice(-4)}`] : [''];
    const out: Array<[Map<string, Set<string>>, string]> = [];
    for (const id of ids) {
      out.push([this.byDir, `${dir}${SEP}${page.name}${id}`]);
      if (!dir.includes('/')) out.push([this.byRoot, `${page.name}${id}`]);
    }
    return out;
  }

  private insert(key: string, page: P): void {
    for (const [buckets, bucketKey] of this.keysOf(key, page)) {
      this.ops++;
      let bucket = buckets.get(bucketKey);
      if (!bucket) buckets.set(bucketKey, (bucket = new Set()));
      bucket.add(key);
    }
  }

  private remove(key: string, page: P): void {
    for (const [buckets, bucketKey] of this.keysOf(key, page)) {
      this.ops++;
      const bucket = buckets.get(bucketKey);
      if (!bucket) continue;
      bucket.delete(key);
      if (bucket.size === 0) buckets.delete(bucketKey);
    }
  }
}

/** The import never moves or adds a page onto a key `pagesMap` already holds; the index's order would not follow. */
function assertNewKey(pagesMap: ReadonlyMap<string, unknown>, key: string): void {
  if (pagesMap.has(key)) throw new Error('NotionFolderIndex: the key is already in pagesMap');
}
