import { Inject, Module, type FactoryProvider, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { CollabClientTrust, platformEdgeTrustFetch } from '../collab-ingress/client-trust';
import { collabSocketLimitLog } from '../collab-ingress/socket-limit-log';
import { AUTHZ_MODE, type AuthzMode } from '../mode/authz-mode';

/**
 * Fork integration — NOT upstream Docmost code (#1279).
 *
 * The process's ONE edge trust (`CollabClientTrust`): a static module, so every importer shares one instance and one
 * fetch loop; a second instance would fetch twice and could disagree with the first. It stays unknown unless remote
 * mode has PLATFORM_AUTHZ_URL set. AUTHZ_MODE is optional only so a spec can build the module without it (native's
 * answer).
 */
export const edgeTrustProvider: FactoryProvider<CollabClientTrust> = {
  provide: CollabClientTrust,
  inject: [{ token: AUTHZ_MODE, optional: true }],
  useFactory: (mode?: AuthzMode): CollabClientTrust =>
    new CollabClientTrust({ fetchTrust: platformEdgeTrustFetch(mode), limitLog: collabSocketLimitLog }),
};

@Module({
  providers: [edgeTrustProvider],
  exports: [CollabClientTrust],
})
export class EdgeTrustModule implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(CollabClientTrust) private readonly trust: CollabClientTrust) {}

  /** Never blocks the boot. */
  onModuleInit(): void {
    this.trust.start();
  }

  onModuleDestroy(): void {
    this.trust.stop();
  }
}
