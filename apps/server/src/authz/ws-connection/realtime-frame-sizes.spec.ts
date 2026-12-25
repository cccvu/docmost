import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JwtService } from '@nestjs/jwt';
import { Server, type Socket } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { TokenService } from '../../core/auth/services/token.service';
import { COMMENT_EVENT_MAX_CHARS, TREE_RELAY_MAX_CHARS } from './realtime-page-events';
import {
  hardenRealtimeServer,
  REALTIME_GATEWAY_OPTIONS,
  REALTIME_OUTBOUND_QUEUE_CHARS,
  REALTIME_RELAY_BURST,
  REALTIME_RELAY_REFILL_PER_SEC,
  REALTIME_SOCKETS_PER_SESSION,
  realtimeAccessVerifier,
} from './realtime-socket-bounds';

/**
 * CCC sizing spec (ADR 0036) — NOT upstream Docmost code.
 *
 * Measures the largest honest /socket.io frames on a real socket.io server (built as the gateway builds it, with the
 * upgrade gate and bounds installed) and pins them against the bounds in realtime-socket-bounds.ts and
 * realtime-page-events.ts. Every bound is pinned to its value beside the measurement that justifies it, so changing a
 * bound without re-measuring here fails. Sizes are engine.io packet characters, the unit the outbound bound charges.
 */
const SECRET = 'frame-sizes-secret';
const env = {
  isHttps: () => false,
  getCookieExpiresIn: () => new Date(Date.now() + 60_000),
  getAppSecret: () => SECRET,
};
const jwt = new JwtService({ secret: SECRET });
const COOKIE = `authToken=${jwt.sign({ sub: 'u1', workspaceId: 'w1', type: 'access', sessionId: 's1' })}`;
const MiB = 1024 * 1024;
/** Fastify's default `bodyLimit`, which main.ts keeps: the largest comment create or update request body. */
const FASTIFY_BODY_LIMIT = 1024 * 1024;
/** engine.io's `maxHttpBufferSize` default, which the gateway keeps: the largest client message. */
const ENGINE_MAX_PAYLOAD = 1e6;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

interface Rig {
  http: HttpServer;
  io: Server;
  port: number;
  sockets: Socket[];
  received: unknown[];
  /** engine.io packet characters the server created (outbound) and read (inbound), in order */
  outbound: number[];
  inbound: number[];
}
let rig: Rig;
const clients: ClientSocket[] = [];
const packetChars = (data: unknown) => 1 + (typeof data === 'string' ? data.length : 0);

beforeAll(async () => {
  const http = createServer();
  const io = new Server(http, { cors: { origin: '*' }, transports: ['websocket'], ...REALTIME_GATEWAY_OPTIONS });
  hardenRealtimeServer(io, { verifyAccessToken: realtimeAccessVerifier(new TokenService(jwt, env as any), env) });
  const r: Rig = { http, io, port: 0, sockets: [], received: [], outbound: [], inbound: [] };
  io.engine.on('connection', (conn: any) => {
    conn.on('packetCreate', (p: { type: string; data?: unknown }) => p.type === 'message' && r.outbound.push(packetChars(p.data)));
    conn.on('packet', (p: { type: string; data?: unknown }) => p.type === 'message' && r.inbound.push(packetChars(p.data)));
  });
  io.on('connection', (s) => {
    r.sockets.push(s);
    s.on('message', (d: unknown) => r.received.push(d));
  });
  await new Promise<void>((res) => http.listen(0, '127.0.0.1', () => res()));
  r.port = (http.address() as AddressInfo).port;
  rig = r;
});
afterAll(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  rig.http.closeAllConnections?.();
  await rig.io.close();
});
beforeEach(() => {
  rig.outbound.length = 0;
  rig.inbound.length = 0;
  rig.received.length = 0;
});

async function connect(): Promise<{ client: ClientSocket; server: Socket; messages: unknown[] }> {
  const before = rig.sockets.length;
  const client = ioClient(`http://127.0.0.1:${rig.port}`, { transports: ['websocket'], extraHeaders: { cookie: COOKIE }, reconnection: false });
  clients.push(client);
  const messages: unknown[] = [];
  client.on('message', (d: unknown) => messages.push(d));
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('connect_error', reject);
  });
  await until(() => rig.sockets.length > before, 2000, 'the server socket');
  rig.outbound.length = 0; // the CONNECT and its ack: only the measured frame stays
  rig.inbound.length = 0;
  return { client, server: rig.sockets[rig.sockets.length - 1], messages };
}

/** A comment row as `commentRepo.findById(…, { includeCreator, includeResolvedBy })` returns it, around `content`. */
const commentRow = (content: unknown, selection: string) => ({
  id: randomUUID(),
  content,
  selection,
  type: 'inline',
  creatorId: randomUUID(),
  pageId: randomUUID(),
  parentCommentId: null,
  resolvedById: null,
  resolvedAt: null,
  workspaceId: randomUUID(),
  spaceId: randomUUID(),
  createdAt: new Date(),
  editedAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  creator: { id: randomUUID(), name: 'N'.repeat(100), avatarUrl: `https://example.test/${'a'.repeat(200)}` },
  resolvedBy: null,
});

