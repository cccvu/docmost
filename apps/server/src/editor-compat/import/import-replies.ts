/**
 * wiki-v2 issue 1032 — the engine's checks on what the converter child returns for an import.
 *
 * Fork-owned; engine side only. The child parses untrusted HTML, so its replies are treated as untrusted too: before
 * the engine acts on one (an upload, a storage key, a row, a map entry), every field is checked against what the engine
 * itself sent, and what the engine can compute itself is computed here, never taken from the reply:
 *   - every file an upload or an alias names is one of the absolute paths the engine sent for this page;
 *   - an attachment id is one the engine minted for this page (a fresh UUIDv7), used once; a file name is one path
 *     segment; the storage key is rebuilt here from the engine's own attachment folder, the id and the name (the
 *     child's is ignored);
 *   - a backlink is from the page the engine named, to a page in the link subset it sent, in its workspace;
 *   - every string and list is within the bound the engine set.
 * A reply that fails a check is refused: `ImportReplyError` (500, "The import could not be processed.", code
 * `import_reply_invalid`), logged as `IMPORT_REPLY_INVALID op=<op> reason=<check>` (never any content). A zip import
 * fails with it, naming the page.
 */
import { InternalServerErrorException, Logger } from '@nestjs/common';

const logger = new Logger('ImportReplies');

/** A converter reply that failed the engine's checks. Answered 500; nothing of it is used. */
export class ImportReplyError extends InternalServerErrorException {
  constructor(
    readonly op: string,
    readonly check: string,
  ) {
    super({ message: 'The import could not be processed.', code: 'import_reply_invalid' }); // wiki-v2 issue 1055: coded
    this.name = 'ImportReplyError';
  }
}

