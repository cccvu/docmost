import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { requestClientAddress, type ClientAddressRequest, type EdgeTrust } from '../collab-ingress/client-address';
import { CollabClientTrust } from '../collab-ingress/client-trust';

/**
 * Fork integration — NOT upstream Docmost code.
 *
 * The handler-time `request.ip` (guards, interceptors, handlers, the stock ThrottlerGuard's tracker) is the trusted-proxy
 * walk's address (`requestClientAddress`), never a header a client chooses. main.ts registers `fastify-ip`, whose
 * `onRequest` hook defines `request.ip` as a non-configurable getter that returns its cache `_fastifyip` when non-empty
 * and otherwise scans `X-Client-IP`, `X-Forwarded-For`, `CF-Connecting-IP`, … The hook below fills that cache, so the
 * trusted value wins whether it runs after `fastify-ip`'s hook, before it (the own `ip` it defines is configurable, so
 * `fastify-ip` can still replace it with its getter, which then reads the cache), or with no `fastify-ip` at all. It also
 * sets `raw.ip`, which main.ts copies from `request.ip` in its own hook.
 *
 * CAVEAT: while the edge trust is unknown, or for a request the walk refuses (two X-Forwarded-For lines, a non-IP hop),
 * `request.ip` is the socket peer: the proxy's address. Never read it as proof of an internal caller.
 *
 * Middleware runs before every `onRequest` hook registered here, so middleware-time `raw.ip` is still Fastify's own
 * `trustProxy` value; this changes handler time only.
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

/** Adds the `onRequest` hook; `trustOf` is read per request (the trust turns active after boot). Throws what `addHook` throws. */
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
 * Installs the hook during `app.init()`, the window Fastify allows hooks in. The trust is the collab bounds'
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
