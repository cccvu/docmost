import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ExportService } from '../../integrations/export/export.service';
import { PageVersionExportController } from './page-version-export.controller';
import { actingServiceEchoHook } from './acting-service-echo';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * Mounts the page version export (`POST /api/pages/history/export`, remote only) and installs the
 * `x-ccc-acting-service-applied` echo hook (`acting-service-echo.ts`). The hook serves two routes: the native
 * `POST /api/pages/export` (its mention resolution records the echo in `mention-targets.ts`) and this version export.
 * The platform answers 503 to an on-behalf-of export without that echo, so this module is mounted wherever those
 * routes are: in `app.module.ts` beside upstream's `ExportModule` (app root only, never the collab process).
 *
 * `ExportService` is provided again because upstream's `ExportModule` does not export it; it is stateless and every
 * dependency it has is @Global.
 *
 * The hook is added in `onModuleInit` (before `listen()`, the window Fastify allows); with no Fastify adapter (a test
 * harness), it does nothing. `page-export.module.wiring.spec.ts` boots this module and proves both.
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
