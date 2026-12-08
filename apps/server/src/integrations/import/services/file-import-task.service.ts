import { Inject, Injectable, Logger } from '@nestjs/common';
import * as path from 'path';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import {
  extractZip,
  FileImportSource,
  FileTaskStatus,
} from '../utils/file.utils';
import { StorageService } from '../../storage/storage.service';
import * as tmp from 'tmp-promise';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { ImportService } from './import.service';
import { promises as fs } from 'fs';
import { generateSlugId } from '../../../common/helpers';
import { v7 } from 'uuid';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { FileTask, InsertablePage } from '@docmost/db/types/entity.types';
// CCC #626 (UPSTREAM_MODIFICATIONS, file-import-task.service.ts): Markdown is converted off the event loop.
import { batchConversion, untrustedMarkdownToHtml } from '../../../editor-compat/content-parse/content-parse.service';
// CCC #643 (UPSTREAM_MODIFICATIONS, file-import-task.service.ts): per-file caps, and messages that name no server path.
import {
  assertImportHtmlWithinBounds,
  assertImportPageCount,
  assertZipArchiveWithinBounds,
  assertZipPageFilesWithinCap,
  IMPORT_LIMITS,
  importTaskError,
  ImportTaskFailure,
} from '../../../editor-compat/content-parse/import-limits';
// CCC #1035: what one import may upload, charged per page before its uploads (editor-compat/import/import-budget.ts)
import { ImportBudget } from '../../../editor-compat/import/import-budget';
// CCC #1035: the import's 30 minutes, enforced in every phase (editor-compat/import/import-deadline.ts)
import { boundImportInsert, ImportDeadline, untilDeadline } from '../../../editor-compat/import/import-deadline';
// CCC #1032 (UPSTREAM_MODIFICATIONS §176): each page's formatting runs in the converter child, the
// backlinks are a bounded set of id pairs, and the Notion folder matching is indexed.
import {
  formatImportPage,
  ImportBacklinkSet,
  parseImportPage,
} from '../../../editor-compat/import/import-format-engine';
import { NotionFolderIndex } from '../../../editor-compat/import/notion-folder-index';
import { readImportMetadata } from '../../../editor-compat/import/metadata-engine';
import {
  buildAttachmentCandidates,
  collectMarkdownAndHtmlFiles,
  encodeFilePath,
  extractNotionPartialId,
  stripNotionID,
} from '../utils/import.utils';
import { executeTx } from '@docmost/db/utils';
import { BacklinkRepo } from '@docmost/db/repos/backlink/backlink.repo';
import { ImportAttachmentService } from './import-attachment.service';
import { ModuleRef } from '@nestjs/core';
import { PageService } from '../../../core/page/services/page.service';
import { ImportPageNode } from '../dto/file-task-dto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EventName } from '../../../common/events/event.contants';
import { AuditEvent, AuditResource } from '../../../common/events/audit-events';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../../integrations/audit/audit.service';
// CCC #716 (UPSTREAM_MODIFICATIONS, file-import-task.service.ts): linear page levels (I1); a rolled-back import queues
// the deletion of the attachments it uploaded (I2).
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { QueueName } from '../../queue/constants';
import { importPageLevels } from '../../../editor-compat/import/import-page-levels';
import { queueRolledBackImportAttachmentDeletion } from '../../../editor-compat/import/import-rollback';
// CCC #1032: the tree build below runs in bounded slices with a turn of the event loop between them
import {
  ImportSlicer,
  sortSliced,
} from '../../../editor-compat/import/import-slices';
// CCC #1051: pages are converted into a spill outside any transaction, then inserted in one short transaction; the
// importer's right is re-checked before it and inside it (editor-compat/import/import-page-spill, import-authz-recheck)
import { createImportPageSpill, disposeImportPageSpill, ImportPageSpill, insertSpilledImportPages } from '../../../editor-compat/import/import-page-spill';
import { assertImporterMayStillImport } from '../../../editor-compat/import/import-authz-recheck';

@Injectable()
export class FileImportTaskService {
  private readonly logger = new Logger(FileImportTaskService.name);

