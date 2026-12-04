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
 * answer. A partial id that is not 4 + 4 characters falls back to upstream's scan (never produced by
 * `extractNotionPartialId`, kept for exact parity), as does every lookup after `set` replaced an existing key.
 */
import * as path from 'path';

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
  /** Bucket operations performed (lookups, inserts, removals, scan steps): what the linear-time spec counts. */
  ops = 0;
  /** Set once `set` replaced an existing key: from then on every lookup is upstream's scan. */
  private scanOnly = false;

  constructor(private readonly pagesMap: Map<string, P>) {
    for (const [key, page] of pagesMap) this.insert(key, page);
  }

  /**
   * `pagesMap.set(key, page)`, kept in the index: a new key (a placeholder page) is appended. Replacing an existing
   * key keeps its place in `pagesMap` but not in a bucket, so the index then answers by upstream's scan for good
   * (the import never does this: it sets a placeholder only for a key `pagesMap` does not have).
   */
  set(key: string, page: P): void {
    if (this.pagesMap.has(key)) {
      this.pagesMap.set(key, page);
      this.scanOnly = true;
      return;
    }
    this.pagesMap.set(key, page);
    this.insert(key, page);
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
    const page = this.pagesMap.get(key)!;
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
    if (this.scanOnly || (partialId && (partialId.prefix.length !== 4 || partialId.suffix.length !== 4))) {
      return this.scan(parentDir, name, partialId);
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

  /** Upstream's own loop (the fallback, see `findFirst`). */
  private scan(parentDir: string, name: string, partialId: { prefix: string; suffix: string } | null): string | null {
    const isSameDir = (fileDir: string) => fileDir === parentDir || (parentDir === '.' && !fileDir.includes('/'));
    for (const [filePath, page] of this.pagesMap.entries()) {
      this.ops++;
      if (!isSameDir(path.dirname(filePath))) continue;
      if (page.name !== name) continue;
      if (!partialId) return filePath;
      const fileBase = path.basename(filePath, path.extname(filePath));
      const fullIdMatch = fileBase.match(FULL_ID);
      if (!fullIdMatch) continue;
      const fullId = fullIdMatch[0].toLowerCase();
      if (!fullId.startsWith(partialId.prefix) || !fullId.endsWith(partialId.suffix)) continue;
      return filePath;
    }
    return null;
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
