import { Hocuspocus } from '@hocuspocus/server';
import { IncomingMessage } from 'http';
import WebSocket from 'ws';
import { AuthenticationExtension } from './extensions/authentication.extension';
import { PersistenceExtension } from './extensions/persistence.extension';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { EnvironmentService } from '../integrations/environment/environment.service';
import { parseRedisUrl, RedisConfig } from '../common/helpers';
import { LoggerExtension } from './extensions/logger.extension';
import {
  RedisSyncExtension,
  SerializedHTTPRequest,
} from './extensions/redis-sync';
import { toWebRequest } from './extensions/redis-sync/redis-sync.types';
import { WsSocketWrapper } from './extensions/redis-sync/ws-socket-wrapper';
import RedisClient from 'ioredis';
import { pack, unpack } from 'msgpackr';
import { nanoid } from 'nanoid';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { CollabWsAdapter } from './adapter/collab-ws.adapter';
import {
  CollaborationHandler,
  CollabEventHandlers,
} from './collaboration.handler';
// CCC seam (UPSTREAM_MODIFICATIONS.md #3f): the account-disable force-disconnect predicate lives in authz/
// (importless, so it is unit-testable outside the lib0 ESM graph); this method is a thin delegate.
import { disconnectUserConnections } from '../authz/collab/disconnect-user-connections';
import { CollabUpdateGuardExtension } from '../authz/collab-ingress/collab-update-guard.extension'; // CCC seam #3 (#781)
import { COLLAB_HOCUSPOCUS_OPTIONS } from '../authz/collab-ingress/limits'; // CCC seam #3 (#790)
import { CollabSocketBounds } from '../authz/collab-ingress/socket-bounds'; // CCC seam #3 (#790, #810)
import {
  bindCollabDrain,
  liftCollabQuiesce,
  runCollabDrain,
  type CollabDrainResult,
} from '../authz/collab-ingress/collab-quiesce'; // CCC seam #3 (wiki-v2 #919)
import {
  harden,
  REDIS_CLIENT_HARDENING,
} from '../authz/redis/redis-client-hardening'; // CCC seam #3 (wiki-v2 #724)

@Injectable()
export class CollaborationGateway {
  private readonly hocuspocus: Hocuspocus;
  private redisConfig: RedisConfig;
  // @ts-ignore
  private readonly redisSync: RedisSyncExtension<CollabEventHandlers> | null =
    null;
  private readonly withRedis: boolean;

  constructor(
    private authenticationExtension: AuthenticationExtension,
    private persistenceExtension: PersistenceExtension,
    private loggerExtension: LoggerExtension,
    private environmentService: EnvironmentService,
    private collabEventsService: CollaborationHandler,
    private readonly collabSocketBounds: CollabSocketBounds, // CCC #810: the process's collab socket bounds
  ) {
    this.redisConfig = parseRedisUrl(this.environmentService.getRedisUrl());
    this.withRedis = !this.environmentService.isCollabDisableRedis();

    this.hocuspocus = new Hocuspocus({
      debounce: 10000,
      maxDebounce: 45000,
      // #345: MUST stay true. On the last client disconnect, Hocuspocus only runs a pending debounced store
      // immediately when this is true (`executeNow` in its onClose); with `false` it does neither flush nor
      // unload and waits out the 10s/45s timer, so a restart in that window (rolling deploy / scale-in /
      // crash) loses the person's unsaved edits. `true` also drains graceful shutdown correctly
      // (closeConnections → onClose → executeNow → store → unload). Unload still only fires AFTER the store
      // completes (Hocuspocus `shouldUnloadDocument` gates on pending/executing/saveMutex), so the settle's
      // "not resident ⇒ row authoritative" invariant holds, and RedisSync releases the doc lock on unload as
      // designed. See UPSTREAM_MODIFICATIONS.md. (Upstream default is true; Docmost had set it to false.)
      unloadImmediately: true,
      ...COLLAB_HOCUSPOCUS_OPTIONS, // CCC #790: pending documents and the pre-auth queue (authz/collab-ingress/limits)
      extensions: [
        new CollabUpdateGuardExtension(), // CCC #781: refuses a malformed frame before it applies; first, synchronous
        this.collabSocketBounds.userConnectionsExtension, // CCC #790: the per-user connection cap (authz/collab-ingress/user-connections)
        this.collabSocketBounds.quietAuthRefusals(this.authenticationExtension), // CCC #810: its 4xx refusals logged rate-limited, not per attempt
        this.persistenceExtension,
        this.loggerExtension,
      ],
    });
    // CCC #919: the hooks and the handler read the drain flag of this process's bounds through this instance.
    bindCollabDrain(this.hocuspocus, this.collabSocketBounds);

    if (this.withRedis) {
      // CCC #724: RedisSync works only on its duplicate()s, which copy these options; the seed is closed below.
      const seed = harden(
        new RedisClient({
          host: this.redisConfig.host,
          port: this.redisConfig.port,
          password: this.redisConfig.password,
          db: this.redisConfig.db,
          family: this.redisConfig.family,
          tls: this.redisConfig.tls, // #267: TLS for a rediss:// URL (undefined otherwise)
          ...REDIS_CLIENT_HARDENING,
        }),
        'collab-seed',
      );
      // @ts-ignore
      this.redisSync = new RedisSyncExtension({
        redis: seed,
        serverId: `collab-${os?.hostname()}-${nanoid(10)}`,
        prefix: 'collab',
        pack,
        unpack,
        // @ts-ignore
        customEvents: this.collabEventsService.getHandlers(this.hocuspocus),
      });
      seed.disconnect();
      this.hocuspocus.configuration.extensions.push(this.redisSync);
      // @ts-ignore
      this.redisSync.onConfigure({ instance: this.hocuspocus });
      // CCC #999: the table sequencer pads only while this node holds the document's lease (without Redis: always).
      this.hocuspocus.configuration.extensions
        .find((e): e is CollabUpdateGuardExtension => e instanceof CollabUpdateGuardExtension)
        ?.setTableSequencerLease(this.redisSync);
    }
  }

