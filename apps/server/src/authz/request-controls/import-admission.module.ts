import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ImportAdmissionInterceptor } from './import-admission.interceptor';

/**
 * CCC request control — NOT upstream Docmost code (wiki-v2 #1035).
 *
 * Registers `ImportAdmissionInterceptor` globally from AuthzModule (already in the graph via database.module), so no
 * upstream file changes, the way ExportAdmissionModule registers its interceptor. Interceptors of an imported module
 * run inside AppModule's own (access audit, per-principal rate limit), so the access audit records an admission
 * refusal. Wiring pinned by `import-admission.fitness.spec.ts`.
 */
@Module({
  providers: [{ provide: APP_INTERCEPTOR, useClass: ImportAdmissionInterceptor }],
})
export class ImportAdmissionModule {}
