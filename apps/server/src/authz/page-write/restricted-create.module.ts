import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { HttpAuthzClient } from '../http-authz.client';
import { RestrictedCreateEffects, RestrictedCreateInterceptor } from './restricted-create.interceptor';

/**
 * CCC authorization integration — NOT upstream Docmost code (#625, #1172).
 *
 * Registers, from AuthzModule (already in the graph via database.module, so no upstream file changes):
 *   - `RestrictedCreateEffects`, which binds itself at init as `create-under-parent.ts`'s port (the PDP settle and the
 *     audit row after a create under a restricted section commits) and carries the mode that function reads;
 *   - `RestrictedCreateInterceptor` (APP_INTERCEPTOR) on the native `PageController.create`.
 * HttpAuthzClient is stateless and configured from env, so a module-local instance is equivalent (as in
 * PageDeleteModule). AUTHZ_MODE comes from the @Global AuthzModeModule; the audit sink is optional (the collaboration
 * app has none). Wiring pinned by `restricted-create.interceptor.spec.ts`.
 */
@Module({
  providers: [
    HttpAuthzClient,
    RestrictedCreateEffects,
    { provide: APP_INTERCEPTOR, useClass: RestrictedCreateInterceptor },
  ],
})
export class RestrictedCreateModule {}
