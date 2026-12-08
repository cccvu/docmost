/**
 * wiki-v2 issue 1032 (and 1033) — the zip import's attachment pass over one page's HTML, as plain data in and out.
 *
 * Fork-owned. Runs in the converter child process (the `import-attachments` op), never on the engine's main thread:
 * no Nest, no logger, no database or storage. The engine (import-attachment.service.ts `processAttachments`) sends the
 * page's HTML and the archive entries it can reach (the `import-refs` op, import-refs.ts), then performs
 * the uploads this pass PLANS (`uploads`) with upstream's own `uploadWithRetry`, and applies the map aliases it
 * returns (`candidateAliases`) to the archive's whole map so later pages see them, as upstream's loop did.
 *
 * MOVED FROM UPSTREAM. The body of `ImportAttachmentService.processAttachments` (its DOM loop, the Confluence alias
 * loop, the Draw.io pairing `analyzeAttachments` and the size post-pass) lives here now. On an upstream bump, port
 * changes of that method to this file (UPSTREAM_MODIFICATIONS §330). It is the same code with these changes, and the
 * same output but for the one divergence named below (import-golden.spec.ts pins it byte for byte):
 *   - the HTML is loaded with the bounded loader (bounded-html.ts) and the output is capped at `maxChars`;
 *   - a page with more than `maxAttachmentRefs` (5,000) attachment references is refused before any work
 *     (`ImportAttachmentRefsError`, answered 422 `content_too_complex`, naming the limit). Every element the pass would
 *     rewrite is counted, repeats included, because each one costs a DOM move;
 *   - an upload is returned as a descriptor (`ImportAttachmentUpload`) instead of a closure;
 *   - an image's size is read from at most 1 MiB of the file (image-head.ts), once per file, never the whole file;
 *   - a Draw.io diagram's SVG is not built here: the descriptor names the two files and the engine streams the SVG at
 *     upload time (drawio-svg.ts). Whether the `.drawio` file can be read is checked here, as upstream's
 *     `createDrawioSvg` failure decided whether the pair was used;
 *   - `unwrapFromParagraph` is the O(1)-per-move `unwrapNodeFromParagraphs` (paragraph-unwrap.ts);
 *   - the two "which entry has this file / this attachment id" scans over every processed entry (O(references ×
 *     entries)) are a Set and a Map; the size post-pass stats each file once;
 *   - what upstream logged (a malformed path, an unreadable diagram, a size that could not be read) is counted in
 *     `warnings`, which the engine logs without any content.
 * One deliberate divergence in output (wiki-v2 issue 1053): the Draw.io diagrams and the attachments a page never
 * references are appended to the page's `<body>`, where upstream appended them to the document node, after `</html>`.
 * Only a caller passing `pageAttachments` reaches it (the Confluence shape); the confluence-style golden pins it. Keep
 * it when porting §330 changes.
 */
import { promises as fs, constants as fsConstants } from 'fs';
import * as path from 'path';
import { v7 } from 'uuid';
import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { getMimeType } from '../../common/helpers/file.helper';
import { sanitizeFileName } from '../../common/helpers/utils';
import { cleanUrlString } from '../../integrations/import/utils/file.utils';
import { type ImportPageAttachment, resolveAttachmentPath } from './attachment-refs';
import { loadImportHtml } from './bounded-html';
import { IMPORT_LIMITS, ImportBoundError, importBoundMessage, MAX_ATTACHMENT_REFS_PER_PAGE } from './import-bounds';
import { cachedImageSize, type ImageSize } from './image-head';
import { linkTargetsOf } from './import-refs';
import type { KeyFilter } from './key-filter';
import { unwrapNodeFromParagraphs } from './paragraph-unwrap';

export type { ImportPageAttachment };

/** The most attachment references one page may hold (each element the pass rewrites, repeats included). */
export { MAX_ATTACHMENT_REFS_PER_PAGE };

export interface ImportAttachmentsLimits {
  maxAttachmentRefs: number;
}

export const IMPORT_ATTACHMENTS_LIMITS: Readonly<ImportAttachmentsLimits> = Object.freeze({
  maxAttachmentRefs: MAX_ATTACHMENT_REFS_PER_PAGE,
});

