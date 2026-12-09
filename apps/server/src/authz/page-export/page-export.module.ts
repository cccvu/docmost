import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ExportService } from '../../integrations/export/export.service';
import { PageVersionExportController } from './page-version-export.controller';
import { actingServiceEchoHook } from './acting-service-echo';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * Mounts the page version export (`POST /api/pages/history/export`, remote only) and installs the
 * `x-ccc-acting-service-applied` echo hook (`acting-service-echo.ts`) for every export that resolves page mentions.
 * `ExportService` is provided here again (upstream's `ExportModule` does not export it); it is stateless, and every
 * dependency it has is @Global. Imported by `ConditionalPageModule` (app root only, never the collab process).
 *
 * The hook is added in `onModuleInit` (before `listen()`, the window Fastify allows); with no Fastify adapter (a test
 * harness), it does nothing.
 */
@Module({
  providers: [ExportService],
  controllers: [PageVersionExportController],
})
export class PageExportModule implements OnModuleInit {
  constructor(@Optional() private readonly adapterHost?: HttpAdapterHost) {}

  onModuleInit(): void {
    const instance = this.adapterHost?.httpAdapter?.getInstance?.();
    if (instance && typeof instance.addHook === 'function') {
      instance.addHook('onSend', actingServiceEchoHook());
    }
  }
}
