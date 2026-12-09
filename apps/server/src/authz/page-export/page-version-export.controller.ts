import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { IsIn, IsString, IsUUID } from 'class-validator';
import type { FastifyReply } from 'fastify';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Page, User, Workspace } from '@docmost/db/types/entity.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageHistoryRepo } from '@docmost/db/repos/page/page-history.repo';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { ExportService } from '../../integrations/export/export.service';
import { ExportFormat } from '../../integrations/export/dto/export-dto';
import { getExportExtension } from '../../integrations/export/utils';
import { getMimeType, getPageTitle, sanitizeFileName } from '../../common/helpers';
import { AuditEvent, AuditResource } from '../../common/events/audit-events';
import { AUDIT_SERVICE, IAuditService } from '../../integrations/audit/audit.service';
import { withExportConversion } from '../../editor-compat/export';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';

/** The response header naming the page the exported version belongs to (the caller checks it before any byte). */
export const VERSION_PAGE_ID_HEADER = 'x-ccc-page-id';

export class PageVersionExportDto {
  @IsUUID()
  historyId: string;

  @IsString()
  @IsIn([ExportFormat.Markdown, ExportFormat.HTML])
  format: ExportFormat;
}

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * `POST /api/pages/history/export {historyId, format}`: one saved version of a page as a Markdown or HTML file, built
 * exactly as the single-page export builds the current page (`ExportService.exportPage`: the title heading, page
 * mentions turned into links, the HTML template or the Markdown composition), from the version's own title and
 * content.
 *
 * Authorized like `POST /api/pages/history/info`: the version must exist, its page must exist, both in the caller's
 * workspace, and the caller must be able to view that page (`PageAccessService.validateCanView`: the PDP in remote
 * mode; unknown → 503). The page id goes back in `x-ccc-page-id`, so a caller that addressed the version through a
 * page can check that it belongs to that page before reading the body.
 *
 * Serialized in the conversion worker under the human's export turn and budget (`withExportConversion`, one page:
 * interactive, the single-page build deadline); past the worker's bounds → 422 `export_too_large`, no turn in time →
 * 503 `engine_busy`, budget spent → 429 `conversion_budget_exhausted`. Mentions follow the export's rule, including the
 * acting service account's view (`mention-targets.ts`) and its echo header.
 *
 * Remote mode only (404 otherwise): the platform is its only caller, relaying as the acting user.
 */
@UseGuards(RemoteOnlyGuard, JwtAuthGuard)
@Controller('pages')
export class PageVersionExportController {
  constructor(
    private readonly pageHistoryRepo: PageHistoryRepo,
    private readonly pageRepo: PageRepo,
    private readonly pageAccessService: PageAccessService,
    private readonly exportService: ExportService,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
  ) {}

  @HttpCode(HttpStatus.OK)
  @Post('history/export')
  async exportVersion(
    @Body() dto: PageVersionExportDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Res() res: FastifyReply,
  ): Promise<void> {
    const startedAt = performance.now(); // the build deadline runs from here (monotonic)
    const history = await this.pageHistoryRepo.findById(dto.historyId, { includeContent: true });
    if (!history || history.workspaceId !== workspace.id) {
      throw new NotFoundException('Page history not found');
    }
    const page = await this.pageRepo.findById(history.pageId);
    if (!page || page.workspaceId !== workspace.id) {
      throw new NotFoundException('Page not found');
    }
    await this.pageAccessService.validateCanView(page, user);

    // The version as a page: its own title and content; the page's ids for the mention links.
    const asPage = { ...page, title: history.title, content: history.content } as Page;
    const content = await withExportConversion(
      { label: `history:${history.id}`, userId: user.id, zip: false, startedAt },
      () => this.exportService.exportPage(dto.format, asPage, true, user.id),
    );

    this.auditService.log({
      event: AuditEvent.PAGE_EXPORTED,
      resourceType: AuditResource.PAGE,
      resourceId: page.id,
      spaceId: page.spaceId,
      metadata: {
        title: getPageTitle(history.title),
        format: dto.format,
        historyId: history.id,
        spaceId: page.spaceId,
      },
    });

    const fileName =
      sanitizeFileName(history.title || 'untitled', { preserveSpaces: true }) + getExportExtension(dto.format);
    res.headers({
      'Content-Type': getMimeType(fileName),
      'Content-Disposition': 'attachment; filename="' + encodeURIComponent(fileName) + '"',
      [VERSION_PAGE_ID_HEADER]: page.id,
    });
    res.send(content);
  }
}
