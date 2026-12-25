import { Inject, Module, type FactoryProvider, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { CollabClientTrust, platformEdgeTrustFetch } from '../collab-ingress/client-trust';
import { collabSocketLimitLog } from '../collab-ingress/socket-limit-log';
import { AUTHZ_MODE, type AuthzMode } from '../mode/authz-mode';

/**
 * Fork integration — NOT upstream Docmost code (#1279).
 *
 * The process's ONE edge trust (`CollabClientTrust`, client-trust.ts): the platform's trusted-proxy list, read by the
 * collab bounds (the pre-auth share's client key), the trusted `request.ip` hook (trusted-request-ip.ts) and the
 * public-surface throttler. A static module, so every importer (CollaborationModule, TrustedIpModule) shares one
 * instance and one fetch loop; a second instance would fetch twice and could disagree with the first.
 *
 * In remote mode with PLATFORM_AUTHZ_URL set the trust fetches `GET /authz/edge-trust`; otherwise (native mode, the
 * standalone smokes) it stays unknown. AUTHZ_MODE is @Global (AuthzModeModule); optional only so a spec can build the
 * module without it, which is native's answer.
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

  /** Nest, once the module is built: start fetching the platform's trust list (never blocks the boot). */
  onModuleInit(): void {
    this.trust.start();
  }

  /** Nest, at shutdown: stop the trust fetch's timers. */
  onModuleDestroy(): void {
    this.trust.stop();
  }
}
