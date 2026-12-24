import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AUTHZ_MODE, resolveAuthzMode } from './authz-mode';
import { assertNoEnterpriseCode } from './enterprise-code';
import { NativeAuthModeGuard } from './native-auth-mode.guard';
import { RemoteOnlyGuard } from './remote-only.guard';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Provides the single, validated AUTHZ_MODE value app-wide (@Global). Every mode-selecting DI factory
 * (the two authorization repos, search, audit) injects this ONE token so there is a single source of
 * truth and no per-concern drift. Reading ConfigService (not process.env) keeps it consistent with the
 * rest of the app's config and testable. A bad value throws here → Nest aborts boot (defense-in-depth
 * with the boot-time env validation in integrations/environment/environment.validation.ts).
 *
 * The same factory refuses to boot, in EVERY mode, when any Docmost EE code is present (`enterprise-code.ts`,
 * wiki-v2 #133, ADR 0035): EE authentication is unsupported in this fork. It runs first, before the mode is
 * resolved or used, so there is no mode branch to get wrong and no env override.
 * `app.module.ts` try-requires the EE module at load, before Nest runs this factory, so EE module-level code may
 * already have executed; the refusal still aborts boot before the server listens.
 *
 * Registered in the graph via AuthzModule (which database.module.ts already imports). Being @Global,
 * one registration makes AUTHZ_MODE injectable everywhere, including the module-local search seam.
 *
 * Also provides + exports `NativeAuthModeGuard` and `RemoteOnlyGuard` here (rather than in the upstream
 * AuthModule / the fork's service-bridge module): both guards need AUTHZ_MODE, and being exported from a
 * @Global module lets Nest resolve them when a controller references them by class in `@UseGuards` — no
 * per-module wiring. `RemoteOnlyGuard` is the mirror of `NativeAuthModeGuard`: it 404s the privileged
 * east-west service surface in any non-`remote` mode.
 */
@Global()
@Module({
  providers: [
    {
      provide: AUTHZ_MODE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        assertNoEnterpriseCode();
        return resolveAuthzMode(config.get<string>('AUTHZ_MODE'));
      },
    },
    NativeAuthModeGuard,
    RemoteOnlyGuard,
  ],
  exports: [AUTHZ_MODE, NativeAuthModeGuard, RemoteOnlyGuard],
})
export class AuthzModeModule {}