  constructor(
    private readonly storageService: StorageService,
    private readonly importService: ImportService,
    private readonly pageService: PageService,
    private readonly backlinkRepo: BacklinkRepo,
    @InjectKysely() private readonly db: KyselyDB,
    private readonly importAttachmentService: ImportAttachmentService,
    private moduleRef: ModuleRef,
    private eventEmitter: EventEmitter2,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
    // CCC #716 I2: the queue PageService.forceDelete uses for a page's attachment files and rows
    @InjectQueue(QueueName.ATTACHMENT_QUEUE) private readonly attachmentQueue: Queue,
  ) {}

  // CCC #1032: the tree build's slices (editor-compat/import/import-slices.ts); replaced in specs. CCC #1035: a pause
  // past the import's deadline throws its failure (`signal`)
  importSlicer: (signal?: AbortSignal) => ImportSlicer = (signal) => new ImportSlicer(undefined, undefined, signal);
  // CCC #1035: one import run's deadline (editor-compat/import/import-deadline.ts); replaced in specs
  importDeadline = (): ImportDeadline => new ImportDeadline();
  // CCC #1051: the import's page spill (editor-compat/import/import-page-spill.ts); replaced in specs
  importPageSpill = (): Promise<ImportPageSpill> => createImportPageSpill(this.logger);

  // CCC #1035: the run's deadline starts here and its timer is stopped when the run ends
  async processZIpImport(fileTaskId: string): Promise<void> {
    const deadline = this.importDeadline();
    try {
      await this.processZipImportWithin(fileTaskId, deadline);
    } finally {
      deadline.dispose();
    }
  }