/**
 * The largest comment create body Fastify takes, filled with ASCII paragraph text: the most event characters a body
 * can carry, since the body's own escaping (`\"` for every quote of the content JSON) only shrinks the content, and a
 * non-ASCII character costs more body bytes than event characters.
 */
function largestCommentBody(): string {
  const build = (fill: number) => {
    const content = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'c'.repeat(fill) }] }] });
    return JSON.stringify({ pageId: randomUUID(), content, selection: 'selected text', type: 'inline' });
  };
  const fill = FASTIFY_BODY_LIMIT - Buffer.byteLength(build(0));
  const body = build(fill);
  expect(Buffer.byteLength(body)).toBe(FASTIFY_BODY_LIMIT);
  return body;
}

/** A loaded tree node as the SPA's sidebar holds it (features/page/tree/types.ts SpaceTreeNode). */
const treeNode = (spaceId: string, parentPageId: string | null, children: unknown[] = []) => ({
  id: randomUUID(),
  slugId: 'aB3dE5fG7h',
  name: 'A page title of a realistic length for the sidebar',
  icon: '📄',
  position: 'a0V',
  spaceId,
  parentPageId,
  hasChildren: children.length > 0,
  canEdit: true,
  children,
});

describe('the realtime bounds against the largest honest frames', () => {
  it('pins every bound this spec measures', () => {
    expect(REALTIME_OUTBOUND_QUEUE_CHARS).toBe(2 * MiB);
    expect(REALTIME_SOCKETS_PER_SESSION).toBe(32);
    expect(REALTIME_RELAY_BURST).toBe(20);
    expect(REALTIME_RELAY_REFILL_PER_SEC).toBe(5);
    expect(TREE_RELAY_MAX_CHARS).toBe(16 * 1024);
    expect(COMMENT_EVENT_MAX_CHARS).toBe(1.5 * MiB);
    expect(rig.io.engine.opts.maxHttpBufferSize).toBe(ENGINE_MAX_PAYLOAD);
  });

  it('a comment event from the largest comment body (about 1.05 M characters) fits under the send and outbound bounds, and a reading client gets it', async () => {
    const { client, server, messages } = await connect();
    const dto = JSON.parse(largestCommentBody());
    const event = { operation: 'commentCreated', pageId: dto.pageId, comment: commentRow(JSON.parse(dto.content), dto.selection) };
    server.emit('message', event);
    await until(() => messages.length === 1, 3000, 'the comment event');
    expect(rig.outbound).toHaveLength(1);
    const [frame] = rig.outbound;
    expect(frame).toBeGreaterThan(1_000_000); // measured near the body limit: the honest maximum
    expect(frame).toBeLessThan(1.1 * MiB);
    expect(frame).toBeLessThan(COMMENT_EVENT_MAX_CHARS);
    expect(COMMENT_EVENT_MAX_CHARS).toBeLessThan(REALTIME_OUTBOUND_QUEUE_CHARS);
    expect(client.connected).toBe(true);
  });

  it('a deleteTreeNode for a 2,000-page loaded subtree (about 0.5 MB) fits under maxHttpBufferSize and is delivered', async () => {
    const { client } = await connect();
    const spaceId = randomUUID();
    const root = treeNode(spaceId, null);
    const children = Array.from({ length: 20 }, () => treeNode(spaceId, root.id));
    for (const child of children) child.children = Array.from({ length: 99 }, () => treeNode(spaceId, child.id));
    root.children = children;
    expect(1 + 20 + 20 * 99).toBe(2_001);
    client.emit('message', { operation: 'deleteTreeNode', spaceId, payload: { node: root } });
    await until(() => rig.received.length === 1, 3000, 'the delete event');
    expect(rig.inbound).toHaveLength(1);
    const [frame] = rig.inbound;
    expect(frame).toBeGreaterThan(400_000);
    expect(frame).toBeLessThan(ENGINE_MAX_PAYLOAD);
    expect(client.connected).toBe(true);
  });

  it('an honest tree event (a new page with a long title) is far under the relay size bound, and a full burst of the largest relays fits one queue', async () => {
    const { client } = await connect();
    const spaceId = randomUUID();
    const node = { ...treeNode(spaceId, randomUUID()), name: 'T'.repeat(500) };
    client.emit('message', { operation: 'addTreeNode', spaceId, payload: { parentId: node.parentPageId, index: 0, data: node } });
    await until(() => rig.received.length === 1, 3000, 'the tree event');
    expect(rig.inbound).toHaveLength(1);
    const [frame] = rig.inbound;
    expect(frame).toBeLessThan(1_500);
    expect(frame * 8).toBeLessThan(TREE_RELAY_MAX_CHARS);
    // one session's whole burst of relays at the size bound, with their envelopes, fits one receiver's outbound queue
    const relayEnvelope = '2["message",]'.length + 1;
    expect(REALTIME_RELAY_BURST * (TREE_RELAY_MAX_CHARS + relayEnvelope)).toBeLessThan(REALTIME_OUTBOUND_QUEUE_CHARS);
  });
});
