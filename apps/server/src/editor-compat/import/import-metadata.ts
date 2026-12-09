/**
 * wiki-v2 issue 1032 — a Docmost export's `docmost-metadata.json`, read in the converter child process (the
 * `import-metadata` op).
 *
 * Fork-owned; loaded only by the child (import-prepass.ts). Upstream's `readDocmostMetadata` (import.utils.ts) reads
 * and `JSON.parse`s the whole file on the engine's main thread: up to 16 MiB (the pre-flight cap), about 0.7 s of
 * parsing for contrived content, and a reply of every entry. Here the child parses it and returns only what the zip
 * import reads: for each page path it can look up, the entry's `icon` and `position`.
 *
 * Which keys the import looks up (file-import-task.service.ts): `encodeFilePath(path)` of every page file, and of
 * `<folder>.md` for every folder that holds a page file (a placeholder page, or the page a Notion folder claims). So an
 * entry is returned when its key is a page file's, or is `<folder>.md` (canonically encoded) for such a folder. Every
 * other entry would never be read. An `icon` or `position` that is not a string is returned as absent (an export
 * writes strings; upstream passed anything on).
 *
 * The reply is one flat list (`[key, icon, position, …]`), at most `MAX_IMPORT_METADATA_ENTRIES` entries: every page
 * file of the largest archive the extractor accepts. A file that is not a Docmost export's (unreadable, not JSON, no
 * `source: 'docmost'` with `pages`) is `{ docmost: false }`, as upstream read none.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import {
  IMPORT_METADATA_FILE,
  ImportBoundError,
  MAX_IMPORT_METADATA_BYTES,
  MAX_IMPORT_METADATA_ENTRIES,
} from './import-bounds';

export interface ImportMetadataRequest {
  extractDir: string;
  /** The archive's page files (absolute paths), as `collectMarkdownAndHtmlFiles` listed them. */
  pageFiles: string[];
}

export type ImportMetadataResult = { docmost: false } | { docmost: true; entries: Array<string | null> };

/** Upstream's `encodeFilePath` (import.utils.ts, which loads Nest), unchanged. */
export function encodeImportPath(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** The archive path a canonically encoded key names, or null. */
function decodeKey(key: string): string | null {
  try {
    const decoded = key
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
    return encodeImportPath(decoded) === key ? decoded : null;
  } catch {
    return null;
  }
}

/** The first index in sorted `paths` whose path is >= `prefix`. */
function lowerBound(paths: readonly string[], prefix: string): number {
  let lo = 0;
  let hi = paths.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (paths[mid] < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The `import-metadata` op. Throws `ImportBoundError('metadata', limit)` past `MAX_IMPORT_METADATA_ENTRIES`. */
export async function runImportMetadata(req: ImportMetadataRequest): Promise<ImportMetadataResult> {
  const file = path.join(req.extractDir, IMPORT_METADATA_FILE);
  let metadata: { source?: unknown; pages?: unknown };
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return { docmost: false };
    if (st.size > MAX_IMPORT_METADATA_BYTES) throw new ImportBoundError('chars'); // the engine's pre-flight refused it first
    metadata = JSON.parse(await fs.readFile(file, 'utf-8'));
  } catch (err) {
    if (err instanceof ImportBoundError) throw err;
    return { docmost: false }; // upstream: absent, unreadable or not JSON reads as no metadata
  }
  if (!metadata || metadata.source !== 'docmost' || !metadata.pages) return { docmost: false };
  const pages = metadata.pages as Record<string, unknown>;

  const rels = req.pageFiles.map((abs) => path.relative(req.extractDir, abs).split(path.sep).join('/'));
  const fileKeys = new Set(rels.map(encodeImportPath));
  const sorted = [...rels].sort();
  const holdsPageFile = (folder: string): boolean => {
    const prefix = `${folder}/`;
    const at = lowerBound(sorted, prefix);
    return at < sorted.length && sorted[at].startsWith(prefix);
  };
  const wanted = (key: string): boolean => {
    if (fileKeys.has(key)) return true;
    if (!key.endsWith('.md')) return false;
    const rel = decodeKey(key);
    return rel !== null && holdsPageFile(rel.slice(0, -3));
  };

  const entries: Array<string | null> = [];
  for (const key of Object.keys(pages)) {
    if (!wanted(key)) continue;
    if (entries.length >= 3 * MAX_IMPORT_METADATA_ENTRIES) throw new ImportBoundError('metadata', MAX_IMPORT_METADATA_ENTRIES);
    const entry = pages[key] as { icon?: unknown; position?: unknown } | null;
    const icon = typeof entry?.icon === 'string' ? entry.icon : null;
    const position = typeof entry?.position === 'string' ? entry.position : null;
    entries.push(key, icon, position);
  }
  return { docmost: true, entries };
}