/** The `import-attachments` op's input: plain data, structured-clone safe. */
export interface ImportAttachmentsRequest {
  html: string;
  /** The page's archive path (`page.filePath`): references resolve from its directory. */
  pageRelativePath: string;
  extractDir: string;
  pageId: string;
  /**
   * The archive's attachment candidates (archive path → absolute path) this page can reach (attachment-engine.ts
   * `candidateSubset` after the `import-refs` op), or the whole map: the result is the same.
   */
  candidates: Array<[string, string]>;
  /** `getAttachmentFolderPath(AttachmentType.File, fileTask.workspaceId)`: storage paths start with it. */
  attachmentFolder: string;
  pageAttachments?: ImportPageAttachment[];
  isConfluenceImport?: boolean;
  /** The most characters of HTML this op may return (`IMPORT_LIMITS.maxMarkdownHtmlChars`). */
  maxChars: number;
  /**
   * wiki-v2 issue 1032: the attachment ids the engine minted for this page (fresh UUIDv7s, one per upload the page may
   * plan: `maxImportUploads`), taken in order. The engine refuses a reply naming any other id, so the child never
   * chooses which storage object an upload writes. Absent (a direct caller, the specs), the pass mints its own.
   */
  attachmentIds?: string[];
  /**
   * The archive page map's keys (key-filter.ts): the result's `linkTargets` are the page's link targets it may hold.
   * Absent (a caller with no page map), no link targets are returned.
   */
  linkFilter?: KeyFilter;
}

/** One upload the engine performs (upstream's planned closure, as data). */
export type ImportAttachmentUpload =
  | {
      kind: 'file';
      /** The archive file to upload. */
      abs: string;
      storageFilePath: string;
      attachmentId: string;
      fileNameWithExt: string;
      ext: string;
    }
  | {
      /** A Draw.io diagram stored as one SVG built from the two files (drawio-svg.ts). */
      kind: 'drawio-svg';
      drawioAbs: string;
      pngAbs?: string;
      storageFilePath: string;
      attachmentId: string;
      fileName: string;
    };

/** What upstream logged, as counts (the engine logs them, never the paths). */
export interface ImportAttachmentWarnings {
  /** References whose percent-decoding failed (the raw text was used). */
  malformedPaths: number;
  /** Draw.io files that could not be read (the pair is not used). */
  drawioUnreadable: number;
  /** Attachments whose file size could not be read (no size attribute). */
  sizeUnreadable: number;
}

export interface ImportAttachmentsResult {
  html: string;
  /** In upstream's order: the Draw.io SVGs, then each file at its first reference. */
  uploads: ImportAttachmentUpload[];
  /** `linkTargetsOf` the rewritten DOM: the archive paths the page links to that `linkFilter` may hold. */
  linkTargets: string[];
  /** The map entries the Confluence alias loop added, in order. */
  candidateAliases: Array<[string, string]>;
  warnings: ImportAttachmentWarnings;
}

/**
 * One page holds more attachment references than the import allows. A plain error (import-bounds.ts): the engine
 * answers it 422 `content_too_complex` with `importBoundMessage`'s text, which names the limit.
 */
export class ImportAttachmentRefsError extends ImportBoundError {
  constructor(limit: number) {
    super('attachments', limit);
  }

  static text(limit: number): string {
    return importBoundMessage('attachments', limit)!;
  }
}

interface DrawioPair {
  drawioFile?: ImportPageAttachment;
  pngFile?: ImportPageAttachment;
  baseName: string;
}

interface ProcessedEntry {
  attachmentId: string;
  storageFilePath: string;
  apiFilePath: string;
  fileNameWithExt: string;
  abs: string;
}

/** The elements the pass rewrites, the attribute it reads the reference from (in the pass's order). */
const REF_SELECTORS: ReadonlyArray<readonly [string, string]> = [
  ['img', 'src'],
  ['video', 'src'],
  ['audio', 'src'],
  ['div[data-type="attachment"]', 'data-attachment-url'],
  ['a', 'href'],
  ['div[data-type="excalidraw"]', 'data-src'],
  ['div[data-type="drawio"]', 'data-src'],
];

/** Elements whose reference resolves to a candidate: what the pass will rewrite. Throws past the cap. */
function assertAttachmentRefsWithinLimit(
  $: CheerioAPI,
  pageDir: string,
  candidates: { has(key: string): boolean },
  limit: number,
): void {
  let refs = 0;
  for (const [selector, attr] of REF_SELECTORS) {
    for (const el of $(selector).toArray()) {
      const raw = cleanUrlString($(el).attr(attr) ?? '');
      if (!raw || raw.startsWith('http')) continue;
      if (resolveAttachmentPath(raw, pageDir, candidates) === null) continue;
      if (++refs > limit) throw new ImportAttachmentRefsError(limit);
    }
  }
}

