import { Module } from '@nestjs/common';
import { PageModule } from '../../core/page/page.module';
import { PageAccessModule } from '../../core/page/page-access/page-access.module';
import { CollaborationModule } from '../../collaboration/collaboration.module';
import { ConditionalPageController } from './conditional-page.controller';
import { ConditionalPageOpsController } from './conditional-page-ops.controller';
import { IdempotencyLedgerModule } from '../idempotency/idempotency-ledger.module';
import { IdempotentPageCreateController } from '../idempotency/idempotent-page-create.controller';
import { PageDeleteModule } from '../page-delete/page-delete.module';
import { PageExportModule } from '../page-export/page-export.module';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Mounts the compare-and-swap page write (#282, ADR 0019). Imports PageModule for `PageService` (the
 * shared content parser + the metadata update, so this path keeps the ordinary update's side effects),
 * PageAccessModule for the `validateCanEdit` re-check, and CollaborationModule for the gateway that routes
 * the conditional apply to the doc-owning node. PageRepo comes from the @Global DatabaseModule.
 *
 * Also mounts the #616 atomic compare-and-write page operations (`ConditionalPageOpsController`: conditional trash /
 * permanent delete / move / move-to-space / metadata update), which need the same PageService + PageAccessService;
 * SpaceAbilityFactory (CaslModule), AUDIT_SERVICE and the attachment queue (QueueModule) are global.
 *
 * And the #616 keyed page create (`IdempotentPageCreateController`, `POST /api/pages/idempotent-create`, in
 * authz/idempotency/), which needs the same PageService/PageAccessService plus the create-idempotency ledger
 * (IdempotencyLedgerModule: its installer, sweep and service).
 *
 * PageDeleteModule supplies `RemotePurgeService`: in remote mode the conditional permanent delete runs the locked,
 * fenced purge routine (#636 W6), the same one the native `PageController.delete` reaches via its interceptor.
 *
 * PageExportModule mounts the page version export (`POST /api/pages/history/export`) and the acting-service echo hook
 * for exports (authz/page-export/).
 *
 * Mounted at the app root (app.module.ts — a documented composition seam) rather than via AuthzModule, for
 * the same reason as CollabDisconnectModule: to keep CollaborationModule's heavy graph out of the
 * database-module init chain.
 */
@Module({
  imports: [PageModule, PageAccessModule, CollaborationModule, IdempotencyLedgerModule, PageDeleteModule, PageExportModule],
  controllers: [ConditionalPageController, ConditionalPageOpsController, IdempotentPageCreateController],
})
export class ConditionalPageModule {}
