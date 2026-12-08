/**
 * wiki-v2 issue 1035 — what one zip import may upload: one `ImportBudget` per import (file-import-task.service.ts),
 * charged with each page's planned uploads before the first of them starts (import-attachment.service.ts, §330).
 *
 * Fork-owned; engine side only (the converter child never loads it). Three caps, each worded with its limit:
 *   - bytes per attachment: the editor's upload limit (`FILE_UPLOAD_SIZE_LIMIT`, default `50mb`, i.e. 50 MiB), parsed
 *     once; an invalid value falls back to the same 50 MiB. The whole import is refused, naming the files, rather than
 *     skipping one (messages label binary sizes "MB", as the setting's `50mb` and upstream do);
 *   - uploads per import: `MAX_IMPORT_UPLOADS`;
 *   - bytes per import: `importUploadByteCap` of what the archive unpacked to. A file referenced from N pages is
 *     uploaded N times (an attachment belongs to its page: view, share, delete and move all key on its page), so it is
 *     charged N times; the refusal says so.
 * A Draw.io diagram is stored as an SVG built while it streams, so it is charged its upper bound
 * (`drawioSvgMaxBytes`), never what its files stat to. A file that cannot be stat-ed is charged nothing: its upload
 * then fails, and that failure fails the import.
 *
 * A refusal is an `ImportTaskFailure` thrown outside every upload's catch, so it fails the import, and the import's
 * rollback queues the deletion of every attachment its pages already uploaded.
 */
import * as bytes from 'bytes';
import { promises as fs } from 'fs';
import { formatImportSize, importRelativePath, ImportTaskFailure, shown } from '../content-parse/import-limits';
import {
  IMPORT_UPLOAD_BYTES_RATIO,
  MAX_IMPORT_UPLOAD_BYTES,
  MAX_IMPORT_UPLOADS,
  MIN_IMPORT_UPLOAD_BYTES,
} from './import-bounds';
import type { CheckedImportUpload } from './import-replies';

const DEFAULT_ATTACHMENT_BYTES = 50 * 1024 * 1024; // upstream's FILE_UPLOAD_SIZE_LIMIT default, '50mb'
const DRAWIO_SVG_OVERHEAD = 1024; // the SVG's fixed text (about 300 bytes), with room to spare

/** `FILE_UPLOAD_SIZE_LIMIT` as bytes: a positive safe integer, else (unset or invalid) 50 MiB. */
export function attachmentBytesFromEnv(raw: string | undefined): number {
  const n = bytes.parse(raw ?? '50mb');
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_ATTACHMENT_BYTES;
}

let envAttachmentBytes: number | undefined;
/** Read on the first import, not at load: the environment file may be applied after this module loads. */
function attachmentBytesLimit(): number {
  return (envAttachmentBytes ??= attachmentBytesFromEnv(process.env.FILE_UPLOAD_SIZE_LIMIT));
}

/** The most bytes an import may upload: `ratio` × what its archive unpacked to, within [the floor, the ceiling]. */
export function importUploadByteCap(extractedBytes: number): number {
  const extracted = Number.isFinite(extractedBytes) && extractedBytes > 0 ? extractedBytes : 0;
  return Math.min(MAX_IMPORT_UPLOAD_BYTES, Math.max(MIN_IMPORT_UPLOAD_BYTES, IMPORT_UPLOAD_BYTES_RATIO * extracted));
}

/**
 * The most bytes a Draw.io diagram's SVG can take (drawio-svg.ts): the `.drawio` is UTF-8 round-tripped (an invalid
 * byte becomes U+FFFD, 3 bytes) and then base64-encoded, so at most 4 bytes per byte; the PNG is base64-encoded.
 */
export function drawioSvgMaxBytes(drawioBytes: number, pngBytes: number): number {
  return 4 * drawioBytes + 4 * Math.ceil(pngBytes / 3) + DRAWIO_SVG_OVERHEAD;
}

