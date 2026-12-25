import type { FastifyReply, FastifyRequest } from 'fastify';
import { ACTING_SERVICE_APPLIED, ACTING_SERVICE_APPLIED_HEADER } from './mention-targets';

/**
 * CCC integration — NOT upstream Docmost code.
 *
 * A Fastify `onSend` hook: when `filterMentionTargets` recorded on the raw request that the response's mention
 * resolution was decided under an acting service account, the response carries `x-ccc-acting-service-applied` with
 * that account's id. Nothing recorded → nothing added. Installed by `PageExportModule` for the native page export and
 * the page version export; the platform refuses (503) an on-behalf-of export whose response lacks the echo.
 */
export function actingServiceEchoHook() {
  return (
    request: FastifyRequest,
    reply: FastifyReply,
    payload: unknown,
    done: (err: Error | null, value?: unknown) => void,
  ): void => {
    const applied = (request.raw as unknown as Record<symbol, unknown> | undefined)?.[ACTING_SERVICE_APPLIED];
    if (typeof applied === 'string' && applied.length > 0) reply.header(ACTING_SERVICE_APPLIED_HEADER, applied);
    done(null, payload);
  };
}