/**
 * Upstream's alias loop, computed without touching the map: the entries it adds, in order, and the real file names
 * by archive path. Reads the map plus the aliases added so far, exactly as the loop read the map it was writing.
 */
function planAliases(
  candidates: ReadonlyMap<string, string>,
  pageAttachments: readonly ImportPageAttachment[],
  pageDir: string,
  onMalformed: () => void,
): { aliases: Array<[string, string]>; attachmentNameByRelPath: Map<string, string> } {
  const added = new Map<string, string>();
  const view = {
    has: (key: string) => added.has(key) || candidates.has(key),
    get: (key: string) => (added.has(key) ? added.get(key) : candidates.get(key)),
  };
  // Build a map from resolved archive path → real filename from Confluence
  // metadata. Confluence Server archives often store files under numeric IDs
  // (e.g. "attachments/65601/65602") instead of the original filename.
  // Also register aliases so HTML references using the original filename
  // (e.g. "attachments/pageId/original.mp3") resolve to the numeric path.
  const attachmentNameByRelPath = new Map<string, string>();
  for (const attachment of pageAttachments) {
    const relPath = resolveAttachmentPath(attachment.href, pageDir, view, onMalformed);
    if (relPath && attachment.fileName) {
      attachmentNameByRelPath.set(relPath, attachment.fileName);

      const dir = path.posix.dirname(relPath);
      const aliasKey = `${dir}/${attachment.fileName}`;
      if (!view.has(aliasKey)) {
        added.set(aliasKey, view.get(relPath)!);
        attachmentNameByRelPath.set(aliasKey, attachment.fileName);
      }
    }
  }
  return { aliases: [...added], attachmentNameByRelPath };
}

/** Upstream's `analyzeAttachments` (its debug logs dropped). */
export function analyzeAttachments(
  attachments: readonly ImportPageAttachment[],
  isConfluenceImport?: boolean,
): {
  drawioPairs: Map<string, DrawioPair>;
  skipFiles: Set<string>;
} {
  const drawioPairs = new Map<string, DrawioPair>();
  const skipFiles = new Set<string>();

  if (!isConfluenceImport) {
    return { drawioPairs, skipFiles };
  }

  // Group attachments by type
  const drawioFiles: ImportPageAttachment[] = [];
  const pngByBaseName = new Map<string, ImportPageAttachment[]>();

  const nonDrawioExtensions = new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.svg',
    '.txt',
    '.pdf',
    '.doc',
    '.docx',
    '.xls',
    '.xlsx',
    '.csv',
    '.zip',
    '.tar',
    '.gz',
  ]);

  // Single pass through attachments
  for (const attachment of attachments) {
    const { fileName, mimeType, href } = attachment;
    const fileNameLower = fileName.toLowerCase();

    // Skip temporary files
    if (fileName.endsWith('.tmp') || fileName.includes('~drawio~')) {
      skipFiles.add(href);
      continue;
    }

    // Check for Draw.io files
    if (mimeType === 'application/vnd.jgraph.mxfile') {
      const ext = fileNameLower.substring(fileNameLower.lastIndexOf('.'));
      if (!nonDrawioExtensions.has(ext)) {
        drawioFiles.push(attachment);
      } else {
        //Skipped non-Draw.io file with mxfile MIME.
      }
    }

    if (mimeType === 'image/png' || fileNameLower.endsWith('.png')) {
      const baseNames: string[] = [];

      if (fileName.endsWith('.drawio.png')) {
        // Cloud format: "name.drawio.png" -> base is "name"
        baseNames.push(fileName.slice(0, -11)); // Remove .drawio.png
      } else if (fileName.endsWith('.png')) {
        // Server format: "name.png" -> base is "name"
        baseNames.push(fileName.slice(0, -4)); // Remove .png
      }

      for (const baseName of baseNames) {
        if (!pngByBaseName.has(baseName)) {
          pngByBaseName.set(baseName, []);
        }
        pngByBaseName.get(baseName)!.push(attachment);
      }
    }
  }

  // Match Draw.io files with PNG counterparts
  for (const drawio of drawioFiles) {
    let baseName: string;

    if (drawio.fileName.endsWith('.drawio')) {
      baseName = drawio.fileName.slice(0, -7); // Remove .drawio
    } else {
      // Confluence Server: no extension
      baseName = drawio.fileName;
    }

    const candidatePngs = pngByBaseName.get(baseName) || [];
    let matchingPng: ImportPageAttachment | undefined;

    // Extract the attachment ID from the Draw.io href
    // Format: attachments/16941088/36044817.png -> ID is 36044817
    const drawioIdMatch = drawio.href.match(/\/(\d+)\.\w+$/);
    const drawioId = drawioIdMatch ? drawioIdMatch[1] : null;

    if (drawioId) {
      // Look for PNG with adjacent ID (usually PNG ID = Draw.io ID + small increment)
      // In Confluence, related files often have sequential or near-sequential IDs
      for (const png of candidatePngs) {
        const pngIdMatch = png.href.match(/\/(\d+)\.png$/);
        const pngId = pngIdMatch ? pngIdMatch[1] : null;

        //TODO: should revisit this
        // but seem to be the best option for now
        // to prevent reusing the first drawio preview image if there are more with the same name
        if (pngId && drawioId) {
          const idDiff = Math.abs(parseInt(pngId) - parseInt(drawioId));
          // PNG is usually within ~30 IDs of the Draw.io file
          if (idDiff <= 30) {
            // Verify filename match
            if (
              png.fileName === `${baseName}.drawio.png` ||
              (!drawio.fileName.endsWith('.drawio') && png.fileName === `${baseName}.png`)
            ) {
              matchingPng = png;
              break;
            }
          }
        }
      }
    }

    // Fallback to name-only matching if ID-based matching fails
    if (!matchingPng) {
      for (const png of candidatePngs) {
        if (png.fileName === `${baseName}.drawio.png`) {
          matchingPng = png;
          break;
        }
        if (!drawio.fileName.endsWith('.drawio') && png.fileName === `${baseName}.png`) {
          matchingPng = png;
          break;
        }
      }
    }

    const pair: DrawioPair = {
      drawioFile: drawio,
      pngFile: matchingPng,
      baseName,
    };

    drawioPairs.set(drawio.href, pair);
    skipFiles.add(drawio.href);
    if (matchingPng) {
      skipFiles.add(matchingPng.href);
      // Remove the matched PNG from the candidates to prevent reuse
      const remainingPngs = pngByBaseName.get(baseName)?.filter((png) => png.href !== matchingPng.href);
      if (remainingPngs && remainingPngs.length > 0) {
        pngByBaseName.set(baseName, remainingPngs);
      } else {
        pngByBaseName.delete(baseName);
      }
    }
  }

  return { drawioPairs, skipFiles };
}

