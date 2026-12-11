// Source https://github.com/ueberdosis/hocuspocus/pull/1008 - MIT
import {
  Extension,
  Hocuspocus,
  IncomingMessage,
  MessageType,
  onConfigurePayload,
  onLoadDocumentPayload,
  afterUnloadDocumentPayload,
  WebSocketLike,
} from '@hocuspocus/server';
import { ConnectionTimeout, Unauthorized } from '@hocuspocus/common';
import {
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import RedisClient from 'ioredis';
import { CollabProxySocket } from './collab-proxy-socket';
// CCC seam (UPSTREAM_MODIFICATIONS.md, wiki-v2 #999): the single-writer lease (claim at load, CAS renewal, owner-only
// release, monotonic deadline, close on loss, `v2:` values) lives in authz/collab-ingress/collab-lease.
import {
  closeDocumentConnections,
  CollabLeases,
  leaseLoadRefusal,
  leaseValue,
} from '../../../authz/collab-ingress/collab-lease';
// CCC §223 (wiki-v2 #724): the pub/sub clients log their errors, rate-limited.
import { harden } from '../../../authz/redis/redis-client-hardening';
import {
  ClientConnection,
  Configuration,
  CustomEvents,
  Pack,
  RSAMessage,
  RSAMessageClose,
  RSAMessageCloseProxy,
  RSAMessageCustomEventComplete,
  RSAMessageCustomEventError,
  RSAMessageCustomEventStart,
  RSAMessageProxy,
  RSAMessageUnload,
  SerializedHTTPRequest,
  Unpack,
  OriginConnection,
  ProxyConnection,
  toWebRequest,
} from './redis-sync.types';

export type { Pack, SerializedHTTPRequest } from './redis-sync.types';

type ServerId = string;
type DocumentName = string;
type SocketId = string;
type PendingReply = {
  resolve: (payload: any) => void;
  reject: (err: Error) => void;
};

export class RedisSyncExtension<TCE extends CustomEvents> implements Extension {
  priority = 1000;
  private readonly logger = new Logger(RedisSyncExtension.name);
  private readonly pub: RedisClient;
  private sub: RedisClient;
  private readonly pack: Pack;
  private readonly unpack: Unpack;
  private originConnections: Record<SocketId, OriginConnection> = {};
  private readonly leases: CollabLeases; // CCC #999
  private lockPromises: Record<DocumentName, Promise<ServerId | null>> = {};
  private proxyConnections: Record<SocketId, ProxyConnection> = {};
  private readonly prefix: string;
  private readonly lockPrefix: string;
  private readonly msgChannel: string;
  private readonly serverId: ServerId;
  private readonly customEventTTL: number;
  private readonly lockTTL: number;
  private instance!: Hocuspocus;
  private readonly customEvents: TCE;
  private replyIdCounter: number = 0;
  private readonly pendingReplies = new Map<number, PendingReply>();
  private deriveContext: (
    serializedHTTPRequest: SerializedHTTPRequest,
  ) => Record<string, any>;

  constructor(configuration: Configuration<TCE>) {
    const {
      redis,
      pack,
      unpack,
      serverId,
      lockTTL,
      prefix,
      customEvents,
      customEventTTL,
      deriveContext,
    } = configuration;
    this.pub = redis.duplicate();
    this.sub = redis.duplicate();
    this.pack = pack;
    this.unpack = unpack;
    this.serverId = serverId;
    this.lockTTL = lockTTL ?? 10_000;
    this.customEventTTL = customEventTTL ?? 30_000;
    this.prefix = prefix ?? 'collab';
    this.lockPrefix = `${this.prefix}Lock`;
    this.msgChannel = `${this.prefix}Msg`;
    this.customEvents = (customEvents as any) ?? ({} as any as CustomEvents);
    this.deriveContext = deriveContext ?? (() => ({}));
    // CCC #999: a pre-#999 node routes to the lease value it reads (`v2:<serverId>`), so listen there too.
    this.sub.subscribe(
      this.msgChannel,
      `${this.msgChannel}:${this.serverId}`,
      `${this.msgChannel}:${leaseValue(this.serverId)}`,
    );
    this.sub.on('messageBuffer', this.handleRedisMessage);
    harden(this.pub, 'collab-pub');
    harden(this.sub, 'collab-sub');
    this.leases = new CollabLeases({
      redis: this.pub,
      serverId: this.serverId,
      ttlMs: this.lockTTL,
      keyOf: (documentName) => this.getKey(documentName),
      resident: (documentName) =>
        this.instance.documents.has(documentName) ||
        this.instance.loadingDocuments.has(documentName),
      onLost: (documentName) => {
        delete this.lockPromises[documentName];
        closeDocumentConnections(
          this.instance.documents.get(documentName),
          Object.values(this.proxyConnections),
        );
      },
    });
  }
  private getKey(documentName: string) {
    return `${this.lockPrefix}:${documentName}`;
  }

  private closeProxy(socketId: string) {
    const entry = this.proxyConnections[socketId];
    if (entry) {
      delete this.proxyConnections[socketId];
      const { socket, clientConnection } = entry;
      // The origin socket is already gone; don't echo a close message back
      socket.markClosed();
      clientConnection.handleClose({
        code: 1000,
        reason: 'provider_initiated',
      });
    }
  }

  private handleProxyMessage(
    msg: Pick<RSAMessageProxy, 'replyTo' | 'message' | 'serializedHTTPRequest'>,
  ) {
    const { replyTo, message, serializedHTTPRequest } = msg;
    const { headers } = serializedHTTPRequest;
    const socketId = headers['sec-websocket-key'];
    let entry = this.proxyConnections[socketId];
    if (!entry) {
      const socket = new CollabProxySocket(
        this.pub,
        this.pack,
        replyTo,
        socketId,
      );
      // A proxy connection with no live documents (client left the page, auth
      // failed, or the origin server crashed) is reaped by hocuspocus' message
      // timeout. Dispose it silently in that case: relaying the timeout close
      // to the origin would kill the client's real socket, which may be busy
      // serving other documents. Genuine protocol closes are still relayed.
      socket.onClose = (code, reason) => {
        delete this.proxyConnections[socketId];
        if (code !== ConnectionTimeout.code) {
          const msg: RSAMessageClose = {
            type: 'close',
            code,
            reason,
            socketId,
          };
          this.pub.publish(replyTo, this.pack(msg));
        }
      };
      const clientConnection = this.instance.handleConnection(
        socket,
        toWebRequest(serializedHTTPRequest),
        this.deriveContext(serializedHTTPRequest),
      );
      entry = { clientConnection, socket };
      this.proxyConnections[socketId] = entry;
    }
    // CCC (#790): a copy, as the origin path makes. msgpackr's `message` is a view into the Redis reply buffer, and a
    // lib0 before 0.2.120 reads a length prefix past a view's end into whatever that buffer holds next (the workspace
    // pins 0.2.120, which throws instead; this keeps the decode inside the frame whatever lib0 resolves).
    entry.clientConnection.handleMessage(new Uint8Array(message));
  }

  private getLock(documentName: string) {
    return this.pub
      .get(this.getKey(documentName))
      .then((v) => this.leases.ownerOf(documentName, v)); // CCC #999
  }

  private getOrClaimLock(documentName: string) {
    const lockPromise = this.pub
      .set(
        this.getKey(documentName),
        leaseValue(this.serverId), // CCC #999: `v2:<serverId>`
        'PX',
        this.lockTTL,
        'NX',
        'GET',
      )
      .then((v) => this.leases.ownerOf(documentName, v)); // CCC #999: the owner's serverId (a plain value: pre-#999)
    this.lockPromises[documentName] = lockPromise;
    // Briefly cache the serverId that claimed the doc to reduce load on redis
    // When the claimant unloads the doc, it will send an unload message to immediately clear this
    // a lockTTL / 2 guarantees stale reads < lockTTL upon server crash
    setTimeout(() => {
      delete this.lockPromises[documentName];
    }, this.lockTTL / 2);
    return lockPromise;
  }

  private getOrClaimLockThrottled(documentName: string) {
    const existingWorkerIdPromise = this.lockPromises[documentName];
    if (existingWorkerIdPromise) return existingWorkerIdPromise;
    return this.getOrClaimLock(documentName);
  }

  private handleRedisMessage = async (
    _channel: Buffer,
    packedMessage: Buffer,
  ) => {
    const msg = this.unpack(packedMessage) as RSAMessage;
    const { type } = msg;
    if (type === 'proxy') {
      this.handleProxyMessage(msg);
      return;
    }
    if (type === 'closeProxy') {
      this.closeProxy(msg.socketId);
      return;
    }
    if (type === 'unload') {
      delete this.lockPromises[msg.documentName];
      return;
    }
    if (type === 'customEventStart') {
      const { documentName, eventName, payload, replyTo, replyId } = msg;
      let reply: RSAMessageCustomEventComplete | RSAMessageCustomEventError;
      try {
        const result = await this.handleEventLocally(
          eventName as Extract<keyof TCE, string>,
          documentName,
          payload,
        );
        reply = { type: 'customEventComplete', replyId, payload: result };
      } catch (err) {
        let error: RSAMessageCustomEventError['error'];
        if (err instanceof HttpException) {
          error = { status: err.getStatus(), response: err.getResponse() };
        } else {
          this.logger.error(
            { err, eventName, documentName },
            'Collaboration operation failed on owner',
          );
          error = { message: err instanceof Error ? err.message : String(err) };
        }
        reply = { type: 'customEventError', replyId, error };
      }
      this.pub.publish(`${replyTo}`, this.pack(reply));
      return;
    }
    if (type === 'customEventComplete' || type === 'customEventError') {
      const pending = this.pendingReplies.get(msg.replyId);
      if (!pending) return;
      if (type === 'customEventComplete') {
        pending.resolve(msg.payload);
      } else {
        const { error } = msg;
        pending.reject(
          'status' in error
            ? rebuildHttpError(error.response, error.status)
            : new Error(error.message),
        );
      }
      return;
    }
    const { socketId } = msg;
    const entry = this.originConnections[socketId];
    if (!entry) {
      // origin socket already cleaned up
      return;
    }
    const { socket } = entry;
    if (type === 'close') {
      socket.close(msg.code, msg.reason);
    } else if (type === 'send') {
      socket.send(msg.message);
    }
  };

  // CCC #999: is this node the document's verified lease holder now (the table sequencer pads only then)?
  holdsLease(documentName: string): boolean {
    return this.leases.holds(documentName);
  }

  async releaseLock(documentName: string) {
    return this.leases.release(documentName); // CCC #999: only while the key is still ours
  }

  /** CCC #999: a document resident here whose lease another node took is routed like one not loaded here. */
  private servesLocally(documentName: string) {
    return (
      this.instance.documents.has(documentName) &&
      !this.leases.lost(documentName)
    );
  }

  private async handleEventLocally<TName extends Extract<keyof TCE, string>>(
    eventName: TName,
    documentName: string,
    payload: any,
  ) {
    const handler = this.customEvents[eventName];
    if (!handler) throw new Error(`Invalid eventName: ${eventName}`);
    const result = await handler(documentName, payload);
    return result as Promise<ReturnType<TCE[TName]>>;
  }

  async handleEvent<TName extends Extract<keyof TCE, string>>(
    eventName: TName,
    documentName: string,
    payload: any,
    // if true, don't claim the lock. Useful for targeting pages that are currently open
    onlyIfOpen = false,
  ) {
    if (this.servesLocally(documentName)) {
      return this.handleEventLocally(eventName, documentName, payload);
    }
    if (this.instance.documents.has(documentName)) delete this.lockPromises[documentName]; // CCC #999: lost, re-read

    const proxyTo = await (onlyIfOpen
      ? this.getLock(documentName)
      : this.getOrClaimLockThrottled(documentName));

    if (!proxyTo && onlyIfOpen) {
      return;
    }

    if (proxyTo && proxyTo !== this.serverId) {
      const replyId = ++this.replyIdCounter;
      // another server owns the doc
      const proxyMessage: RSAMessageCustomEventStart = {
        eventName,
        documentName,
        payload,
        replyTo: `${this.msgChannel}:${this.serverId}`,
        replyId,
        type: 'customEventStart',
      };
      let timeout: NodeJS.Timeout;
      try {
        return await new Promise<Awaited<ReturnType<TCE[TName]>>>(
          (resolve, reject) => {
            this.pendingReplies.set(replyId, { resolve, reject });
            timeout = setTimeout(() => reject(new Error('TIMEOUT')), this.customEventTTL);
            this.pub
              .publish(`${this.msgChannel}:${proxyTo}`, this.pack(proxyMessage))
              .catch(reject);
          },
        );
      } finally {
        clearTimeout(timeout);
        this.pendingReplies.delete(replyId);
      }
    }
    // This server owns the document, but hocuspocus hasn't loaded it yet
    return this.handleEventLocally(eventName, documentName, payload);
  }

  async lockDocument(documentName: string) {
    const proxyTo = await this.getOrClaimLockThrottled(documentName);
    if (
      (proxyTo && proxyTo !== this.serverId) ||
      !(await this.leases.acquire(documentName, true)) // CCC #999
    ) {
      throw new Error(`Could not lock document: ${documentName}`);
    }
    return () => this.releaseLock(documentName);
  }

  /* WebSocket Server Hooks */
  onSocketOpen(
    ws: WebSocketLike,
    serializedHTTPRequest: SerializedHTTPRequest,
  ): ClientConnection {
    const socketId = serializedHTTPRequest.headers['sec-websocket-key'];
    const clientConnection = this.instance.handleConnection(
      ws,
      toWebRequest(serializedHTTPRequest),
      this.deriveContext(serializedHTTPRequest),
    );
    this.originConnections[socketId] = { clientConnection, socket: ws };
    // CCC (UPSTREAM_MODIFICATIONS.md, #790): hand the connection back so the gateway can forward ws pongs to
    // `touch()` (authz/collab-ingress/socket-keepalive.ts).
    return clientConnection;
  }

  async onSocketMessage(
    serializedHTTPRequest: SerializedHTTPRequest,
    detachableMsg: ArrayBuffer,
  ) {
    const socketId = serializedHTTPRequest.headers['sec-websocket-key'];
    const entry = this.originConnections[socketId];
    if (!entry) return;
    const { clientConnection } = entry;

    let message: Uint8Array;
    let documentName: string;
    let isAuth = false;
    try {
      message = new Uint8Array(detachableMsg.slice());
      const tmpMsg = new IncomingMessage(detachableMsg);
      const documentNameAndSessionId = tmpMsg.readVarString();
      // session-aware providers suffix the documentName with \0sessionId
      const sepIdx = documentNameAndSessionId.indexOf('\0');
      documentName =
        sepIdx === -1
          ? documentNameAndSessionId
          : documentNameAndSessionId.slice(0, sepIdx);
      try {
        isAuth = tmpMsg.readVarUint() === MessageType.Auth; // CCC #999: a new document connection
      } catch {
        // no type: Hocuspocus refuses it
      }
    } catch (error) {
      entry.socket.close(Unauthorized.code, Unauthorized.reason);
      return;
    }
    if (this.servesLocally(documentName)) {
      clientConnection.handleMessage(message);
      return;
    }
    // CCC #999 (W1): a new connection, or a document whose lease this node lost, re-reads the owner: a cached owner may
    // have unloaded since, and would reload the document without the lease (its load is refused now; this avoids it).
    if (isAuth || this.instance.documents.has(documentName)) {
      delete this.lockPromises[documentName];
    }

    const proxyTo = await this.getOrClaimLockThrottled(documentName);
    if (proxyTo && proxyTo !== this.serverId) {
      // Proxied messages bypass handleMessage, so refresh the connection's
      // idle clock or hocuspocus' message timeout would reap the real socket.
      // CCC (#790): through the public `touch()` only. Upstream also rewrote
      // the private `connectionEstablishedAt`, which reopens the pre-auth
      // deadline: frames naming a document another node owns would then keep
      // an unauthenticated socket open forever. The cost: a socket whose every
      // document is owned by another node (a rolling deploy's overlap; one
      // collab node otherwise) is closed at that deadline and reconnects.
      clientConnection.touch();
      // another server owns the doc
      const proxyMessage: RSAMessageProxy = {
        serializedHTTPRequest: serializedHTTPRequest,
        replyTo: `${this.msgChannel}:${this.serverId}`,
        message,
        type: 'proxy',
      };
      const msg = this.pack(proxyMessage);
      this.pub.publish(`${this.msgChannel}:${proxyTo}`, msg);
      return;
    }
    // This server owns the document, but hocuspocus hasn't loaded it yet
    clientConnection.handleMessage(message);
  }

  onSocketClose(socketId: string, code?: number, reason?: ArrayBuffer) {
    const entry = this.originConnections[socketId];
    if (!entry) return;
    delete this.originConnections[socketId];
    entry.clientConnection.handleClose({
      code: code ?? 1000,
      reason: reason ? Buffer.from(reason).toString() : '',
    });
    const msg: RSAMessageCloseProxy = { type: 'closeProxy', socketId };
    this.pub.publish(this.msgChannel, this.pack(msg)).catch(() => {});
  }

  /* Hocuspocus hooks */
  async onConfigure({ instance }: onConfigurePayload) {
    this.instance = instance;
  }

  async onLoadDocument(data: onLoadDocumentPayload) {
    const { documentName } = data;
    // CCC #999: claim (or renew) the lease; another node's lease refuses the load (the document is destroyed, never
    // resident), so a proxied or stale-routed load never makes a second live copy. It runs after the row was read
    // (RedisSync is the last extension): the refusal comes before anything is served, not before the read.
    if (!(await this.leases.acquire(documentName))) {
      throw leaseLoadRefusal(data.requestHeaders);
    }
  }

  async afterUnloadDocument(data: afterUnloadDocumentPayload) {
    const { documentName } = data;
    // CCC #999: a newer lifetime of the document (re-loaded while this one unloaded) keeps the lease.
    if (
      this.instance.documents.has(documentName) ||
      this.instance.loadingDocuments.has(documentName)
    ) {
      return;
    }
    this.releaseLock(documentName);
    // Broadcast to cluster to immediately remove the cached redis value
    const msg: RSAMessageUnload = { type: 'unload', documentName };
    this.pub.publish(this.msgChannel, this.pack(msg));
  }

  async onDestroy() {
    for (const reply of this.pendingReplies.values()) {
      reply.reject(new Error('Collaboration relay stopped'));
    }
    this.leases.stopAll(); // CCC #999
    this.pub.disconnect(false);
    this.sub.disconnect(false);
  }
}

/**
 * wiki-v2 #650: the owner's HttpException, rebuilt on the caller. A 503 comes back as a `ServiceUnavailableException`
 * (an owner's `CollabQuiescedException`/`PageCompactingException`), because the fork's `RetryAfterFilter` matches that
 * class: a plain `HttpException(…, 503)` would leave without the `Retry-After` every engine 503 carries. Only an
 * object body is rebuilt that way (Nest keeps an object body as is, but wraps a string one), so the body is always the
 * owner's, byte for byte.
 */
function rebuildHttpError(response: string | object, status: number) {
  return status === 503 && typeof response === 'object' && response !== null
    ? new ServiceUnavailableException(response)
    : new HttpException(response, status);
}
