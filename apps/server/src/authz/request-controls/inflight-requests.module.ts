import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { installInflightTracking } from './inflight-requests';

/**
 * CCC request control — NOT upstream Docmost code.
 *
 * Installs the in-flight request tracking (`inflight-requests.ts`) on the Fastify instance in `onModuleInit` (during
 * `app.init()`, before `listen()`, the window Fastify allows hooks to be added in), as `RequestTimeoutModule` does, so
 * no upstream file changes. Mounted from `AuthzModule`, both modes. With no Fastify adapter (a test harness), it does
 * nothing.
 */
@Module({})
export class InflightRequestsModule implements OnModuleInit {
  constructor(@Optional() private readonly adapterHost?: HttpAdapterHost) {}

  onModuleInit(): void {
    const instance = this.adapterHost?.httpAdapter?.getInstance?.();
    if (instance && typeof instance.addHook === 'function') installInflightTracking(instance);
  }
}