function refuse(op: string, check: string): never {
  logger.error(`IMPORT_REPLY_INVALID op=${op} reason=${check}: refused`);
  throw new ImportReplyError(op, check);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';

/** A UUIDv7 as `uuid`'s `v7()` writes it. */
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The longest file name a storage key may end with (sanitize-filename's 255 bytes, plus the extension). */
const MAX_FILE_NAME_CHARS = 512;

/** One path segment: not empty, not `.`/`..`, no separator, no NUL. */
function isFileName(v: unknown): v is string {
  return isString(v) && v.length > 0 && v.length <= MAX_FILE_NAME_CHARS && v !== '.' && v !== '..' && !/[/\\\0]/.test(v);
}

function stringList(op: string, v: unknown, max: number, check: string): string[] {
  if (!Array.isArray(v) || v.length > max) refuse(op, check);
  for (const item of v) if (!isString(item)) refuse(op, check);
  return v as string[];
}

// ───────────────────────────── import-refs ─────────────────────────────

/**
 * The `import-refs` reply: the page's lookup keys. They are only looked up in the engine's own map, so any string
 * is safe; the count is bounded by the keys the engine's filter was built from, plus its false positives.
 */
export function checkRefsReply(reply: unknown, maxKeys: number): string[] {
  if (!isObject(reply)) refuse('import-refs', 'shape');
  return stringList('import-refs', reply.keys, maxKeys, 'keys');
}

// ───────────────────────────── import-attachments ─────────────────────────────

/** One upload the engine performs, from a checked reply; `storageFilePath` built by the engine. */
export type CheckedImportUpload =
  | { kind: 'file'; abs: string; storageFilePath: string; attachmentId: string; fileNameWithExt: string; ext: string }
  | { kind: 'drawio-svg'; drawioAbs: string; pngAbs?: string; storageFilePath: string; attachmentId: string; fileName: string };

export interface CheckedImportAttachments {
  html: string;
  uploads: CheckedImportUpload[];
  linkTargets: string[];
  candidateAliases: Array<[string, string]>;
  warnings: { malformedPaths: number; drawioUnreadable: number; sizeUnreadable: number };
}

/** The Draw.io SVG's one file name (attachment-rewrite.ts). */
export const DRAWIO_SVG_FILE_NAME = 'diagram.drawio.svg';

/**
 * The most uploads one page's attachment pass may plan: one per sent entry and alias (each archive path is uploaded
 * once), plus one SVG per Draw.io pair. The engine mints this many attachment ids for the page.
 */
export function maxImportUploads(candidates: number, pageAttachments: number): number {
  return candidates + 2 * pageAttachments;
}

/**
 * The `import-attachments` reply, checked against the request the engine sent: `candidates` (the page's subset),
 * `attachmentFolder`, `pageAttachments`, `attachmentIds` (the ids the engine minted; every upload names one of them,
 * once, so the child never chooses which storage object an upload writes), `maxChars`, and the most link targets it
 * may name (`maxLinkTargets`).
 */
export function checkAttachmentsReply(
  reply: unknown,
  sent: {
    candidates: ReadonlyArray<readonly [string, string]>;
    attachmentFolder: string;
    pageAttachments: readonly unknown[];
    attachmentIds: readonly string[];
    maxChars: number;
    maxLinkTargets: number;
  },
): CheckedImportAttachments {
  const op = 'import-attachments';
  if (!isObject(reply)) refuse(op, 'shape');
  if (!isString(reply.html) || reply.html.length > sent.maxChars) refuse(op, 'html');
  const files = new Set(sent.candidates.map(([, abs]) => abs));
  const isSentFile = (v: unknown): v is string => isString(v) && files.has(v);

  const aliases = reply.candidateAliases;
  if (!Array.isArray(aliases) || aliases.length > sent.pageAttachments.length) refuse(op, 'aliases');
  for (const pair of aliases) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isString(pair[0]) || !isSentFile(pair[1])) refuse(op, 'aliases');
  }

  const raw = reply.uploads;
  const maxUploads = maxImportUploads(sent.candidates.length, sent.pageAttachments.length);
  if (!Array.isArray(raw) || raw.length > maxUploads) refuse(op, 'uploads');
  const sentIds = new Set(sent.attachmentIds);
  const ids = new Set<string>();
  const uploads: CheckedImportUpload[] = [];
  for (const u of raw) {
    if (
      !isObject(u) ||
      !isString(u.attachmentId) ||
      !UUID_V7.test(u.attachmentId) ||
      !sentIds.has(u.attachmentId) ||
      ids.has(u.attachmentId)
    ) {
      refuse(op, 'attachment-id');
    }
    const attachmentId = u.attachmentId as string;
    ids.add(attachmentId);
    if (u.kind === 'file') {
      if (!isSentFile(u.abs)) refuse(op, 'file');
      if (!isFileName(u.fileNameWithExt)) refuse(op, 'file-name');
      const ext = u.ext;
      if (!isString(ext) || ext.length > MAX_FILE_NAME_CHARS || /[/\\\0]/.test(ext) || !(u.fileNameWithExt as string).endsWith(ext.toLowerCase())) {
        refuse(op, 'file-ext');
      }
      const fileNameWithExt = u.fileNameWithExt as string;
      uploads.push({
        kind: 'file',
        abs: u.abs as string,
        storageFilePath: `${sent.attachmentFolder}/${attachmentId}/${fileNameWithExt}`,
        attachmentId,
        fileNameWithExt,
        ext: ext as string,
      });
    } else if (u.kind === 'drawio-svg') {
      if (!isSentFile(u.drawioAbs) || (u.pngAbs !== undefined && !isSentFile(u.pngAbs))) refuse(op, 'file');
      if (u.fileName !== DRAWIO_SVG_FILE_NAME) refuse(op, 'file-name');
      uploads.push({
        kind: 'drawio-svg',
        drawioAbs: u.drawioAbs as string,
        ...(u.pngAbs !== undefined ? { pngAbs: u.pngAbs as string } : {}),
        storageFilePath: `${sent.attachmentFolder}/${attachmentId}/${DRAWIO_SVG_FILE_NAME}`,
        attachmentId,
        fileName: DRAWIO_SVG_FILE_NAME,
      });
    } else {
      refuse(op, 'upload-kind');
    }
  }

  const linkTargets = stringList(op, reply.linkTargets, sent.maxLinkTargets, 'link-targets');
  const w = reply.warnings;
  if (!isObject(w)) refuse(op, 'warnings');
  const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : refuse(op, 'warnings'));
  const warnings = {
    malformedPaths: count(w.malformedPaths),
    drawioUnreadable: count(w.drawioUnreadable),
    sizeUnreadable: count(w.sizeUnreadable),
  };
  return {
    html: reply.html as string,
    uploads,
    linkTargets,
    candidateAliases: aliases.map((p) => [p[0], p[1]] as [string, string]),
    warnings,
  };
}

// ───────────────────────────── import-format ─────────────────────────────

export interface CheckedImportFormat {
  html: string;
  backlinks: Array<{ sourcePageId: string; targetPageId: string; workspaceId: string }>;
  pageIcon?: string;
}

