import { Module } from '@nestjs/common';
import { HttpAuthzClient } from './http-authz.client';
import { AuthzModeModule } from './mode/authz-mode.module';
import { NativeRouteAuthzModule } from './native-routes/native-route-authz.module';
import { PageRestrictionModule } from './page-restriction/page-restriction.module';
import { PageAgentAccessModule } from './page-agent-access/page-agent-access.module';
import { PublicDiscoveryModule } from './public-discovery/public-discovery.module';
import { ServiceBridgeModule } from '../service-bridge/service-bridge.module';
import { ShareLifecycleModule } from './share-lifecycle/share-lifecycle.module';
import { ExportAdmissionModule } from './request-controls/export-admission.module';
import { ImportAdmissionModule } from './request-controls/import-admission.module';
import { RetryAfterModule } from './request-controls/retry-after.module';
import { NativeFormatModule } from './native-format/native-format.module';
import { RestrictedCreateModule } from './page-write/restricted-create.module';
import { StorableTextModule } from './request-controls/storable-text.module';
import { RequestTimeoutModule } from './request-controls/request-timeout.module';
import { InflightRequestsModule } from './request-controls/inflight-requests.module';
import { RealtimeSocketBoundsModule } from './ws-connection/realtime-socket-bounds.module';
import { OriginCheckModule } from './origin-check/origin-check.module';
import { OutOfRequestLogModule } from './logging/out-of-request-log.module';
import { JsonbNumberRepair } from './page-write/jsonb-number-repair';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Provides the platform PDP client. The PDP-backed repo subclasses are bound to the SpaceMemberRepo /
 * PagePermissionRepo tokens in database.module.ts (the single upstream DI seam — see
 * UPSTREAM_MODIFICATIONS.md); they resolve this client + the global repo deps.
 *
 * Also mounts (their deps are all @Global, so no upstream edit is needed to register the routes — AuthzModule is
 * already in the graph via database.module):
 *  - the page-restriction write feature and the anonymous public-content discovery feature;
 *  - the remote-mode breadcrumb redaction on a native upstream route (NativeRouteAuthzModule, #574);
 *  - the public-share expiry feature (ShareLifecycleModule, #335);
 *  - the native export admission (ExportAdmissionModule, #699: a resource bound, in both modes) and the zip import
 *    upload admission (ImportAdmissionModule, wiki-v2 #1035: likewise);
 *  - the engine-wide `Retry-After` on every 503 (RetryAfterModule, #696);
 *  - a non-json `format` on the native page routes, which converts a whole page on the event loop (NativeFormatModule):
 *    refused in remote mode (#716); native mode bounds only the `format=markdown` page read, in the worker with its
 *    deadline (#1625; html reads and write echoes stay upstream);
 *  - the after-commit half of a create under a restricted section, and its native create's pending answer
 *    (RestrictedCreateModule, #625/#1172);
 *  - the refusal of a NUL or lone surrogate in any request before its handler, with its Postgres backstop
 *    (StorableTextModule, #781);
 *  - the request-receipt bounds on the HTTP server (RequestTimeoutModule, #763: Fastify's default disables Node's);
 *  - a periodic report of requests that have not settled (InflightRequestsModule);
 *  - the /socket.io connection bounds installed through socket.io's documented hooks (RealtimeSocketBoundsModule,
 *    #830);
 *  - the in-process Fetch-Metadata/Origin CSRF check on every unsafe HTTP request (OriginCheckModule, wiki-v2 #655);
 *  - Nest's ExceptionsHandler log written outside the request's logging context, so it carries no request fields
 *    (OutOfRequestLogModule).
 */
@Module({
  imports: [
    AuthzModeModule,
    NativeRouteAuthzModule, // #574: remote-mode breadcrumb redaction on a native route
    PageRestrictionModule,
    PageAgentAccessModule, // #1180: per-page agent opt-in and veto (installer, routes) — remote only
    PublicDiscoveryModule,
    ServiceBridgeModule,
    ShareLifecycleModule, // #335: public-share expiry (installer, sweeper, API) — remote only
    ExportAdmissionModule, // #699: at most 1 heavy export per principal, 8 per process — both modes
    ImportAdmissionModule, // wiki-v2 #1035: at most 1 zip import upload per principal, 4 per process — both modes
    RetryAfterModule, // #696: every 503 carries Retry-After (kept when already set) — both modes
    NativeFormatModule, // #716: remote mode refuses a non-json `format` on native /api/pages/info|create|update; #1625: native mode reads Markdown in the worker — both modes
    RestrictedCreateModule, // #625/#1172: a create under a restricted section settles; a pending one answers 200 — remote only
    StorableTextModule, // #781: NUL / lone surrogate in a request → 400 invalid_characters before the handler — both modes
    RequestTimeoutModule, // #763: requestTimeout 900 s (Fastify's 0 disabled it) + 60 s deadline on buffered (non-multipart) bodies — both modes
    InflightRequestsModule, // HTTP_INFLIGHT_STALE: a periodic count and oldest age of requests that have not settled (report only) — both modes
    RealtimeSocketBoundsModule, // #830: /socket.io upgrade gate (signature-valid ACCESS JWT), one CONNECT per engine connection, engine close on a failed namespace auth — both modes; no-op without WsGateway (collab-main)
    OriginCheckModule, // wiki-v2 #655: a cross-site unsafe request → 403 before any controller guard — both modes
    OutOfRequestLogModule, // ExceptionsHandler lines carry no request fields — both modes
  ],
  providers: [
    HttpAuthzClient,
    JsonbNumberRepair, // #1493: rewrites stored jsonb whose numbers expand past the budget, 10 min after boot — both modes
  ],
  exports: [AuthzModeModule, HttpAuthzClient],
})
export class AuthzModule {}
