import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { SkipTransform } from '../common/decorators/skip-transform.decorator';
import { RemoteOnlyGuard } from '../authz/mode/remote-only.guard';
import { RequireServiceScope, ServiceAuthGuard } from './service-auth.guard';
import { ServiceScope } from './service-scope';
import {
  PageAncestors,
  PublicLabelSummary,
  PublicPageSummary,
  PublicSpaceDetail,
  PublicSpaceSummary,
  ServiceContentService,
  SpaceCommentPolicy,
} from './service-content.service';
import { PublicActivityEvent } from './service-content-activity';
import { PublicSearchHit, ServiceSearchService } from './service-search.service';
import { ContentAncestorsDto, ContentListDto, SpaceCommentPolicyDto } from './dto/content-read.dto';
import { ContentLabelListDto } from './dto/content-labels.dto';
import { ContentActivityListDto } from './dto/content-activity.dto';
import { ContentSearchDto } from './dto/content-search.dto';

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * The `/v1` filter-then-retrieve read model. Every route but `search` is a PRIVILEGED DATA PLANE, NOT an
 * authorization gate: the `ids` are the platform's PDP-authorized set (the belt); those endpoints return
 * metadata for exactly those ids and do NOT re-authorize. `search` is the exception: it IS the authorization
 * gate (see its handler). `RemoteOnlyGuard` 404s the surface unless remote; the scoped ServiceAuthGuard enforces
 * each route's scope. Cursor encode/decode stays on the platform.
 */
@Controller('service/content')
@UseGuards(RemoteOnlyGuard, ServiceAuthGuard)
export class ServiceContentController {
  constructor(
    private readonly content: ServiceContentService,
    private readonly searchSvc: ServiceSearchService,
  ) {}

  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('pages/list')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentRead)
  async listPages(@Body() dto: ContentListDto): Promise<{ items: PublicPageSummary[] }> {
    return this.content.listPagesByIds(dto);
  }

  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('spaces/list')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentRead)
  async listSpaces(@Body() dto: ContentListDto): Promise<{ items: PublicSpaceSummary[] }> {
    return this.content.listSpacesByIds(dto);
  }

  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Get('spaces/:spaceId')
  @RequireServiceScope(ServiceScope.ContentRead)
  async getSpace(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
  ): Promise<PublicSpaceDetail> {
    return this.content.getSpace(spaceId);
  }

  // #615: a page's ancestor ids, nearest first (never the page itself, never its restriction facts). The platform
  // authorizes each id and stops at the first it may not show.
  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('pages/ancestors')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentRead)
  async pageAncestors(@Body() dto: ContentAncestorsDto): Promise<PageAncestors> {
    return this.content.pageAncestors(dto);
  }

  // #615: the page labels on the authorized pages (the belt), with per-label counts over those pages only.
  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('labels/list')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentRead)
  async listLabels(@Body() dto: ContentLabelListDto): Promise<{ items: PublicLabelSummary[] }> {
    return this.content.listLabels(dto);
  }

  // #615: the activity feed over the authorized pages (the belt).
  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('activity/list')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentRead)
  async listActivity(@Body() dto: ContentActivityListDto): Promise<{ items: PublicActivityEvent[] }> {
    return this.content.listActivity(dto);
  }

  // #615: a space's viewer-comment setting — a fact the platform combines with the PDP; never a decision.
  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('spaces/comment-policy')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentRead)
  async spaceCommentPolicy(@Body() dto: SpaceCommentPolicyDto): Promise<SpaceCommentPolicy> {
    return this.content.spaceCommentPolicy(dto);
  }

  // Permission-aware search. UNLIKE the list ops above, this is NOT a privileged data plane over a pre-
  // authorized id set — it IS the authorization gate (PdpSearchService, filter-then-retrieve), so it carries
  // its own scope (content:search) and the platform must not post-filter the result.
  @SkipTransform() // bare body on the wire (spec), not the upstream envelope (#181)

  @Post('search')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope(ServiceScope.ContentSearch)
  async search(@Body() dto: ContentSearchDto): Promise<{ items: PublicSearchHit[] }> {
    return this.searchSvc.searchContent(dto);
  }
}