async function readable(abs: string): Promise<boolean> {
  try {
    await fs.access(abs, fsConstants.R_OK);
    return (await fs.stat(abs)).isFile();
  } catch {
    return false;
  }
}

/** The `import-attachments` op. Throws `ImportBoundError` past a bound (see the header). */
export async function runImportAttachments(
  req: ImportAttachmentsRequest,
  limits: ImportAttachmentsLimits = IMPORT_ATTACHMENTS_LIMITS,
): Promise<ImportAttachmentsResult> {
  return rewriteImportAttachments(req, new Map(req.candidates), limits);
}

/** wiki-v2 issue 1032: the name an upload is stored under when the archive's name sanitizes to nothing usable. */
export const IMPORT_FALLBACK_FILE_NAME = 'attachment';

/**
 * The stored file name of an imported attachment: upstream's `sanitizeFileName(stem) + ext.toLowerCase()`, unchanged
 * for every name that yields one path segment. wiki-v2 issue 1032: the engine refuses a reply whose name is not one
 * segment (import-replies.ts), so a name that would be empty, `.` or `..` (`aux`, `???`, `...`) is stored under
 * `IMPORT_FALLBACK_FILE_NAME` plus its extension, and an extension holding a separator or NUL, or longer than a
 * file name, is dropped (the whole name is then sanitized), instead of failing the import.
 */
export function importFileName(baseName: string): { fileNameWithExt: string; ext: string } {
  let ext = path.extname(baseName);
  if (/[/\\\0]/.test(ext) || ext.length > 255) ext = '';
  const stem = sanitizeFileName(path.basename(baseName, ext));
  const fileNameWithExt = stem + ext.toLowerCase();
  if (fileNameWithExt === '' || fileNameWithExt === '.' || fileNameWithExt === '..') {
    const keep = ext.length > 1 ? ext : '';
    return { fileNameWithExt: IMPORT_FALLBACK_FILE_NAME + keep.toLowerCase(), ext: keep };
  }
  return { fileNameWithExt, ext };
}

