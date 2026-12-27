import { Module } from '@nestjs/common';
import { HttpAuthzClient } from '../http-authz.client';
import { PageAgentAccessInstaller } from './agent-access.installer';
import { PageAgentAccessController, PageAgentVetoController } from './page-agent-access.controller';
import { PageAgentAccessService } from './page-agent-access.service';

/**
 * CCC authorization integration — NOT upstream Docmost code (#1180).
 *
 * Per-page agent access: the side-table installer, the self opt-in, the admin veto and their two reads. Mounted from
 * AuthzModule; its deps come from the @Global Kysely, Database and AuthzMode modules. The PDP client is provided
 * locally, as in PageRestrictionModule (AuthzModule imports this module).
 */
@Module({
  controllers: [PageAgentAccessController, PageAgentVetoController],
  providers: [PageAgentAccessInstaller, PageAgentAccessService, HttpAuthzClient],
})
export class PageAgentAccessModule {}
