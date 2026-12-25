import { Module } from '@nestjs/common';
import { EdgeTrustModule } from './edge-trust.module';
import { TrustedRequestIpInstaller } from './trusted-request-ip';

/**
 * Fork integration — NOT upstream Docmost code.
 *
 * Makes the handler-time `request.ip` the trusted-proxy walk's address (trusted-request-ip.ts). A module because main.ts
 * is upstream-owned (the ResponseHeadersModule precedent). It imports EdgeTrustModule for the process's
 * `CollabClientTrust` and re-exports it, so AppModule's public-surface throttler (an APP_GUARD) resolves the same
 * instance (#1279).
 */
@Module({
  imports: [EdgeTrustModule],
  providers: [TrustedRequestIpInstaller],
  exports: [EdgeTrustModule],
})
export class TrustedIpModule {}
