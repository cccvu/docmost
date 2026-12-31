import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { Server } from 'socket.io';
import { WebSocket, WebSocketServer } from 'ws';
import { REALTIME_GATEWAY_OPTIONS, REALTIME_MAX_FRAGMENTS, RealtimeWsServer } from '../ws-connection/realtime-socket-bounds';
import { COLLAB_MAX_PAYLOAD_BYTES, COLLAB_WS_SERVER_OPTIONS } from './limits';

/**
 * CCC spec (#1728) — NOT upstream Docmost code.
 *
 * ws's `maxFragments` on a REAL ws server built from the collab options (and the /socket.io server class), driven by a
 * ws client sending raw non-final frames. ws counts every data frame of a message, the final one included, and holds
 * each non-final fragment as its own buffer until the message ends; the frame past the cap closes the socket 1008. The
 * held count is read from ws's receiver (`_fragments`) only to observe it.
 *
 * The cap rule: Chromium splits an outgoing message into frames of about 64 KiB, so a message of maxPayload bytes can
 * arrive in maxPayload / 64 KiB + 1 frames (a short first or last one); each cap is at least twice maxPayload / 64 KiB.
 */
const BROWSER_FRAME_BYTES = 64 * 1024;
const COLLAB_CAP = COLLAB_WS_SERVER_OPTIONS.maxFragments;

/** A browser-like split of `message`: a short head, then 64 KiB frames (the last one shorter). */
function browserSplit(message: Buffer, head = 1000): Buffer[] {
  const frames = [message.subarray(0, head)];
  for (let at = head; at < message.length; at += BROWSER_FRAME_BYTES) frames.push(message.subarray(at, at + BROWSER_FRAME_BYTES));
  return frames;
}

async function until(pred: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!pred()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

interface Conn {
  client: WebSocket;
  server: WebSocket;
  delivered: number[];
  errors: Array<Error & { code?: string }>;
  closeCode: () => number | null;
  held: () => number;
}

const servers: WebSocketServer[] = [];
const clients: WebSocket[] = [];

async function serve(make: (ready: () => void) => WebSocketServer): Promise<WebSocketServer> {
  let wss!: WebSocketServer;
  await new Promise<void>((resolve) => (wss = make(resolve)));
  servers.push(wss);
  return wss;
}

async function connect(wss: WebSocketServer): Promise<Conn> {
  const delivered: number[] = [];
  const errors: Array<Error & { code?: string }> = [];
  const accepted = new Promise<WebSocket>((resolve) =>
    wss.once('connection', (ws: WebSocket) => {
      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => delivered.push((data as Buffer).length));
      ws.on('error', (err) => errors.push(err));
      resolve(ws);
    }),
  );
  const client = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
  clients.push(client);
  let code: number | null = null;
  client.on('close', (c) => (code = c));
  client.on('error', () => {}); // the server's 1008 close is the outcome under test
  await new Promise<void>((resolve, reject) => client.once('open', () => resolve()).once('error', reject));
  const server = await accepted;
  return { client, server, delivered, errors, closeCode: () => code, held: () => (server as any)._receiver._fragments.length };
}

/** Sends `frames` as one message; every frame but the last is non-final. */
function sendFrames(c: Conn, frames: Buffer[], binary = true): void {
  frames.forEach((f, i) => c.client.send(f, { binary, fin: i === frames.length - 1 }));
}

const ONE = Buffer.from([0x61]);
const ones = (n: number) => Array<Buffer>(n).fill(ONE);

