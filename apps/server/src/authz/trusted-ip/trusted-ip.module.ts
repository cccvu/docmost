import { Module } from '@nestjs/common';
import { CollaborationModule } from '../../collaboration/collaboration.module';
import { TrustedRequestIpInstaller } from './trusted-request-ip';

/**
 * Fork integration — NOT upstream Docmost code.
 *
 * Makes the handler-time `request.ip` the trusted-proxy walk's address (trusted-request-ip.ts). A module because main.ts
 * is upstream-owned (the ResponseHeadersModule precedent); it imports CollaborationModule for the `CollabClientTrust`
 * that module exports.
 */
@Module({
  imports: [CollaborationModule],
  providers: [TrustedRequestIpInstaller],
})
export class TrustedIpModule {}
