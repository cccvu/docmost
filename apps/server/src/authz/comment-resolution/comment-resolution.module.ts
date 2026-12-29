import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { PageAccessModule } from '../../core/page/page-access/page-access.module';
import { CollaborationModule } from '../../collaboration/collaboration.module';
import { CommentResolutionController } from './comment-resolution.controller';
import { CommentResolutionService } from './comment-resolution.service';
import { InlineCommentQuiesceInterceptor } from './inline-comment-quiesce.interceptor';
import { CommentContentBudgetInterceptor } from './comment-content-budget.interceptor';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Mounts comment resolve / reopen (#615). Imports PageAccessModule for `validateCanComment` and
 * CollaborationModule for the gateway that updates an inline comment's highlight. Kysely, PageRepo and
 * CommentRepo come from the @Global Kysely/DatabaseModule, WsService from the @Global WsModule, the
 * notification queue from the @Global QueueModule and AUDIT_SERVICE from the @Global PlatformAuditModule.
 *
 * Mounted at the app root (app.module.ts, seam #4) rather than via AuthzModule, for the same reason as
 * ConditionalPageModule: to keep CollaborationModule's heavy graph out of the database-module init chain.
 *
 * #919: it also registers the inline-comment quiesce refusal (an APP_INTERCEPTOR acting only on upstream's
 * `CommentController.create`), here rather than in app.module.ts so no upstream file changes: it needs the gateway.
 * #1493: and the comment content budget (create and update).
 */
@Module({
  imports: [PageAccessModule, CollaborationModule],
  controllers: [CommentResolutionController],
  providers: [
    CommentResolutionService,
    { provide: APP_INTERCEPTOR, useClass: InlineCommentQuiesceInterceptor },
    { provide: APP_INTERCEPTOR, useClass: CommentContentBudgetInterceptor },
  ],
})
export class CommentResolutionModule {}