  private serializeRequest(request: IncomingMessage): SerializedHTTPRequest {
    return {
      method: request.method ?? 'GET',
      url: request.url ?? '/',
      headers: {
        // CCC #790: RedisSync's socket id rides in this header slot (every RedisSync peer reads it there), and is a
        // server-made UUID: the client's own header would let one socket name another's connection.
        'sec-websocket-key': randomUUID(),
        'sec-websocket-protocol':
          request.headers['sec-websocket-protocol'] ?? '',
      },
      socket: { remoteAddress: request.socket?.remoteAddress ?? '' },
    };
  }

  handleConnection(client: WebSocket, request: IncomingMessage): any {
    if (this.redisSync) {
      const serializedHTTPRequest = this.serializeRequest(request);
      const socketId = serializedHTTPRequest.headers['sec-websocket-key'];

      // Route through RedisSync extension (this calls handleConnection internally). CCC #790/#810: the outbound bound,
      // the frame check before RedisSync keys a name, and the keepalive (authz/collab-ingress/socket-bounds).
      this.collabSocketBounds.open(
        client,
        new WsSocketWrapper(client),
        (wrappedSocket) =>
          this.redisSync!.onSocketOpen(wrappedSocket, serializedHTTPRequest),
        (_clientConnection, data) =>
          this.redisSync!.onSocketMessage(serializedHTTPRequest, data),
      );

      client.on('close', (code: number, reason: Buffer) => {
        this.redisSync!.onSocketClose(
          socketId,
          code,
          new Uint8Array(reason).buffer,
        );
      });
    } else {
      // Fallback to direct Hocuspocus connection. CCC #790/#810: the outbound bound, the frame check and the keepalive
      // (authz/collab-ingress/socket-bounds).
      const clientConnection = this.collabSocketBounds.open(
        client,
        new WsSocketWrapper(client),
        (wrappedSocket) =>
          this.hocuspocus.handleConnection(
            wrappedSocket,
            toWebRequest(this.serializeRequest(request)),
          ),
        (connection, data) => connection.handleMessage(new Uint8Array(data)),
      );

      client.on('close', (code: number, reason: Buffer) => {
        clientConnection.handleClose({ code, reason: reason.toString() });
      });
    }
  }

  getConnectionCount() {
    return this.hocuspocus.getConnectionsCount();
  }

  getDocumentCount() {
    return this.hocuspocus.getDocumentsCount();
  }

  handleYjsEvent<TName extends keyof CollabEventHandlers>(
    eventName: TName,
    documentName: string,
    payload: Parameters<CollabEventHandlers[TName]>[1],
  ) {
    // Custom collaboration events are registered ONLY on the RedisSync extension, so with
    // COLLAB_DISABLE_REDIS (single-node standalone) `handleEvent` is unreachable and this returns
    // `undefined`. That is tolerable for the #282 seams, whose callers already treat `undefined` as
    // fail-closed (503). It is NOT tolerable for
    // `updatePageContent`: `PageService.update` ignores its (void) result, so a REST/`/v1` content write
    // would return a false 200 while persisting NOTHING (#344). Standalone interactive editing is
    // unaffected — live sockets use the direct Hocuspocus path, not this method — so fail the one write
    // we cannot perform, loudly, rather than remove a supported mode: a 503, as the #282 seams' callers
    // answer for the same cause.
    if (!this.redisSync && eventName === 'updatePageContent') {
      throw new ServiceUnavailableException(
        "cannot route 'updatePageContent': RedisSync is disabled (COLLAB_DISABLE_REDIS); content writes require Redis.",
      );
    }
    return this.redisSync?.handleEvent(eventName, documentName, payload);
  }