  private async processZipImportWithin(fileTaskId: string, deadline: ImportDeadline): Promise<void> {
    const fileTask = await this.db
      .selectFrom('fileTasks')
      .selectAll()
      .where('id', '=', fileTaskId)
      .executeTakeFirst();

    if (!fileTask) {
      this.logger.log(`Import file task with ID ${fileTaskId} not found`);
      return;
    }

    if (fileTask.status === FileTaskStatus.Failed) {
      return;
    }

    if (fileTask.status === FileTaskStatus.Success) {
      this.logger.log('Imported task already processed.');
      return;
    }

    const { path: tmpZipPath, cleanup: cleanupTmpFile } = await tmp.file({
      prefix: 'docmost-import',
      postfix: '.zip',
      discardDescriptor: true,
    });

    const { path: tmpExtractDir, cleanup: cleanupTmpDir } = await tmp.dir({
      prefix: 'docmost-extract-',
      unsafeCleanup: true,
    });

    let extractedBytes = 0; // CCC #1035: bounds what the import may upload
    try {
      const fileStream = await this.storageService.readStream(
        fileTask.filePath,
      );
      // CCC #1035: both stop at the deadline
      await pipeline(fileStream, createWriteStream(tmpZipPath), { signal: deadline.signal });
      extractedBytes = await extractZip(tmpZipPath, tmpExtractDir, deadline.signal);
    } catch (err) {
      await cleanupTmpFile();
      await cleanupTmpDir();

      // CCC #643: never the server's path; CCC #1035: the deadline's failure once it has passed
      throw importTaskError(deadline.failure(err), { logger: this.logger });
    }

    try {
      if (
        fileTask.source === FileImportSource.Generic ||
        fileTask.source === FileImportSource.Notion
      ) {
        await this.processGenericImport({
          extractDir: tmpExtractDir,
          fileTask,
          extractedBytes, // CCC #1035
          deadline, // CCC #1035
        });
      }

      if (fileTask.source === FileImportSource.Confluence) {
        let ConfluenceModule: any;
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          ConfluenceModule = require('./../../../ee/confluence-import/confluence-import.service');
        } catch (err) {
          this.logger.error(
            'Confluence import requested but EE module not bundled in this build',
          );
          // CCC #1035: a worded failure (cleaned up below), never a task left processing with its files behind
          throw new ImportTaskFailure(
            'Import failed: Confluence imports are not supported. Export the space as HTML or Markdown and import that instead.',
          );
        }
        const confluenceImportService = this.moduleRef.get(
          ConfluenceModule.ConfluenceImportService,
          { strict: false },
        );

        await confluenceImportService.processConfluenceImport({
          extractDir: tmpExtractDir,
          fileTask,
        });
      }
      try {
        await this.updateTaskStatus(fileTaskId, FileTaskStatus.Success, null);
        await cleanupTmpFile();
        await cleanupTmpDir();
        // delete stored file on success
        await this.storageService.delete(fileTask.filePath);
      } catch (err) {
        this.logger.error(
          `Failed to delete import file from storage. Task ID: ${fileTaskId}`,
          err,
        );
      }
    } catch (err) {
      await cleanupTmpFile();
      await cleanupTmpDir();

      throw importTaskError(err, { logger: this.logger }); // CCC #643: never the server's path
    }
  }

  async processGenericImport(opts: {
    extractDir: string;
    fileTask: FileTask;
    extractedBytes?: number; // CCC #1035: what the archive unpacked to (extractZip)
    deadline?: ImportDeadline; // CCC #1035: the run's (`processZIpImport`); a caller without one gets a fresh one
  }): Promise<void> {
    const { extractDir, fileTask } = opts;
    const budget = new ImportBudget({ extractedBytes: opts.extractedBytes }); // CCC #1035: one per import
    const deadline = opts.deadline ?? this.importDeadline(); // CCC #1035
    const isNotion = fileTask.source === FileImportSource.Notion;
    const slicer = this.importSlicer(deadline.signal); // CCC #1032: every long loop below pauses once a slice's budget is spent
    const allFiles = await collectMarkdownAndHtmlFiles(extractDir, slicer);
    await assertZipPageFilesWithinCap(extractDir, allFiles); // CCC #643: before the transaction and any upload
    await assertZipArchiveWithinBounds(extractDir, allFiles, slicer); // CCC #1032: path depth, metadata size
    const attachmentCandidates = await buildAttachmentCandidates(extractDir, slicer);
    // CCC #626/#642: the importing user's conversion turn (one key per human), with the batch wait: one busy answer
    // would fail the whole import.
    const conversions = batchConversion(`file-task:${fileTask.id}`, fileTask.creatorId, { signal: deadline.signal }); // CCC #1035: a wait stops at the deadline
    // CCC #1032: the metadata file is parsed in the converter child (editor-compat/import/metadata-engine.ts)
    const docmostMetadata = await readImportMetadata(extractDir, allFiles, conversions, slicer);

    const space = await this.db
      .selectFrom('spaces')
      .select(['slug'])
      .where('id', '=', fileTask.spaceId)
      .executeTakeFirst();

    const pagesMap = new Map<string, ImportPageNode>();

    for (const absPath of allFiles) {
      const relPath = path
        .relative(extractDir, absPath)
        .split(path.sep)
        .join('/'); // normalize to forward-slashes
      const ext = path.extname(relPath).toLowerCase();

      const encodedPath = encodeFilePath(relPath);
      const pageMetadata = docmostMetadata?.pages[encodedPath];

      pagesMap.set(relPath, {
        id: v7(),
        slugId: generateSlugId(),
        name: stripNotionID(path.basename(relPath, ext)),
        content: '',
        parentPageId: null,
        fileExtension: ext,
        filePath: relPath,
        icon: pageMetadata?.icon ?? null,
      });
      if (slicer.due()) await slicer.pause(); // CCC #1032
    }

    // Create placeholder pages for folders without corresponding files
    const foldersWithContent = new Set<string>();

    for (const page of pagesMap.values()) { // CCC #1032: a loop that can pause
      const segments = page.filePath.split('/');
      segments.pop(); // remove filename

      // Build up all folder paths and mark them as having content
      let currentPath = '';
      for (const segment of segments) {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        foldersWithContent.add(currentPath); // All ancestor folders have content
      }
      assertImportPageCount(foldersWithContent.size - 1); // CCC #1035: each folder but a skipped root is a page
      if (slicer.due(segments.length + 1)) await slicer.pause();
    }

    // Determine if there's a single root container folder
    const rootLevelItems = new Set<string>();
    for (const page of pagesMap.values()) { // CCC #1032
      const firstSegment = page.filePath.split('/')[0];
      rootLevelItems.add(firstSegment);
      if (slicer.due()) await slicer.pause();
    }

    // If all files are in a single root folder and no files at root level exist
    let skipRootFolder: string | null = null;
    if (rootLevelItems.size === 1) {
      const onlyRootItem = Array.from(rootLevelItems)[0];
      // Check if this is a folder (not a file at root)
      // CCC #1032: the same first-match scan, as a loop that can pause
      let hasRootFiles = false;
      for (const filePath of pagesMap.keys()) {
        if (!filePath.includes('/')) {
          hasRootFiles = true;
          break;
        }
        if (slicer.due()) await slicer.pause();
      }
      if (!hasRootFiles) {
        skipRootFolder = onlyRootItem;
      }
    }

    // For each folder with content, create a placeholder page if no corresponding .md or .html exists
    // Process folders with partial UUIDs first so they claim their specific files
    // before plain folders (without partial UUIDs) take whatever remains.
    // CCC #1032: upstream's stable sort on a 0/1 key (partial id first) is this stable partition, in one pass
    const sortedFolders: string[] = [];
    const plainFolders: string[] = [];
    for (const folderPath of foldersWithContent) {
      const hasPartial = isNotion && extractNotionPartialId(path.basename(folderPath));
      (hasPartial ? sortedFolders : plainFolders).push(folderPath);
      if (slicer.due()) await slicer.pause();
    }
    for (const folderPath of plainFolders) sortedFolders.push(folderPath);
    // CCC #1032: upstream's first-match scan of pagesMap, indexed (same pages, same order)
    const notionFolders = isNotion
      ? await NotionFolderIndex.build(pagesMap, slicer)
      : null;

    for (const folderPath of sortedFolders) { // CCC #1032: a loop that can pause
      if (slicer.due()) await slicer.pause();
      if (
        skipRootFolder &&
        folderPath?.toLowerCase() === skipRootFolder?.toLowerCase()
      ) {
        continue;
      }

      const mdPath = `${folderPath}.md`;
      const htmlPath = `${folderPath}.html`;

      if (!pagesMap.has(mdPath) && !pagesMap.has(htmlPath)) {
        const folderName = path.basename(folderPath);
        const parentDir = path.dirname(folderPath);

        // Notion no longer adds UUIDs to folder names, but still adds them to files.
        // For duplicate names, Notion adds a partial UUID "{first4}-{last4}" to the folder.
        let matched = false;
        if (isNotion) {
          const partialId = extractNotionPartialId(folderName);
          const strippedFolderName = stripNotionID(folderName);
          // CCC #1032: the first same-directory, same-name page (matching the partial id) in pagesMap
          // order, moved to mdPath (delete + set), in O(1) (editor-compat/import/notion-folder-index.ts)
          matched = notionFolders!.claim({
            parentDir,
            strippedName: strippedFolderName,
            partialId,
            mdPath,
          });
        }

        if (!matched) {
          const encodedMdPath = encodeFilePath(mdPath);
          const placeholderMetadata = docmostMetadata?.pages[encodedMdPath];
          (notionFolders ?? pagesMap).set(mdPath, { // CCC #1032: kept in the index
            id: v7(),
            slugId: generateSlugId(),
            name: stripNotionID(folderName),
            content: '',
            parentPageId: null,
            fileExtension: '.md',
            filePath: mdPath,
            icon: placeholderMetadata?.icon ?? null,
          });
        }
      }
    }

    assertImportPageCount(pagesMap.size); // CCC #1035: placeholders included

    // parent/child linking
    for (const [filePath, page] of pagesMap) { // CCC #1032: a loop that can pause
      const segments = filePath.split('/');
      segments.pop();
      if (slicer.due(segments.length + 1)) await slicer.pause();
      let parentPage = null;
      while (segments.length) {
        const tryMd = segments.join('/') + '.md';
        const tryHtml = segments.join('/') + '.html';
        if (pagesMap.has(tryMd)) {
          parentPage = pagesMap.get(tryMd)!;
          break;
        }
        if (pagesMap.has(tryHtml)) {
          parentPage = pagesMap.get(tryHtml)!;
          break;
        }
        segments.pop();
      }
      if (parentPage) page.parentPageId = parentPage.id;
    }

    // generate position keys
    const siblingsMap = new Map<string | null, ImportPageNode[]>();

    for (const page of pagesMap.values()) { // CCC #1032
      const group = siblingsMap.get(page.parentPageId) ?? [];
      group.push(page);
      siblingsMap.set(page.parentPageId, group);
      if (slicer.due()) await slicer.pause();
    }

    const encodedPathsMap = new Map<string, string>();
    if (docmostMetadata) {
      for (const filePath of pagesMap.keys()) { // CCC #1032
        encodedPathsMap.set(filePath, encodeFilePath(filePath));
        if (slicer.due()) await slicer.pause();
      }
    }

    // Sort siblings by metadata position if available, otherwise alphabetically
    // CCC #1032: `sortSliced` is `siblings.sort(cmp)` (stable, the same order), in slices
    const sortSiblings = async (siblings: ImportPageNode[]) => {
      if (docmostMetadata) {
        await sortSliced(siblings, (a, b) => {
          const posA =
            docmostMetadata.pages[encodedPathsMap.get(a.filePath)]?.position;
          const posB =
            docmostMetadata.pages[encodedPathsMap.get(b.filePath)]?.position;
          if (posA && posB) {
            // Use direct comparison to match PostgreSQL collation 'C' (byte order)
            if (posA < posB) return -1;
            if (posA > posB) return 1;
            return 0;
          }
          return a.name.localeCompare(b.name);
        }, slicer);
      } else {
        await sortSliced(siblings, (a, b) => a.name.localeCompare(b.name), slicer);
      }
    };

    // get root pages
    const rootSibs = siblingsMap.get(null);

    if (rootSibs?.length) {
      await sortSiblings(rootSibs);

      // get first position key from the server
      const nextPosition = await this.pageService.nextPagePosition(
        fileTask.spaceId,
      );

      let prevPos: string | null = null;
      for (const [idx, page] of rootSibs.entries()) { // CCC #1032: a loop that can pause
        if (idx === 0) {
          page.position = nextPosition;
        } else {
          page.position = generateJitteredKeyBetween(prevPos, null);
        }
        prevPos = page.position;
        if (slicer.due()) await slicer.pause();
      }
    }

    // non-root buckets (children & deeper levels)
    for (const [parentId, sibs] of siblingsMap) { // CCC #1032: a loop that can pause
      if (parentId === null) continue; // root already done

      await sortSiblings(sibs);

      let prevPos: string | null = null;
      for (const page of sibs) {
        page.position = generateJitteredKeyBetween(prevPos, null);
        prevPos = page.position;
        if (slicer.due()) await slicer.pause();
      }
    }

    // internal page links
    const filePathToPageMetaMap = new Map<
      string,
      { id: string; title: string; slugId: string }
    >();
    for (const page of pagesMap.values()) { // CCC #1032
      filePathToPageMetaMap.set(page.filePath, {
        id: page.id,
        title: page.name,
        slugId: page.slugId,
      });
      // CCC #1053: a folder-claimed Notion page is also found by its file's path (a real page's key always wins)
      const source = notionFolders?.sourceOf(page);
      if (source && !filePathToPageMetaMap.has(source)) {
        filePathToPageMetaMap.set(source, filePathToPageMetaMap.get(page.filePath)!);
      }
      if (slicer.due()) await slicer.pause();
    }

    // Group pages by level (topological sort for parent-child relationships)
    // CCC #716 I1: the same BFS in linear time (upstream rescanned every page for each page, O(N²)).
    const pagesByLevel = await importPageLevels(pagesMap, slicer); // CCC #1032: in slices

    if (pagesMap.size < 1) return;

    // Process pages level by level sequentially to respect foreign key constraints
    // CCC #1032: compact, de-duplicated id pairs; past 1,000,000 the import fails before it commits
    const allBacklinks = new ImportBacklinkSet(
      Array.from(pagesMap.values(), (page) => page.id),
    );
    const validPageIds = new Set<string>();
    const pageTitles = new Map<string, string>();
    let totalPagesProcessed = 0;

    // Sort levels to process in order
    const sortedLevels = Array.from(pagesByLevel.keys()).sort((a, b) => a - b);

    let currentFile: string | null = null; // CCC #643: the page a failure names
    const attempted = new Set<string>(); // CCC #716 I2: pages whose attachments were uploaded (committed outside trx)
    let committed = false; // CCC #716 I2
    let txBodyFinished = false; // CCC #716 I2: set as the callback's last statement; a failure after it may have committed
    let spill: ImportPageSpill | undefined; // CCC #1051

    try {
      spill = await this.importPageSpill(); // CCC #1051: phase 1 converts every page into the spill, in no transaction
      { // CCC #1051: no transaction is open in this block
        // Process pages level by level sequentially within the transaction
        for (const level of sortedLevels) {
          const levelPages = pagesByLevel.get(level)!;

          for (const [filePath, page] of levelPages) {
            deadline.check(); // CCC #1035
            // CCC #1053: a folder-claimed Notion page's key (`<folder>.md`) has no file: read its claimed file
            const src = notionFolders?.sourceOf(page) ?? filePath;
            currentFile = src;
            const absPath = path.join(extractDir, src);
            let content = '';

            // Check if file exists (placeholder pages won't have physical files)
            try {
              await fs.access(absPath);
              content = await fs.readFile(absPath, 'utf-8');

              if (page.fileExtension.toLowerCase() === '.md') {
                content = await untrustedMarkdownToHtml(content, conversions, {
                  maxChars: IMPORT_LIMITS.maxMarkdownHtmlChars,
                });
              }
            } catch (err: any) {
              if (err?.code === 'ENOENT') {
                // Use empty content, title will be the folder name
                content = '';
              } else {
                throw err;
              }
            }

            assertImportHtmlWithinBounds(content, this.logger); // CCC #643: before the first DOM pass
            attempted.add(page.id); // CCC #716 I2
            // CCC #1032: the attachment pass and the formatting run in the converter child (the import's
            // turn); this thread performs the uploads and sends each pass only the map entries the page reaches
            const { html: htmlContent, linkTargets } =
              await this.importAttachmentService.rewriteAttachments({
                html: content,
                pageRelativePath: src, // CCC #1053
                extractDir,
                pageId: page.id,
                fileTask,
                attachmentCandidates,
                conversions,
                linkTargetMap: filePathToPageMetaMap,
                budget, // CCC #1035
                signal: deadline.signal, // CCC #1035: each upload stops at the deadline
              });

            const { html, backlinks, pageIcon } = await formatImportPage({
              html: htmlContent,
              linkTargets,
              currentFilePath: src, // CCC #1053
              filePathToPageMetaMap: filePathToPageMetaMap,
              creatorId: fileTask.creatorId,
              sourcePageId: page.id,
              workspaceId: fileTask.workspaceId,
              spaceSlug: space?.slug,
              queue: conversions,
            });

            // CCC #1032: converted in the child with its title, text and Yjs state (import-format-engine.ts)
            const { title, prosemirrorJson, textContent, ydoc } =
              await parseImportPage(html, conversions);

            const insertablePage: InsertablePage = {
              id: page.id,
              slugId: page.slugId,
              title: title || page.name,
              icon: page.icon || pageIcon || null,
              content: prosemirrorJson,
              textContent,
              ydoc,
              position: page.position!,
              spaceId: fileTask.spaceId,
              workspaceId: fileTask.workspaceId,
              creatorId: fileTask.creatorId,
              lastUpdatedById: fileTask.creatorId,
              parentPageId: page.parentPageId,
            };

            await spill.append(src, insertablePage); // CCC #1051: inserted in phase 2; #1053: a failure names the file

            // Track valid page IDs, titles, and collect backlinks
            validPageIds.add(insertablePage.id);
            pageTitles.set(insertablePage.id, insertablePage.title);
            allBacklinks.add(backlinks); // CCC #1032
            totalPagesProcessed++;

            // Log progress periodically
            if (totalPagesProcessed % 50 === 0) {
              this.logger.debug(`Processed ${totalPagesProcessed} pages...`);
            }
          }
        }
        currentFile = null; // CCC #1051
      }
      // CCC #1051: re-checked before the inserts; CCC #1035: its PDP wait ends at the deadline
      await untilDeadline(assertImporterMayStillImport(this.moduleRef, this.db, fileTask), deadline.signal);
      deadline.assertInsertMayStart(); // CCC #1035: never with less than a minute left
      await executeTx(this.db, async (trx) => {
        // CCC #1035: statement and lock timeouts; at the deadline the running statement is cancelled (until released)
        const releaseInsert = await boundImportInsert(trx, deadline, this.db);
        // CCC #1051: phase 2, the import's only transaction: the spilled rows (root positions rebuilt here) and backlinks
        await insertSpilledImportPages(trx, spill!, {
          rootPages: siblingsMap.get(null) ?? [],
          firstRootPosition: () => this.pageService.nextPagePosition(fileTask.spaceId, undefined, trx),
          onFile: (file) => ((currentFile = file), deadline.check()), // CCC #1035: before each page's insert
        });
        currentFile = null;

        // Insert backlinks in batches
        // CCC #1032: the pairs between imported pages, in first-seen order, 100 at a time
        let insertedBacklinks = 0;
        const BACKLINK_BATCH_SIZE = 100;
        for (const backlinkChunk of allBacklinks.batches(
          fileTask.workspaceId,
          validPageIds,
          BACKLINK_BATCH_SIZE,
        )) {
          deadline.check(); // CCC #1080: before each backlink batch, as before each page
          await this.backlinkRepo.insertBacklink(backlinkChunk, trx);
          insertedBacklinks += backlinkChunk.length;
        }

        // CCC #1051: re-checked right before COMMIT; CCC #1035: its PDP wait ends at the deadline (the tx rolls back)
        await untilDeadline(assertImporterMayStillImport(this.moduleRef, trx, fileTask), deadline.signal);
        deadline.check(); // CCC #1035: never committed past the deadline
        releaseInsert(); // CCC #1035: same synchronous step as the check: COMMIT is never cancelled
        this.logger.log(
          `Successfully imported ${totalPagesProcessed} pages with ${insertedBacklinks} backlinks`,
        );
        txBodyFinished = true; // CCC #716 I2: COMMIT is next
      });
      committed = true; // CCC #716 I2

      if (validPageIds.size > 0) { // CCC #1051: only once committed (was emitted before COMMIT)
        this.eventEmitter.emit(EventName.PAGE_CREATED, {
          pageIds: Array.from(validPageIds),
          workspaceId: fileTask.workspaceId,
        });
      }

      if (validPageIds.size > 0) {
        const auditPayloads = Array.from(validPageIds).map((pageId) => ({
          event: AuditEvent.PAGE_CREATED,
          resourceType: AuditResource.PAGE,
          resourceId: pageId,
          spaceId: fileTask.spaceId,
          metadata: {
            source: fileTask.source,
            fileTaskId: fileTask.id,
            title: pageTitles.get(pageId),
          },
        }));

        this.auditService.logBatchWithContext(auditPayloads, {
          workspaceId: fileTask.workspaceId,
          actorId: fileTask.creatorId,
          actorType: 'user',
        });
      }
    } catch (error) {
      this.logger.error('Failed to import files:', error);
      // CCC #716 I2: the attachment rows and objects were written outside the transaction. Deleted only when the rollback
      // is certain (the callback threw, COMMIT was never sent); a failure at or after COMMIT may have committed: kept.
      if (!committed) {
        await queueRolledBackImportAttachmentDeletion(this.attachmentQueue, [...attempted], { bodyFinished: txBodyFinished }, this.logger);
      }
      // CCC #643; CCC #1035: before COMMIT, the deadline's failure once it has passed (and the insert's timeouts worded)
      throw importTaskError(committed || txBodyFinished ? error : deadline.failure(error), { file: currentFile, logger: this.logger });
    } finally {
      await disposeImportPageSpill(spill, this.logger); // CCC #1051: never throws
      if (!opts.deadline) deadline.dispose(); // CCC #1035
    }
  }

  async getFileTask(fileTaskId: string) {
    return this.db
      .selectFrom('fileTasks')
      .selectAll()
      .where('id', '=', fileTaskId)
      .executeTakeFirst();
  }

  async updateTaskStatus(
    fileTaskId: string,
    status: FileTaskStatus,
    errorMessage?: string,
  ) {
    try {
      await this.db
        .updateTable('fileTasks')
        .set({ status: status, errorMessage, updatedAt: new Date() })
        .where('id', '=', fileTaskId)
        .execute();
    } catch (err) {
      this.logger.error(err);
    }
  }
}