/** One planned upload as charged: the archive path it is named by, and the most bytes it can store. */
export interface ImportUploadCharge {
  name: string;
  bytes: number;
  /** A Draw.io diagram, charged at its bound. */
  drawio?: boolean;
}

async function sizeOf(abs: string | undefined): Promise<number> {
  if (!abs) return 0;
  try {
    const st = await fs.stat(abs);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export class ImportBudget {
  /** The most bytes one attachment may store. */
  readonly maxAttachmentBytes: number;
  /** The most bytes this import's attachments may store. */
  readonly maxImportBytes: number;
  private uploads = 0;
  private bytes = 0;

  constructor(opts: { extractedBytes?: number; maxAttachmentBytes?: number } = {}) {
    this.maxAttachmentBytes = opts.maxAttachmentBytes ?? attachmentBytesLimit();
    this.maxImportBytes = importUploadByteCap(opts.extractedBytes ?? 0);
  }

  /** Charges a page's planned uploads (`page` and every name archive-relative), sized from the extracted files. */
  async chargeUploads(page: string, extractDir: string, uploads: readonly CheckedImportUpload[]): Promise<void> {
    const charges: ImportUploadCharge[] = [];
    for (const u of uploads) {
      if (u.kind === 'drawio-svg') {
        const bound = drawioSvgMaxBytes(await sizeOf(u.drawioAbs), await sizeOf(u.pngAbs));
        charges.push({ name: importRelativePath(extractDir, u.drawioAbs), bytes: bound, drawio: true });
      } else {
        charges.push({ name: importRelativePath(extractDir, u.abs), bytes: await sizeOf(u.abs) });
      }
    }
    this.charge(page, charges);
  }

  /** Charges one page's uploads, all or nothing: throws an `ImportTaskFailure` naming the limit it would pass. */
  charge(page: string, charges: readonly ImportUploadCharge[]): void {
    const over = charges.filter((c) => c.bytes > this.maxAttachmentBytes);
    if (over.length > 0) {
      const named = over.slice(0, 3).map((c) => {
        const size = formatImportSize(c.bytes, true);
        return `'${shown(c.name)}' (${c.drawio ? `up to ${size} as a diagram image` : size})`;
      });
      const more = over.length > 3 ? `, and ${over.length - 3} more` : '';
      throw new ImportTaskFailure(
        `Import failed: '${shown(page)}' attaches ${named.join(', ')}${more}; ` +
          `each attachment in an import is limited to ${formatImportSize(this.maxAttachmentBytes)}`,
      );
    }
    const uploads = this.uploads + charges.length;
    if (uploads > MAX_IMPORT_UPLOADS) {
      const max = MAX_IMPORT_UPLOADS.toLocaleString('en-US');
      throw new ImportTaskFailure(
        `Import failed: '${shown(page)}' would take this import past ${max} attachment uploads; an import is limited ` +
          `to ${max} attachment uploads, and a file referenced from several pages is uploaded once for each page. ` +
          'Split the export into smaller exports and import them one at a time.',
      );
    }
    const total = charges.reduce((sum, c) => sum + c.bytes, this.bytes);
    if (total > this.maxImportBytes) {
      const cap = formatImportSize(this.maxImportBytes);
      throw new ImportTaskFailure(
        // wiki-v2 issue 1080: the cap named once, with how it was set
        `Import failed: '${shown(page)}' would take this import's attachments past ${cap} ` +
          `(${IMPORT_UPLOAD_BYTES_RATIO} times the archive's unpacked size, at least ` +
          `${formatImportSize(MIN_IMPORT_UPLOAD_BYTES)} and at most ${formatImportSize(MAX_IMPORT_UPLOAD_BYTES)}); ` +
          'a file referenced from several pages counts once for each page. Split the export into smaller exports ' +
          'and import them one at a time.',
      );
    }
    this.uploads = uploads;
    this.bytes = total;
  }
}
