import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { HttpAuthzClient } from '../http-authz.client';
import { RestrictedCreateEffects, RestrictedCreateInterceptor } from './restricted-create.interceptor';

/**
 * CCC authorization integration — NOT upstream Docmost code (ADR 0059 §1b: a page created under a restricted
 * section is created restricted).
 *
 * Registered from AuthzModule, so no upstream file changes: `RestrictedCreateEffects` (binds itself at init as
 * `create-under-parent.ts`'s port and carries its mode) and `RestrictedCreateInterceptor` (APP_INTERCEPTOR) on the
 * native `PageController.create`. HttpAuthzClient is stateless and configured from env, so a module-local instance is
 * equivalent (as in PageDeleteModule); AUTHZ_MODE comes from the @Global AuthzModeModule. Wiring pinned by
 * `restricted-create.interceptor.spec.ts`. Despite the name, the port is the after-commit effects of every remote page
 * create, restricted or open.
 */
@Module({
  providers: [
    HttpAuthzClient,
    RestrictedCreateEffects,
    { provide: APP_INTERCEPTOR, useClass: RestrictedCreateInterceptor },
  ],
})
export class RestrictedCreateModule {}
