import { Body, Controller, HttpCode, HttpStatus, Post, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { User } from '@docmost/db/types/entity.types';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { BrowserSessionGuard } from '../step-up/browser-session.guard';
import { AUTHZ_PROPAGATION_HEADER } from '../live-access/authz-propagation-header';
import { PageAgentAccessService, Propagation } from './page-agent-access.service';
import { ListAgentOptInsDto, PageAgentAccessDto } from './dto';

/** A widening write's best-effort settle verdict, when it asked one (absent = unknown). */
function propagate(reply: FastifyReply, verdict: Propagation): void {
  if (verdict && !reply.sent) reply.header(AUTHZ_PROPAGATION_HEADER, verdict);
}

/**
 * CCC authorization integration — NOT upstream Docmost code (#1180, ADR 0064).
 *
 *   POST /api/pages/agent-access/enable  {pageId} → { optedIn: true }   stepped up (`agentAccess`), browser only
 *   POST /api/pages/agent-access/disable {pageId} → { optedIn: false }  narrowing route [I109], browser only
 *   POST /api/pages/agent-access/info    {pageId} → AgentAccessInfo
 *   POST /api/pages/agent-access/list    {pageId, cursor?, limit?} → { items, meta } (space admins)
 *
 * Self only: no route takes a userId. Never on `/v1` and never relayed for an agent: the four writes refuse every
 * session that is not a browser mint (`BrowserSessionGuard`). A native deployment answers 404 (RemoteOnlyGuard first).
 */
@UseGuards(RemoteOnlyGuard, JwtAuthGuard)
@Controller('pages/agent-access')
export class PageAgentAccessController {
  constructor(private readonly agentAccess: PageAgentAccessService) {}

  @HttpCode(HttpStatus.OK)
  @UseGuards(BrowserSessionGuard)
  @Post('enable')
  async enable(
    @Body() dto: PageAgentAccessDto,
    @AuthUser() user: User,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    propagate(reply, await this.agentAccess.enableAgentAccess(dto.pageId, user));
    return { optedIn: true };
  }

  @HttpCode(HttpStatus.OK)
  @UseGuards(BrowserSessionGuard)
  @Post('disable')
  async disable(@Body() dto: PageAgentAccessDto, @AuthUser() user: User) {
    await this.agentAccess.disableAgentAccess(dto.pageId, user);
    return { optedIn: false };
  }

  @HttpCode(HttpStatus.OK)
  @Post('info')
  async info(@Body() dto: PageAgentAccessDto, @AuthUser() user: User) {
    return this.agentAccess.info(dto.pageId, user);
  }

  @HttpCode(HttpStatus.OK)
  @Post('list')
  async list(@Body() dto: ListAgentOptInsDto, @AuthUser() user: User) {
    return this.agentAccess.listOptIns(dto, user);
  }
}

/**
 *   POST /api/pages/agent-veto/set   {pageId} → { vetoed: true }   space admin; narrowing route [I109]; browser only
 *   POST /api/pages/agent-veto/clear {pageId} → { vetoed: false }  space admin; stepped up (`agentAccess`); browser only
 */
@UseGuards(RemoteOnlyGuard, JwtAuthGuard)
@Controller('pages/agent-veto')
export class PageAgentVetoController {
  constructor(private readonly agentAccess: PageAgentAccessService) {}

  @HttpCode(HttpStatus.OK)
  @UseGuards(BrowserSessionGuard)
  @Post('set')
  async set(@Body() dto: PageAgentAccessDto, @AuthUser() user: User) {
    await this.agentAccess.setAgentVeto(dto.pageId, user);
    return { vetoed: true };
  }

  @HttpCode(HttpStatus.OK)
  @UseGuards(BrowserSessionGuard)
  @Post('clear')
  async clear(
    @Body() dto: PageAgentAccessDto,
    @AuthUser() user: User,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    propagate(reply, await this.agentAccess.clearAgentVeto(dto.pageId, user));
    return { vetoed: false };
  }
}
