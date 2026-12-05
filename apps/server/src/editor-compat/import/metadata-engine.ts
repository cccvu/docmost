/**
 * wiki-v2 issue 1032 — the engine side of the `import-metadata` op: a Docmost export's metadata, parsed in the
 * converter child (import-metadata.ts), as the zip import reads it.
 *
 * Fork-owned; loaded by file-import-task.service.ts (UPSTREAM_MODIFICATIONS §176), in place of upstream's
 * `readDocmostMetadata` (import.utils.ts), which parsed the file on the main thread. The child returns only the entries
 * the import looks up; this rebuilds `pages` from them (in slices), so the import's own reads (`pages[path]?.icon`,
 * `?.position`) are unchanged.
 */
import { type ConversionQueue, runImportOp } from '../content-parse/content-parse.service';
import { MAX_IMPORT_METADATA_ENTRIES } from './import-bounds';
import type { ImportMetadataRequest } from './import-metadata';
import { checkMetadataReply } from './import-replies';
import { ImportSlicer } from './import-slices';

/** An entry as the import reads it. */
export interface ImportPageMetadata {
  icon: string | null;
  position: string | null;
}

/** A Docmost export's metadata, as the import reads it: the entries of the page paths it looks up. */
export interface ImportMetadata {
  pages: Record<string, ImportPageMetadata | undefined>;
}

/**
 * The export's metadata for this archive's pages, or null when it carries none (as `readDocmostMetadata`). `pageFiles`
 * are the archive's page files; `queue` is the import's conversion turn.
 */
export async function readImportMetadata(
  extractDir: string,
  pageFiles: readonly string[],
  queue: ConversionQueue,
  slicer: ImportSlicer = new ImportSlicer(),
): Promise<ImportMetadata | null> {
  const req: ImportMetadataRequest = { extractDir, pageFiles: [...pageFiles] };
  const entries = checkMetadataReply(await runImportOp('import-metadata', req, queue), MAX_IMPORT_METADATA_ENTRIES);
  if (entries === null) return null;
  const pages: ImportMetadata['pages'] = Object.create(null);
  for (let i = 0; i < entries.length; i += 3) {
    pages[entries[i] as string] = { icon: entries[i + 1], position: entries[i + 2] };
    if (slicer.due()) await slicer.pause();
  }
  return { pages };
}