let collab: WebSocketServer;
beforeAll(async () => {
  collab = await serve((ready) => new WebSocketServer({ port: 0, host: '127.0.0.1', ...COLLAB_WS_SERVER_OPTIONS }, ready));
});
afterEach(() => {
  for (const c of clients.splice(0)) c.terminate();
});
afterAll(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

/** /socket.io's maxPayload as engine.io passes it to its ws server (`maxHttpBufferSize`), with the gateway's options. */
async function realtimeWsOptions(): Promise<{ maxPayload: number; maxFragments: number }> {
  const io = new Server(createServer(), { ...REALTIME_GATEWAY_OPTIONS, transports: ['websocket'] });
  const ws = (io.engine as any).ws as WebSocketServer;
  expect(ws).toBeInstanceOf(RealtimeWsServer);
  const { maxPayload, maxFragments } = ws.options as { maxPayload: number; maxFragments: number };
  await new Promise((r) => io.close(r));
  return { maxPayload, maxFragments };
}

describe('#1728 ws maxFragments on the collab ws server', () => {
  it(`a message in exactly maxFragments (${COLLAB_CAP}) frames is delivered, holding ${COLLAB_CAP - 1} fragments before its last`, async () => {
    const c = await connect(collab);
    for (const f of ones(COLLAB_CAP - 1)) c.client.send(f, { binary: true, fin: false });
    await until(() => c.held() === COLLAB_CAP - 1, 'the non-final fragments to be held');
    expect(c.delivered).toEqual([]);
    c.client.send(ONE, { binary: true, fin: true });
    await until(() => c.delivered.length === 1, 'the message');
    expect(c.delivered).toEqual([COLLAB_CAP]);
    expect(c.held()).toBe(0);
    expect(c.errors).toEqual([]);
    expect(c.client.readyState).toBe(WebSocket.OPEN);
  });

  it('a message in maxFragments + 1 frames closes the socket 1008 (WS_ERR_TOO_MANY_BUFFERED_PARTS), nothing delivered', async () => {
    const c = await connect(collab);
    sendFrames(c, ones(COLLAB_CAP + 1));
    await until(() => c.closeCode() !== null, 'the server to close');
    expect(c.closeCode()).toBe(1008);
    expect(c.delivered).toEqual([]);
    expect(c.errors.map((e) => [e.code, e.message])).toEqual([['WS_ERR_TOO_MANY_BUFFERED_PARTS', 'Too many message fragments']]);
  });

  it('a socket that never finishes its message holds at most maxFragments fragments; the next frame closes it', async () => {
    const c = await connect(collab);
    for (const f of ones(COLLAB_CAP)) c.client.send(f, { binary: true, fin: false });
    await until(() => c.held() === COLLAB_CAP, 'the non-final fragments to be held');
    expect(c.client.readyState).toBe(WebSocket.OPEN);
    expect(c.errors).toEqual([]);
    c.client.send(ONE, { binary: true, fin: false });
    await until(() => c.closeCode() !== null, 'the server to close');
    expect(c.closeCode()).toBe(1008);
    expect(c.held()).toBeLessThanOrEqual(COLLAB_CAP);
    expect(c.delivered).toEqual([]);
    expect(c.errors.map((e) => e.code)).toEqual(['WS_ERR_TOO_MANY_BUFFERED_PARTS']);
  });

  it('the cap rule: at least twice maxPayload / 64 KiB, for collab and for /socket.io', async () => {
    expect(COLLAB_CAP).toBeGreaterThanOrEqual(2 * Math.ceil(COLLAB_MAX_PAYLOAD_BYTES / BROWSER_FRAME_BYTES));
    const realtime = await realtimeWsOptions();
    expect(realtime.maxFragments).toBe(REALTIME_MAX_FRAGMENTS);
    expect(REALTIME_MAX_FRAGMENTS).toBeGreaterThanOrEqual(2 * Math.ceil(realtime.maxPayload / BROWSER_FRAME_BYTES));
  });

  it('an honest maxPayload message split as a browser splits it (64 KiB frames, a short head) is delivered', async () => {
    const message = Buffer.alloc(COLLAB_MAX_PAYLOAD_BYTES);
    const frames = browserSplit(message);
    expect(frames).toHaveLength(Math.ceil(COLLAB_MAX_PAYLOAD_BYTES / BROWSER_FRAME_BYTES) + 1);
    const c = await connect(collab);
    sendFrames(c, frames);
    await until(() => c.delivered.length === 1 || c.closeCode() !== null, 'the message', 15_000);
    expect(c.delivered).toEqual([COLLAB_MAX_PAYLOAD_BYTES]);
    expect(c.errors).toEqual([]);
  }, 20_000);
});

describe('#1728 ws maxFragments on the /socket.io ws server (RealtimeWsServer)', () => {
  it('an honest maxPayload text message split as a browser splits it is delivered, within REALTIME_MAX_FRAGMENTS', async () => {
    const { maxPayload } = await realtimeWsOptions();
    const wss = await serve((ready) => new RealtimeWsServer({ port: 0, host: '127.0.0.1', maxPayload }, ready));
    expect(wss.options).toMatchObject({ maxPayload, maxFragments: REALTIME_MAX_FRAGMENTS });
    const frames = browserSplit(Buffer.alloc(maxPayload, 0x78));
    expect(frames).toHaveLength(Math.ceil(maxPayload / BROWSER_FRAME_BYTES) + 1);
    expect(frames.length).toBeLessThanOrEqual(REALTIME_MAX_FRAGMENTS);
    const c = await connect(wss);
    sendFrames(c, frames, false);
    await until(() => c.delivered.length === 1 || c.closeCode() !== null, 'the message');
    expect(c.delivered).toEqual([maxPayload]);
    expect(c.errors).toEqual([]);
  });
});
