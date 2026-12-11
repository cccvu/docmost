import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import {
  documentCacheControlFor,
  RESPONSE_SECURITY_HEADERS,
} from './response-headers';

/** Fastify 5's error code for `addHook` on an instance that is already ready or listening. */
const INSTANCE_ALREADY_STARTED = 'FST_ERR_INSTANCE_ALREADY_LISTENING';

/** What a failed install leaves out, named from the table so a new row is always listed. */
const MISSING_ON_FAILURE = [
  ...RESPONSE_SECURITY_HEADERS.map(([name]) => name),
  'the document Cache-Control',
].join(', ');

/**
 * CCC response-header seam — NOT upstream Docmost code (issue #319, #62, #715).
 *
 * Installs `RESPONSE_SECURITY_HEADERS` on every response this process emits, via a Fastify `onSend` hook.
 *
 * WHY A HOOK AND NOT AN INTERCEPTOR/MIDDLEWARE: the responses that matter most here are the SPA documents,
 * which `@fastify/static` serves outside Nest's interceptor pipeline. An `onSend` hook is the one place that
 * sees every response, static assets included.
 *
 * WHY A MODULE AND NOT `main.ts`: `main.ts` is an upstream-owned file this fork must not edit (AGENTS.md),
 * which is also why the platform emits HSTS from its own paths rather than here. Taking the adapter from
 * `HttpAdapterHost` inside `onModuleInit` gets the same Fastify instance with the composition seam we already
 * own — `app.module.ts` — as the only upstream file touched.
 *
 * TIMING: `onModuleInit` runs during `app.init()`, before the adapter's `ready()`/`listen()`, which is the
 * window Fastify allows hooks to be added in. Headers are set only when absent, so a route that deliberately
 * sets its own (the attachment CSP, the frame header) still wins. The same hook gives an HTML response that
 * set no `Cache-Control` the document no-store policy (`documentCacheControlFor`, #715).
 */
@Module({})
export class ResponseHeadersModule implements OnModuleInit {
  private readonly logger = new Logger(ResponseHeadersModule.name);

  constructor(private readonly adapterHost: HttpAdapterHost) {}

  onModuleInit(): void {
    const instance = this.adapterHost?.httpAdapter?.getInstance?.();
    // Fail SOFT, not closed: these headers are defense in depth, and a non-Fastify adapter (or a test harness
    // that never built one) must not take the whole app down at boot for them.
    if (!instance || typeof instance.addHook !== 'function') return;

    // Fastify refuses `addHook` once the instance is started (ready or listening): fail soft for that refusal
    // only, at error level with a stable token so it is visible. Any other refusal (a malformed hook) is a
    // defect in this module and aborts boot.
    try {
      instance.addHook(
        'onSend',
        (_req: unknown, reply: any, payload: unknown, done: any) => {
          for (const [name, value] of RESPONSE_SECURITY_HEADERS) {
            if (!reply.getHeader(name)) reply.header(name, value);
          }
          const documentPolicy = documentCacheControlFor(
            reply.getHeader('content-type'),
            reply.getHeader('cache-control'),
          );
          if (documentPolicy) reply.header('Cache-Control', documentPolicy);
          done(null, payload);
        },
      );
    } catch (err) {
      if ((err as { code?: unknown })?.code !== INSTANCE_ALREADY_STARTED)
        throw err;
      this.logger.error(
        `RESPONSE_HEADERS_NOT_INSTALLED: the HTTP instance was already started, so responses carry none of ${MISSING_ON_FAILURE} from this module: ${(err as Error).message}`,
      );
    }
  }
}