  /**
   * CCC integration seam (UPSTREAM_MODIFICATIONS.md): force-disconnect a user's LIVE collab sockets across
   * EVERY document, for #455 (callers: `CollabDisconnectController.forceDisconnectUser`). The revocation has no
   * single page and must reach all of the user's open editors at once.
   *
   * NODE-LOCAL by design: iterate THIS node's resident documents and close every connection whose
   * authenticated user matches. It does NOT route through RedisSync, so it works with
   * `COLLAB_DISABLE_REDIS` too, and — because the fork runs a SINGLE collab node (ECS `desired_count=1`,
   * the fork process hosts Hocuspocus in-process) — it closes ALL of the user's sockets. A multi-node
   * collab deployment would additionally need an all-nodes RedisSync broadcast (a documented follow-up);
   * that is out of scope while `desired_count=1`.
   *
   * Safe to run for an active user (it just closes their live sockets). The caller invokes it after the user is
   * deactivated or the session revoked, so every reconnect re-runs `onAuthenticate`, which refuses a disabled
   * user or a revoked session (`isWsConnectionLive`); a socket whose session is still live reconnects once.
   *
   * The matching/closing loop is the CCC `disconnectUserConnections` helper (authz/), so the enforcement
   * predicate is unit-tested there without loading this file's lib0 ESM graph.
   */
  forceDisconnectUser(userId: string): void {
    disconnectUserConnections(this.hocuspocus.documents.values(), userId);
  }

  /**
   * CCC integration seam (UPSTREAM_MODIFICATIONS.md #3g, #501): this node's resident documents, for the
   * live-access revalidator (authz/live-access/), which re-checks every open connection after a narrowing
   * access change. A read-only accessor — the decision and the close live in authz/.
   */
  getResidentDocuments() {
    return this.hocuspocus.documents.values();
  }

  /**
   * CCC integration seam (UPSTREAM_MODIFICATIONS.md): settle a page's live collaborative document by
   * running its pending debounced store NOW, routed to the doc-owning node via RedisSync. Thin
   * pass-through — the handler carries no policy and the caller (authz/) owns the authorization.
   * Returns `undefined` when RedisSync is disabled (COLLAB_DISABLE_REDIS), which the caller treats as
   * "not flushed".
   */
  flushPageContent(
    pageId: string,
    payload?: Parameters<CollabEventHandlers['flushPageContent']>[1],
  ) {
    return this.handleYjsEvent('flushPageContent', `page.${pageId}`, payload);
  }

  /**
   * CCC integration seam (UPSTREAM_MODIFICATIONS.md): a compare-and-swap content write (#282) — apply the
   * content only if the live document still hashes to `expectedContentHash`. Thin pass-through; the handler
   * carries no policy and the caller (authz/) owns the authorization. Returns `undefined` when RedisSync is
   * disabled (COLLAB_DISABLE_REDIS), which the caller treats as "not applied".
   */
  conditionalUpdatePageContent(
    pageId: string,
    payload: Parameters<CollabEventHandlers['conditionalUpdatePageContent']>[1],
  ) {
    return this.handleYjsEvent(
      'conditionalUpdatePageContent',
      `page.${pageId}`,
      payload,
    );
  }

  openDirectConnection(documentName: string, context?: any) {
    return this.hocuspocus.openDirectConnection(documentName, context);
  }

  /*
   *Can be used before calling openDirectConnection directly
   */
  async lockDocument(documentName: string) {
    return this.redisSync.lockDocument(documentName);
  }

  /*
   *Releases a document lock and stops the interval that maintains it.
   */
  async releaseLock(documentName: string) {
    return this.redisSync.releaseLock(documentName);
  }

  /**
   * CCC seam (UPSTREAM_MODIFICATIONS.md #3, wiki-v2 #919): the collab quiesce, `POST /api/collab/quiesce`. The same
   * drain as `destroy` (authz/collab-ingress/collab-quiesce), within the route's budget; idempotent, sticky until
   * `endQuiesce`. Thin pass-through; the caller (authz/collab) owns the authentication.
   */
  quiesce(): Promise<CollabDrainResult> {
    return runCollabDrain(this.hocuspocus, this.collabSocketBounds, { trigger: 'quiesce' });
  }

  /**
   * CCC seam (#919): the quiesce abort, `POST /api/collab/quiesce/abort`, the only way the drain flag is lifted (never
   * once the shutdown drain began: 503, authz/collab-ingress/collab-quiesce `liftCollabQuiesce`).
   */
  endQuiesce(): void {
    liftCollabQuiesce(this.hocuspocus, this.collabSocketBounds);
  }

  /** CCC seam (#919): is collab quiesced (draining)? Read by the inline-comment refusals (authz/comment-resolution). */
  isQuiesced(): boolean {
    return this.collabSocketBounds.draining;
  }

  async destroy(collabWsAdapter: CollabWsAdapter): Promise<void> {
    // CCC #810/#919: the one collab drain (authz/collab-ingress/collab-quiesce), shared with the quiesce route: the drain
    // flag first (new connections closed 1013, frames, loads and direct writes refused), the ws server closed, pending
    // stores run now, connections closed, a failed store kept resident and retried within the budget, then the
    // `COLLAB_DRAIN done resident=<n> failed=<n>` line. Never rejects.
    await runCollabDrain(this.hocuspocus, this.collabSocketBounds, {
      trigger: 'shutdown',
      onBegin: () => collabWsAdapter?.close(),
    });

    await this.hocuspocus.hooks('onDestroy', { instance: this.hocuspocus });
  }
}
