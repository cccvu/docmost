import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { User } from '@docmost/db/types/entity.types';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { PageRestrictionService } from './page-restriction.service';
import { ListPageGrantsDto, PageRestrictionInfoDto } from './dto';

/**
 * CCC authorization integration — NOT upstream Docmost code (#1172).
 *
 * The two reads the Share → Access tab makes, which upstream served from its unvendored EE module:
 *
 *   POST /api/pages/permission-info {pageId}                 → { hasDirectRestriction, hasInheritedRestriction,
 *                                                                 userAccess, hasUnrestrictedSubpages }
 *   POST /api/pages/permissions     {pageId, cursor?, limit?} → { items, meta } (the page's own grants)
 *
 * Both are gated in `PageRestrictionService` exactly as the writes are (`space#administer`; 404 / 403 / 503), as the
 * platform's `/v1` ACL read is. Reads: neither stepped up nor a narrowing route. A controller of its own so the write
 * controller's wiring is untouched and a native deployment answers 404 for every caller (RemoteOnlyGuard before
 * authentication, as `share-expiry.controller.ts` does).
 */
@UseGuards(RemoteOnlyGuard, JwtAuthGuard)
@Controller('pages')
export class PageRestrictionReadController {
  constructor(private readonly restriction: PageRestrictionService) {}

  @HttpCode(HttpStatus.OK)
  @Post('permission-info')
  async permissionInfo(@Body() dto: PageRestrictionInfoDto, @AuthUser() user: User) {
    return this.restriction.restrictionInfo(dto.pageId, user);
  }

  @HttpCode(HttpStatus.OK)
  @Post('permissions')
  async permissions(@Body() dto: ListPageGrantsDto, @AuthUser() user: User) {
    return this.restriction.listGrants(dto, user);
  }
}
