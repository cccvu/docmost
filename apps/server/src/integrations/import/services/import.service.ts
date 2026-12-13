import {
  BadRequestException,
  Injectable,
  Logger,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { MultipartFile } from '@fastify/multipart';
import * as path from 'path';
import {
  jsonToText,
  tiptapExtensions,
} from '../../../collaboration/collaboration.util';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import {
  generateSlugId,
  sanitizeFileName,
  createByteCountingStream,
} from '../../../common/helpers';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { TiptapTransformer } from '@hocuspocus/transformer';
import * as Y from 'yjs';
// CCC #626 (UPSTREAM_MODIFICATIONS #147): imported Markdown/HTML is converted off the event loop, within fixed bounds.
import {
  type ConversionQueue,
  parseUntrustedContent,
  requestQueue,
  untrustedMarkdownToHtml,
} from '../../../editor-compat/content-parse/content-parse.service';
// CCC #643 (UPSTREAM_MODIFICATIONS #147): what one imported page file may cost the main thread, and honest 413s.
import {
  assertImportHtmlWithinBounds,
  assertImportPageFileSize,
  IMPORT_LIMITS,
  isImportPageFile,
  readImportUpload,
} from '../../../editor-compat/content-parse/import-limits';
import {
  FileTaskStatus,
  FileTaskType,
  getFileTaskFolderPath,
} from '../utils/file.utils';
import { v7 as uuid7 } from 'uuid';
import { StorageService } from '../../storage/storage.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { QueueJob, QueueName } from '../../queue/constants';
import { ModuleRef } from '@nestjs/core';
// CCC #1032 (UPSTREAM_MODIFICATIONS #147): the import pre-pass, the conversion and the page's stored forms run in the
// converter child, never here. CCC #1016: its refusals, the content rules' included, are answered as they are.
import {
  isImportPagePassThrough,
  parseImportPage,
  prepassImportHtml,
} from '../../../editor-compat/import/import-format-engine';
import type { ImportPageOptions } from '../../../editor-compat/import/import-page';
import type { CheckedImportPage } from '../../../editor-compat/import/import-replies';
// CCC #1035 (UPSTREAM_MODIFICATIONS #147): at most one queued or running zip import per user and ten per
// workspace, and a task whose job cannot be queued is marked failed.
import {
  assertImportQueueRoom,
  insertWithinImportQueue,
} from '../../../editor-compat/import/import-admission';
import { markImportTaskFailed } from '../../../editor-compat/import/import-task-failure';
// CCC seam #147: a body that ends inside the file part is the client's fault (400), recognized narrowly
import { uploadEndedEarly, uploadSourceEndedEarly } from '../../../editor-compat/import/import-upload-fault';

// CCC #1032: a single-file import takes its title from a heading of any level (as `extractTitleAndRemoveHeading` below)
const PAGE_TITLE_ANY_LEVEL: ImportPageOptions = { anyHeadingLevel: true };

@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);

  constructor(
    private readonly pageRepo: PageRepo,
    private readonly storageService: StorageService,
    @InjectKysely() private readonly db: KyselyDB,
    @InjectQueue(QueueName.FILE_TASK_QUEUE)
    private readonly fileTaskQueue: Queue,
    private moduleRef: ModuleRef,
  ) {}

  async importPage(
    filePromise: Promise<MultipartFile>,
    userId: string,
    spaceId: string,
    workspaceId: string,
  ) {
    const file = await filePromise;
    const fileBuffer = await readImportUpload(file); // CCC #643: the 413 names the limit; a truncated file fails closed
    const fileExtension = path.extname(file.filename).toLowerCase();
    const fileName = sanitizeFileName(
      path.basename(file.filename, fileExtension),
    );
    if (isImportPageFile(fileExtension)) assertImportPageFileSize(fileBuffer.length, file.filename); // CCC #643: before decoding
    const fileContent = fileBuffer.toString();

    let prosemirrorState = null;
    let createdPage = null;
    let prepared: CheckedImportPage | null = null; // CCC #1032: a Markdown/HTML page's stored forms, built in the child

    // For DOCX, we need the page ID upfront so images can reference it
    const pageId =
      fileExtension === '.docx' || fileExtension === '.pdf'
        ? uuid7()
        : undefined;

    try {
      if (fileExtension.endsWith('.md')) {
        prepared = await this.processMarkdown(fileContent, PAGE_TITLE_ANY_LEVEL); // CCC #1032
      } else if (fileExtension.endsWith('.html')) {
        prepared = await this.processHTML(fileContent, undefined, PAGE_TITLE_ANY_LEVEL); // CCC #1032
      } else if (fileExtension.endsWith('.docx')) {
        prosemirrorState = await this.processDocx(
          fileBuffer,
          workspaceId,
          spaceId,
          pageId,
          userId,
        );
      } else if (fileExtension.endsWith('.pdf')) {
        prosemirrorState = await this.processPdf(
          fileBuffer,
          workspaceId,
          spaceId,
          pageId,
          userId,
        );
      }
    } catch (err) {
      if (isImportPagePassThrough(err)) throw err; // CCC #626, #1016: "too complex" (422), "busy, retry" (503), a content rule (400) or an unattributed import (500), as is
      const message = 'Error processing file content';
      this.logger.error(message, err);
      throw new BadRequestException(message);
    }

    if (!prosemirrorState && !prepared) {
      const message = 'Failed to create ProseMirror state';
      this.logger.error(message);
      throw new BadRequestException(message);
    }

    const { title, prosemirrorJson } = prepared ?? this.extractTitleAndRemoveHeading(
      prosemirrorState,
      { anyHeadingLevel: true },
    );

    const pageTitle = title || fileName;

    if (prosemirrorJson) {
      try {
        const pagePosition = await this.getNewPagePosition(spaceId);

        createdPage = await this.pageRepo.insertPage({
          ...(pageId ? { id: pageId } : {}),
          slugId: generateSlugId(),
          title: pageTitle,
          content: prosemirrorJson,
          textContent: prepared ? prepared.textContent : jsonToText(prosemirrorJson),
          ydoc: prepared ? prepared.ydoc : await this.createYdoc(prosemirrorJson),
          position: pagePosition,
          spaceId: spaceId,
          creatorId: userId,
          workspaceId: workspaceId,
          lastUpdatedById: userId,
        });

        this.logger.debug(
          `Successfully imported "${title}${fileExtension}. ID: ${createdPage.id} - SlugId: ${createdPage.slugId}"`,
        );
      } catch (err) {
        const message = 'Failed to create imported page';
        this.logger.error(message, err);
        throw new BadRequestException(message);
      }
    }

    return createdPage;
  }

  async processMarkdown(markdownInput: string, page?: ImportPageOptions): Promise<any> {
    try {
      // CCC #643: the worker refuses HTML past 2× the per-file cap (422) before any cheerio pass sees it.
      // CCC #1032: one import, one conversion class (import), from its first conversion on.
      const queue = requestQueue({ class: 'import' });
      const html = await untrustedMarkdownToHtml(markdownInput, queue, {
        maxChars: IMPORT_LIMITS.maxMarkdownHtmlChars,
      });
      return this.processHTML(html, queue, page);
    } catch (err) {
      throw err;
    }
  }

  // CCC #626: `queue` — the import's conversion turn; a request's import uses its actor's (the default), import class.
  // CCC #1032: with `page`, the result is the page's stored forms, built in the child (import-format-engine.ts).
  async processHTML(htmlInput: string, queue?: ConversionQueue, page?: ImportPageOptions): Promise<any> {
    try {
      // CCC #643: bound the markup before any DOM pass (a cheap linear count, refused 422 before anything is queued).
      assertImportHtmlWithinBounds(htmlInput, this.logger);
      // CCC #1032: the normalize pass (bounded loader, `normalizeImportHtml`) runs in the converter child; this
      // thread never builds a DOM of the import.
      const conversions = queue ?? requestQueue({ class: 'import' });
      const html = await prepassImportHtml(htmlInput, conversions);
      if (page) return await parseImportPage(html, conversions, page);
      return await parseUntrustedContent(html, 'html', conversions);
    } catch (err) {
      throw err;
    }
  }

  async processDocx(
    fileBuffer: Buffer,
    workspaceId: string,
    spaceId: string,
    pageId: string,
    userId: string,
  ): Promise<any> {
    let DocxImportModule: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      DocxImportModule = require('./../../../ee/document-import/docx-import.service');
    } catch (err) {
      this.logger.error(
        'DOCX import requested but EE module not bundled in this build',
      );
      throw new BadRequestException(
        'This feature requires a valid enterprise license.',
      );
    }

    const docxImportService = this.moduleRef.get(
      DocxImportModule.DocxImportService,
      { strict: false },
    );

    const html = await docxImportService.convertDocxToHtml(
      fileBuffer,
      workspaceId,
      spaceId,
      pageId,
      userId,
    );

    return this.processHTML(html);
  }

  async processPdf(
    fileBuffer: Buffer,
    workspaceId: string,
    spaceId: string,
    pageId: string,
    userId: string,
  ): Promise<any> {
    let PdfImportModule: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      PdfImportModule = require('./../../../ee/document-import/pdf-import.service');
    } catch (err) {
      this.logger.error(
        'PDF import requested but EE module not bundled in this build',
      );
      throw new BadRequestException(
        'This feature requires a valid enterprise license.',
      );
    }

    const pdfImportService = this.moduleRef.get(
      PdfImportModule.PdfImportService,
      { strict: false },
    );

    const html = await pdfImportService.convertPdfToHtml(
      fileBuffer,
      workspaceId,
      spaceId,
      pageId,
      userId,
    );

    return this.processHTML(html);
  }

  async createYdoc(prosemirrorJson: any): Promise<Buffer | null> {
    if (prosemirrorJson) {
      // this.logger.debug(`Converting prosemirror json state to ydoc`);

      const ydoc = TiptapTransformer.toYdoc(
        prosemirrorJson,
        'default',
        tiptapExtensions,
      );

      Y.encodeStateAsUpdate(ydoc);

      return Buffer.from(Y.encodeStateAsUpdate(ydoc));
    }
    return null;
  }

  extractTitleAndRemoveHeading(
    prosemirrorState: any,
    opts?: { anyHeadingLevel?: boolean },
  ) {
    let title: string | null = null;

    const content = prosemirrorState.content ?? [];
    const firstNode = content[0];

    const isTitleHeading =
      firstNode?.type === 'heading' &&
      (opts?.anyHeadingLevel || firstNode.attrs?.level === 1);

    if (isTitleHeading) {
      const headingText = (firstNode.content ?? [])
        .map((node: any) => node.text ?? '')
        .join('')
        .trim();

      if (headingText) {
        title = headingText;
        content.shift();
      }
    }

    // ensure at least one paragraph
    if (content.length === 0) {
      content.push({
        type: 'paragraph',
        content: [],
      });
    }

    return {
      title,
      prosemirrorJson: {
        ...prosemirrorState,
        content,
      },
    };
  }

  async getNewPagePosition(
    spaceId: string,
    parentPageId?: string,
  ): Promise<string> {
    let query = this.db
      .selectFrom('pages')
      .select(['id', 'position'])
      .where('spaceId', '=', spaceId)
      .orderBy('position', (ob) => ob.collate('C').desc())
      .limit(1);

    if (parentPageId) {
      query = query.where('parentPageId', '=', parentPageId);
    } else {
      query = query.where('parentPageId', 'is', null);
    }

    const lastPage = await query.executeTakeFirst();

    if (lastPage) {
      return generateJitteredKeyBetween(lastPage.position, null);
    } else {
      return generateJitteredKeyBetween(null, null);
    }
  }

  async importZip(
    filePromise: Promise<MultipartFile>,
    source: string,
    userId: string,
    spaceId: string,
    workspaceId: string,
  ) {
    const file = await filePromise;

    // CCC #1035: the Confluence importer is part of Docmost's enterprise code, which this build never has
    // (ADR 0035); refuse it here, before any byte is stored, rather than queue a task that cannot run.
    if (source === 'confluence') {
      throw new BadRequestException(
        'Confluence import is not available on this server. Import a Notion export or a zip of Markdown and HTML files instead.',
      );
    }
    // CCC #1035: the cheap queue check, before the upload is streamed (a refusal spends no bytes or storage).
    await assertImportQueueRoom(this.db, { userId, workspaceId });

    const fileExtension = path.extname(file.filename).toLowerCase();
    const fileName = sanitizeFileName(
      path.basename(file.filename, fileExtension),
    );
    const fileNameWithExt = fileName + fileExtension;

    const fileTaskId = uuid7();
    const filePath = `${getFileTaskFolderPath(FileTaskType.Import, workspaceId)}/${fileTaskId}/${fileNameWithExt}`;

    // CCC seam #147: a body that already ended inside the file part is the client's (400), before any byte is stored.
    if (uploadSourceEndedEarly(file.file)) throw uploadEndedEarly();

    // upload file
    const { stream, getBytesRead } = createByteCountingStream(file.file);

    try {
      await this.storageService.upload(filePath, stream);
    } catch (err) {
      // CCC #308: remove any partial object left by a mid-stream abort, then rethrow. `filePath` is a
      // FRESH `fileTaskId` path (never an overwrite), so the object is always one this call created.
      await this.deletePartialImport(filePath, 'aborted import');
      // CCC seam #147: the body ended mid-upload (the parser's own error on the source) → 400; anything else as is.
      if (uploadSourceEndedEarly(file.file)) throw uploadEndedEarly();
      throw err;
    }

    // CCC #308: fail CLOSED on truncation (same class as the attachment upload path). busboy caps
    // the inbound at `fileSize` and sets `.truncated` without erroring the stream, so a >limit import
    // was silently stored at exactly the cap. Delete the truncated object (no fileTasks row yet) and reject.
    if ((file.file as { truncated?: boolean }).truncated) {
      await this.deletePartialImport(filePath, 'truncated import');
      throw new PayloadTooLargeException('File too large');
    }

    const fileSize = getBytesRead();

    // CCC #1035: the queue decision, counted and inserted under the workspace's import lock; when it refuses
    // (or the insert fails), the archive just stored is deleted.
    let fileTask;
    try {
      fileTask = await insertWithinImportQueue(this.db, { userId, workspaceId }, (trx) =>
        trx
      .insertInto('fileTasks')
      .values({
        id: fileTaskId,
        type: FileTaskType.Import,
        source: source,
        status: FileTaskStatus.Processing,
        fileName: fileNameWithExt,
        filePath: filePath,
        fileSize: fileSize,
        fileExt: 'zip',
        creatorId: userId,
        spaceId: spaceId,
        workspaceId: workspaceId,
      })
      .returningAll()
      .executeTakeFirst(),
      );
    } catch (err) {
      await this.deletePartialImport(filePath, 'refused import');
      throw err;
    }

    try {
      await this.fileTaskQueue.add(QueueJob.IMPORT_TASK, {
        fileTaskId: fileTaskId,
      });
    } catch (err) {
      // CCC #1035: a task whose job was never queued would stay `processing` and hold its user's import slot.
      // Mark it failed and delete its archive (a job that was queued after all then finds a failed task and stops).
      this.logger.error(
        `IMPORT_ENQUEUE_FAILED task=${fileTaskId}: ${err instanceof Error ? err.message : err}`,
      );
      await markImportTaskFailed(
        this.db,
        fileTaskId,
        'Import failed: the import could not be queued; try again',
      ).catch((markErr) =>
        this.logger.warn(
          `Failed to mark unqueued import task ${fileTaskId} failed: ${markErr instanceof Error ? markErr.message : markErr}`,
        ),
      );
      await this.deletePartialImport(filePath, 'unqueued import');
      throw new ServiceUnavailableException({
        message: 'The import could not be queued, so nothing was imported. Try again shortly.',
        code: 'import_not_queued',
      });
    }

    return fileTask;
  }

  // CCC #308: best-effort cleanup of the import object this call created (a partial write from an abort,
  // or a truncated object). Non-fatal — the caller still rethrows — but logged rather than swallowed so an
  // orphaned object leaves an operator signal instead of being silently invisible.
  private async deletePartialImport(filePath: string, reason: string): Promise<void> {
    try {
      await this.storageService.delete(filePath);
    } catch (err) {
      this.logger.warn(
        `Failed to clean up ${reason} at ${filePath}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}