/**
 * The `import-format` reply. For a zip page (`zip` set), each backlink is from `sourcePageId`, to a page of the link
 * subset the engine sent, in `workspaceId`; at most one per target page.
 */
export function checkFormatReply(
  reply: unknown,
  sent: {
    maxChars: number;
    zip?: { sourcePageId: string; workspaceId: string; targetPageIds: ReadonlySet<string> };
  },
): CheckedImportFormat {
  const op = 'import-format';
  if (!isObject(reply)) refuse(op, 'shape');
  if (!isString(reply.html) || reply.html.length > sent.maxChars) refuse(op, 'html');
  if (!sent.zip) return { html: reply.html as string, backlinks: [] };
  const { sourcePageId, workspaceId, targetPageIds } = sent.zip;
  const raw = reply.backlinks ?? [];
  if (!Array.isArray(raw) || raw.length > targetPageIds.size) refuse(op, 'backlinks');
  const backlinks: CheckedImportFormat['backlinks'] = [];
  for (const b of raw) {
    if (!isObject(b) || b.sourcePageId !== sourcePageId || b.workspaceId !== workspaceId) refuse(op, 'backlinks');
    if (!isString(b.targetPageId) || !targetPageIds.has(b.targetPageId)) refuse(op, 'backlinks');
    backlinks.push({ sourcePageId, targetPageId: b.targetPageId as string, workspaceId });
  }
  const icon = reply.pageIcon;
  if (icon !== undefined && icon !== null && (!isString(icon) || icon.length > sent.maxChars)) refuse(op, 'page-icon');
  return { html: reply.html as string, backlinks, ...(isString(icon) ? { pageIcon: icon } : {}) };
}

// ───────────────────────────── to-json with `page` (an imported page) ─────────────────────────────

/** The imported page as the engine stores it, from a checked reply. */
export interface CheckedImportPage {
  title: string | null;
  prosemirrorJson: any;
  textContent: string;
  ydoc: Buffer;
}

/**
 * The `to-json` reply of an imported page (import-page.ts `ImportPageResult`). The JSON is what any conversion returns
 * (bounded in the child); the Yjs state is copied into a Buffer only within `maxYdocBytes`, the text within
 * `maxTextChars`.
 */
export function checkPageReply(reply: unknown, sent: { maxYdocBytes: number; maxTextChars: number }): CheckedImportPage {
  const op = 'to-json';
  if (!isObject(reply)) refuse(op, 'shape');
  const { title, content, textContent, ydoc } = reply;
  if (title !== null && (!isString(title) || title.length > sent.maxTextChars)) refuse(op, 'title');
  if (!isObject(content) || content.type !== 'doc' || !Array.isArray(content.content)) refuse(op, 'content');
  if (!isString(textContent) || textContent.length > sent.maxTextChars) refuse(op, 'text');
  // Not `instanceof`: IPC may deserialize the bytes in another realm (the jest specs).
  if (Object.prototype.toString.call(ydoc) !== '[object Uint8Array]') refuse(op, 'ydoc');
  const bytes = ydoc as Uint8Array;
  if (bytes.byteLength === 0 || bytes.byteLength > sent.maxYdocBytes) refuse(op, 'ydoc');
  return {
    title: title as string | null,
    prosemirrorJson: content,
    textContent: textContent as string,
    // A copy on purpose (wiki-v2 issue 1055): the deserialized bytes are a view into the whole IPC message (the page's
    // JSON and text too), so a view here would keep that message alive for as long as the page's Yjs state is held.
    ydoc: Buffer.from(bytes),
  };
}

// ───────────────────────────── import-metadata ─────────────────────────────

/**
 * The `import-metadata` reply: null for no Docmost metadata, else the flat `[key, icon, position, …]` list, at most
 * `maxEntries` entries, every key a string and every value a string or null.
 */
export function checkMetadataReply(reply: unknown, maxEntries: number): Array<string | null> | null {
  const op = 'import-metadata';
  if (!isObject(reply) || typeof reply.docmost !== 'boolean') refuse(op, 'shape');
  if (!reply.docmost) return null;
  const entries = reply.entries;
  if (!Array.isArray(entries) || entries.length % 3 !== 0 || entries.length > 3 * maxEntries) refuse(op, 'entries');
  for (let i = 0; i < entries.length; i += 3) {
    if (!isString(entries[i])) refuse(op, 'entries');
    for (const v of [entries[i + 1], entries[i + 2]]) if (v !== null && !isString(v)) refuse(op, 'entries');
  }
  return entries as Array<string | null>;
}