/**
 * The pass over a map the caller owns (`runImportAttachments` passes a copy of `req.candidates`; the subset-parity
 * spec passes a recording map). The map gets the aliases, as upstream's map did.
 */
export async function rewriteImportAttachments(
  req: ImportAttachmentsRequest,
  attachmentCandidates: Map<string, string>,
  limits: ImportAttachmentsLimits = IMPORT_ATTACHMENTS_LIMITS,
): Promise<ImportAttachmentsResult> {
  const { html, pageRelativePath, attachmentFolder, pageAttachments = [], isConfluenceImport } = req;
  const maxChars = Math.min(req.maxChars, IMPORT_LIMITS.maxMarkdownHtmlChars);
  const warnings: ImportAttachmentWarnings = { malformedPaths: 0, drawioUnreadable: 0, sizeUnreadable: 0 };
  const onMalformed = () => void warnings.malformedPaths++;

  const uploads: ImportAttachmentUpload[] = [];
  // wiki-v2 issue 1032: the engine's ids, in order (see `attachmentIds`).
  let nextId = 0;
  const newAttachmentId = (): string => {
    if (!req.attachmentIds) return v7();
    if (nextId >= req.attachmentIds.length) throw new Error('the page planned more uploads than attachment ids sent');
    return req.attachmentIds[nextId++];
  };

  /**
   * Cache keyed by the *relative* path that appears in the HTML.
   * Ensures we upload (and DB-insert) each attachment at most once,
   * even if it's referenced multiple times on the page.
   */
  const processed = new Map<string, ProcessedEntry>();
  const processedAbs = new Set<string>(); // CCC: upstream scanned `processed` for the file
  const processedById = new Map<string, ProcessedEntry>(); // CCC: upstream scanned `processed` for the id

  const pageDir = path.dirname(pageRelativePath);

  // CCC: the aliases are computed first (they touch no file) so the reference cap counts what the pass will resolve;
  // they are written to the map where upstream wrote them, after the Draw.io pairing.
  const { aliases, attachmentNameByRelPath } = planAliases(attachmentCandidates, pageAttachments, pageDir, onMalformed);
  const aliasKeys = new Set(aliases.map(([key]) => key));
  const withAliases = { has: (key: string) => attachmentCandidates.has(key) || aliasKeys.has(key) };

  const $ = loadImportHtml(html);
  assertAttachmentRefsWithinLimit($, pageDir, withAliases, limits.maxAttachmentRefs);

  // Analyze attachments to identify Draw.io pairs
  const { drawioPairs, skipFiles } = analyzeAttachments(pageAttachments, isConfluenceImport);

  // Map to store processed Draw.io SVGs
  const drawioSvgMap = new Map<
    string,
    {
      attachmentId: string;
      apiFilePath: string;
      fileName: string;
    }
  >();

  // Process Draw.io pairs and create combined SVG files
  for (const [drawioHref, pair] of drawioPairs) {
    if (!pair.drawioFile) continue;

    const drawioAbsPath = attachmentCandidates.get(drawioHref);
    if (!drawioAbsPath) continue;

    const pngAbsPath = pair.pngFile ? attachmentCandidates.get(pair.pngFile.href) : undefined;

    // CCC: upstream built the SVG here and skipped the pair when the .drawio file could not be read; the engine now
    // streams the SVG at upload time (drawio-svg.ts), so only the read is checked here.
    if (!(await readable(drawioAbsPath))) {
      warnings.drawioUnreadable++;
      continue;
    }

    // Generate file details - always use "diagram.drawio.svg" as filename
    const attachmentId = newAttachmentId();
    const fileName = 'diagram.drawio.svg';
    const storageFilePath = `${attachmentFolder}/${attachmentId}/${fileName}`;
    const apiFilePath = `/api/files/${attachmentId}/${fileName}`;

    // Upload the SVG file
    uploads.push({ kind: 'drawio-svg', drawioAbs: drawioAbsPath, pngAbs: pngAbsPath, storageFilePath, attachmentId, fileName });

    // Store the mapping for both Draw.io and PNG references
    drawioSvgMap.set(drawioHref, { attachmentId, apiFilePath, fileName });
    if (pair.pngFile) {
      drawioSvgMap.set(pair.pngFile.href, {
        attachmentId,
        apiFilePath,
        fileName,
      });
    }
  }

  // The alias loop's writes (planAliases).
  for (const [key, abs] of aliases) attachmentCandidates.set(key, abs);

  const uploadOnce = (relPath: string): ProcessedEntry => {
    const abs = attachmentCandidates.get(relPath)!;
    const attachmentId = newAttachmentId();

    const realName = attachmentNameByRelPath.get(relPath);
    const baseName = realName || path.basename(abs);
    const { fileNameWithExt, ext } = importFileName(baseName);

    const storageFilePath = `${attachmentFolder}/${attachmentId}/${fileNameWithExt}`;

    const apiFilePath = `/api/files/${attachmentId}/${fileNameWithExt}`;

    uploads.push({ kind: 'file', abs, storageFilePath, attachmentId, fileNameWithExt, ext });

    return {
      attachmentId,
      storageFilePath,
      apiFilePath,
      fileNameWithExt,
      abs,
    };
  };

  /**
   * – Returns cached data if we’ve already processed this path.
   * – Otherwise calls `uploadOnce`, stores the result, and returns it.
   */
  const processFile = (relPath: string): ProcessedEntry => {
    const cached = processed.get(relPath);
    if (cached) return cached;

    const fresh = uploadOnce(relPath);
    processed.set(relPath, fresh);
    processedAbs.add(fresh.abs);
    processedById.set(fresh.attachmentId, fresh);
    return fresh;
  };

  const resolve = (raw: string) => resolveAttachmentPath(raw, pageDir, attachmentCandidates, onMalformed);
  const imageSizes = new Map<string, Promise<ImageSize | undefined>>();

  // image
  for (const imgEl of $('img').toArray()) {
    const $img = $(imgEl);
    const src = cleanUrlString($img.attr('src') ?? '')!;
    if (!src || src.startsWith('http')) continue;

    const relPath = resolve(src);
    if (!relPath) continue;

    // Check if this image is part of a Draw.io pair
    const drawioSvg = drawioSvgMap.get(relPath);
    if (drawioSvg) {
      const $drawio = $('<div>')
        .attr('data-type', 'drawio')
        .attr('data-src', drawioSvg.apiFilePath)
        .attr('data-title', 'diagram')
        .attr('data-width', '100%')
        .attr('data-align', 'center')
        .attr('data-attachment-id', drawioSvg.attachmentId);

      $img.replaceWith($drawio);
      unwrapNodeFromParagraphs($, $drawio);
      continue;
    }

    const { attachmentId, apiFilePath, abs } = processFile(relPath);

    let width = $img.attr('width');
    const height = $img.attr('height');
    const align = $img.attr('data-align') ?? 'center';

    if (!width) {
      const natural = await cachedImageSize(imageSizes, abs); // CCC: at most 1 MiB of the file, once per file
      if (natural) {
        width = height ? String(Math.round((natural.width / natural.height) * Number(height))) : String(natural.width);
      }

      if (!width) {
        width = '600';
      }
    }

    $img
      .attr('src', apiFilePath)
      .attr('data-attachment-id', attachmentId)
      .attr('width', width)
      .attr('height', height)
      .attr('data-align', align);

    unwrapNodeFromParagraphs($, $img);
  }

  // video
  for (const vidEl of $('video').toArray()) {
    const $vid = $(vidEl);
    const src = cleanUrlString($vid.attr('src') ?? '')!;
    if (!src || src.startsWith('http')) continue;

    const relPath = resolve(src);
    if (!relPath) continue;

    const { attachmentId, apiFilePath } = processFile(relPath);

    const width = $vid.attr('width') ?? '100%';
    const align = $vid.attr('data-align') ?? 'center';

    $vid.attr('src', apiFilePath).attr('data-attachment-id', attachmentId).attr('width', width).attr('data-align', align);

    unwrapNodeFromParagraphs($, $vid);
  }

  // audio
  for (const audEl of $('audio').toArray()) {
    const $aud = $(audEl);
    const src = cleanUrlString($aud.attr('src') ?? '')!;
    if (!src || src.startsWith('http')) continue;

    const relPath = resolve(src);
    if (!relPath) continue;

    const { attachmentId, apiFilePath } = processFile(relPath);

    $aud.attr('src', apiFilePath).attr('data-attachment-id', attachmentId);

    unwrapNodeFromParagraphs($, $aud);
  }

  // <div data-type="attachment">
  for (const el of $('div[data-type="attachment"]').toArray()) {
    const $oldDiv = $(el);
    const rawUrl = cleanUrlString($oldDiv.attr('data-attachment-url') ?? '')!;
    if (!rawUrl || rawUrl.startsWith('http')) continue;

    const relPath = resolve(rawUrl);
    if (!relPath) continue;

    const { attachmentId, apiFilePath, abs } = processFile(relPath);
    const fileName = path.basename(abs);
    const mime = getMimeType(abs);

    const $newDiv = $('<div>')
      .attr('data-type', 'attachment')
      .attr('data-attachment-url', apiFilePath)
      .attr('data-attachment-name', fileName)
      .attr('data-attachment-mime', mime)
      .attr('data-attachment-id', attachmentId);

    $oldDiv.replaceWith($newDiv);
    unwrapNodeFromParagraphs($, $newDiv);
  }

  const audioExtensions = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.webm', '.flac', '.aac']);

  // rewrite other attachments via <a>
  for (const aEl of $('a').toArray()) {
    const $a = $(aEl);
    const href = cleanUrlString($a.attr('href') ?? '')!;
    if (!href || href.startsWith('http')) continue;

    const relPath = resolve(href);
    if (!relPath) continue;

    // Check if this is a Draw.io file
    const drawioSvg = drawioSvgMap.get(relPath);
    if (drawioSvg) {
      const $drawio = $('<div>')
        .attr('data-type', 'drawio')
        .attr('data-src', drawioSvg.apiFilePath)
        .attr('data-title', 'diagram')
        .attr('data-width', '100%')
        .attr('data-align', 'center')
        .attr('data-attachment-id', drawioSvg.attachmentId);

      $a.replaceWith($drawio);
      unwrapNodeFromParagraphs($, $drawio);
      continue;
    }

    // Skip files that should be ignored
    if (skipFiles.has(relPath)) {
      $a.remove();
      continue;
    }

    const { attachmentId, apiFilePath, abs } = processFile(relPath);
    const ext = path.extname(relPath).toLowerCase();

    if (ext === '.pdf') {
      const $pdf = $('<div>')
        .attr('data-type', 'pdf')
        .attr('src', apiFilePath)
        .attr('data-attachment-id', attachmentId)
        .attr('width', '800')
        .attr('height', '600');
      $a.replaceWith($pdf);
      unwrapNodeFromParagraphs($, $pdf);
    } else if (ext === '.mp4') {
      const $video = $('<video>')
        .attr('src', apiFilePath)
        .attr('data-attachment-id', attachmentId)
        .attr('width', '100%')
        .attr('data-align', 'center');
      $a.replaceWith($video);
      unwrapNodeFromParagraphs($, $video);
    } else if (audioExtensions.has(ext)) {
      const $audio = $('<audio>').attr('src', apiFilePath).attr('data-attachment-id', attachmentId);
      $a.replaceWith($audio);
      unwrapNodeFromParagraphs($, $audio);
    } else {
      const confAliasName = $a.attr('data-linked-resource-default-alias');
      let attachmentName = path.basename(abs);
      if (confAliasName) attachmentName = confAliasName;

      const $div = $('<div>')
        .attr('data-type', 'attachment')
        .attr('data-attachment-url', apiFilePath)
        .attr('data-attachment-name', attachmentName)
        .attr('data-attachment-mime', getMimeType(abs))
        .attr('data-attachment-id', attachmentId);

      $a.replaceWith($div);
      unwrapNodeFromParagraphs($, $div);
    }
  }

  // excalidraw and drawio
  for (const type of ['excalidraw', 'drawio'] as const) {
    for (const el of $(`div[data-type="${type}"]`).toArray()) {
      const $oldDiv = $(el);
      const rawSrc = cleanUrlString($oldDiv.attr('data-src') ?? '')!;
      if (!rawSrc || rawSrc.startsWith('http')) continue;

      const relPath = resolve(rawSrc);
      if (!relPath) continue;

      const { attachmentId, apiFilePath, abs } = processFile(relPath);
      const fileName = path.basename(abs);

      const width = $oldDiv.attr('data-width') || '600';
      const align = $oldDiv.attr('data-align') || 'center';

      const $newDiv = $('<div>')
        .attr('data-type', type)
        .attr('data-src', apiFilePath)
        .attr('data-title', fileName)
        .attr('data-width', width)
        .attr('data-align', align)
        .attr('data-attachment-id', attachmentId);

      $oldDiv.replaceWith($newDiv);
      unwrapNodeFromParagraphs($, $newDiv);
    }
  }

  // Collect all attachment IDs in the HTML in a single DOM traversal - O(n)
  const usedAttachmentIds = new Set<string>();
  $.root()
    .find('[data-attachment-id]')
    .each((_, el) => {
      const attachmentId = $(el).attr('data-attachment-id');
      if (attachmentId) {
        usedAttachmentIds.add(attachmentId);
      }
    });

  // CCC #1053: the page's <body> (the loader always builds one; the document node only as a fallback)
  const appendTarget = (): Cheerio<AnyNode> => {
    const body = $('body').first();
    return body.length ? body : $.root();
  };

  // Add Draw.io diagrams that weren't referenced in the HTML content
  for (const [drawioHref] of drawioPairs) {
    const drawioSvg = drawioSvgMap.get(drawioHref);
    if (!drawioSvg) continue;

    if (usedAttachmentIds.has(drawioSvg.attachmentId)) {
      continue; // Already in content
    }

    const $drawio = $('<div>')
      .attr('data-type', 'drawio')
      .attr('data-src', drawioSvg.apiFilePath)
      .attr('data-title', 'diagram')
      .attr('data-width', '600')
      .attr('data-align', 'center')
      .attr('data-attachment-id', drawioSvg.attachmentId);

    appendTarget().append($drawio); // CCC #1053: upstream appended to the document node, after </html>
  }

  // Process attachments from the attachment section that weren't referenced in HTML
  // These need to be added as attachment nodes so they get uploaded
  for (const attachment of pageAttachments) {
    const { href, fileName, mimeType } = attachment;

    // Skip temporary files or files that should be ignored
    if (skipFiles.has(href)) {
      continue;
    }

    // Check if this was part of a Draw.io pair that was already handled
    if (drawioSvgMap.has(href)) {
      continue;
    }

    // Resolve the metadata href to the actual archive path
    const resolvedHref = resolve(href);
    if (!resolvedHref) continue;

    // Check if already processed (was referenced in HTML).
    // Inline elements may have been processed under an alias key (original
    // filename) rather than the numeric archive path, so also check whether
    // the underlying absolute file path has already been uploaded.
    const absPath = attachmentCandidates.get(resolvedHref);
    const alreadyProcessed = processed.has(resolvedHref) || (absPath && processedAbs.has(absPath));
    if (alreadyProcessed) {
      continue;
    }

    // This attachment was in the list but not referenced in HTML - add it
    const { attachmentId, apiFilePath, abs } = processFile(resolvedHref);
    const mime = mimeType || getMimeType(abs);

    // Add as attachment node at the end
    const $attachmentDiv = $('<div>')
      .attr('data-type', 'attachment')
      .attr('data-attachment-url', apiFilePath)
      .attr('data-attachment-name', fileName)
      .attr('data-attachment-mime', mime)
      .attr('data-attachment-id', attachmentId);

    appendTarget().append($attachmentDiv); // CCC #1053
  }

  // Post-process DOM elements to add file sizes (upstream ran this after the uploads; the files are the same)
  const sizes = new Map<string, Promise<number | undefined>>(); // CCC: one stat per file
  const sizeOf = (abs: string) => {
    let pending = sizes.get(abs);
    if (!pending) {
      pending = fs.stat(abs).then(
        (stat) => stat.size,
        () => undefined,
      );
      sizes.set(abs, pending);
    }
    return pending;
  };
  const elementsNeedingSize = $('[data-attachment-id]:not([data-attachment-size]):not([data-size])');
  for (const element of elementsNeedingSize.toArray()) {
    const $el = $(element);
    const attachmentId = $el.attr('data-attachment-id');
    if (!attachmentId) continue;

    // Find the corresponding processed file info
    const processedEntry = processedById.get(attachmentId);

    if (processedEntry) {
      const size = await sizeOf(processedEntry.abs);
      if (size === undefined) {
        warnings.sizeUnreadable++;
        continue;
      }
      const sizeStr = size.toString();
      const tagName = $el.prop('tagName')?.toLowerCase();
      // audio and pdf nodes use data-size, attachment nodes use data-attachment-size
      if (tagName === 'audio' || $el.attr('data-type') === 'pdf') {
        $el.attr('data-size', sizeStr);
      } else {
        $el.attr('data-attachment-size', sizeStr);
      }
    }
  }

  const out = $.root().html() || '';
  if (out.length > maxChars) throw new ImportBoundError('chars');

  return {
    html: out,
    uploads,
    linkTargets: req.linkFilter ? linkTargetsOf($, pageRelativePath, req.linkFilter) : [],
    candidateAliases: aliases,
    warnings,
  };
}
