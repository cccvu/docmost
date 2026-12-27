import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { requestClientAddress, type ClientAddressRequest, type EdgeTrust } from '../collab-ingress/client-address';
import { CollabClientTrust } from '../collab-ingress/client-trust';

/**
 * Fork integration — NOT upstream Docmost code (mechanism: UPSTREAM_MODIFICATIONS.md §376).
 *
 * Handler-time `request.ip` (and `raw.ip`) is the trusted-proxy walk's address, never a header a client chooses. Unknown
 * trust or a refused walk gives the socket peer: normally the proxy (with `xffTrusted: false`, possibly the client), so a
 * shared value and no proof of an internal caller; per-client keys use `CollabClientTrust.keyFor`.
 * An IPv6 `request.ip` is the full address (/128): `keyFor` groups IPv6 by /64, a key built from `request.ip` does not.
 * Middleware-time `raw.ip` stays Fastify's `trustProxy` value.
 */

/** The value when the request has no socket peer: never empty (an empty cache makes `fastify-ip` re-read headers), never a real client. */
export const UNKNOWN_CLIENT_IP = '0.0.0.0';

type HookRequest = {
  raw: ClientAddressRequest & { ip?: string };
  ip?: string;
  _fastifyip?: string;
};

export interface HookInstance {
  addHook(name: 'onRequest', hook: (request: any, reply: unknown, done: () => void) => void): unknown;
}

/** The handler-time address of `raw` under `trust`. */
export function trustedRequestIp(raw: ClientAddressRequest, trust: EdgeTrust | null): string {
  return requestClientAddress(raw, trust) ?? UNKNOWN_CLIENT_IP;
}

/**
 * Adds the `onRequest` hook; `trustOf` is read per request (the trust turns active after boot). Throws what `addHook`
 * throws. The own `ip` stays configurable, so a later `fastify-ip` hook can replace it with its cache-reading getter.
 */
export function installTrustedRequestIp(instance: HookInstance, trustOf: () => EdgeTrust | null): void {
  instance.addHook('onRequest', function trustedRequestIpHook(request: HookRequest, _reply: unknown, done: () => void) {
    const ip = trustedRequestIp(request.raw, trustOf());
    request._fastifyip = ip;
    if (!Object.getOwnPropertyDescriptor(request, 'ip')) {
      Object.defineProperty(request, 'ip', { value: ip, configurable: true });
    }
    request.raw.ip = ip;
    done();
  });
}

/**
 * Installs the hook during `app.init()`, the window Fastify allows hooks in. The trust is EdgeTrustModule's
 * `CollabClientTrust`, so a graph without it fails to build. No Fastify instance (a test harness) installs nothing; an
 * `addHook` refusal fails the boot.
 */
@Injectable()
export class TrustedRequestIpInstaller implements OnModuleInit {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    @Inject(CollabClientTrust) private readonly clientTrust: CollabClientTrust,
  ) {}

  onModuleInit(): void {
    const instance = this.adapterHost?.httpAdapter?.getInstance?.();
    if (!instance || typeof instance.addHook !== 'function') return;
    installTrustedRequestIp(instance, () => this.clientTrust.trust);
  }
}
