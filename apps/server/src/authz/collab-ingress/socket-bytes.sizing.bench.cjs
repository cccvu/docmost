// CCC collab integration — NOT upstream Docmost code (#810, ADR 0036). Not a test: the measurement behind
// COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES and COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES (socket-bytes.sizing.spec.ts says how
// to run it), and behind limits.ts's fragment figures (#1728). Heap per frame ws queues for a client that never reads, per
// pong ws's autoPong queues, per TCP read ws holds while it assembles a frame, and per non-final fragment ws holds while
// it assembles a message, all on a REAL loopback TCP socket.
// Usage: node --expose-gc socket-bytes.sizing.bench.cjs <ws package dir> [fragment <n>]
const WS = require(process.argv[2]);
const net = require('net');
const N = 100000;
const mem = () => {
  gc();
  gc();
  return process.memoryUsage();
};
const per = (a, b, key, n) => +((b[key] - a[key]) / n).toFixed(1);
const serverWith = (opts) => new Promise((resolve) => {
  const wss = new WS.WebSocketServer({ port: 0, perMessageDeflate: false, ...opts }, () => resolve(wss));
});
// a raw TCP client: upgrades, then never reads again
const pausedClient = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => {
    s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  });
  s.on('error', () => {}); // the bench tears the socket down itself; a reset must not crash the run
  s.once('data', () => {
    s.pause();
    resolve(s);
  });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function open(opts) {
  const wss = await serverWith(opts);
  const conn = new Promise((r) => wss.once('connection', r));
  const client = await pausedClient(wss.address().port);
  const ws = await conn;
  return { wss, client, ws, done: () => (client.destroy(), ws.terminate(), wss.close()) };
}
async function backUp(ws) {
  // fill the kernel's buffers so every later write waits in ws's (Node's) send buffer
  for (let i = 0; i < 64 && ws.bufferedAmount < 4 * 1024 * 1024; i++) {
    ws.send(Buffer.alloc(1024 * 1024));
    await sleep(5);
  }
}
async function outbound(shared, size) {
  const s = await open({});
  await backUp(s.ws);
  const one = new Uint8Array(size);
  const cb = () => {};
  const m0 = mem();
  const b0 = s.ws.bufferedAmount;
  for (let i = 0; i < N; i++) s.ws.send(shared ? one : new Uint8Array(size), cb);
  const m1 = mem();
  const out = { kind: shared ? 'outbound_shared' : 'outbound_distinct', size, bufferedPerFrame: +((s.ws.bufferedAmount - b0) / N).toFixed(1), heapPerFrame: per(m0, m1, 'heapUsed', N), arrayBuffersPerFrame: per(m0, m1, 'arrayBuffers', N) };
  s.done();
  return out;
}
async function pongs(autoPong) {
  // ws >= 8.23 terminates a socket at 60 pending auto-pongs (maxPendingAutoPongs); 0 lifts that cap so this still
  // measures the heap per queued pong (older ws ignores the option)
  const s = await open(autoPong ? { autoPong, maxPendingAutoPongs: 0 } : { autoPong });
  await backUp(s.ws);
  let pings = 0;
  s.ws.on('ping', () => pings++);
  const ping = Buffer.from([0x89, 0x80, 0, 0, 0, 0]); // an empty masked ping: 6 bytes on the wire
  const batch = Buffer.concat(Array(1000).fill(ping));
  const m0 = mem();
  const b0 = s.ws.bufferedAmount;
  for (let i = 0; i < N / 1000; i++) s.client.write(batch);
  const deadline = performance.now() + 60000;
  while (pings < N) {
    if (performance.now() > deadline) throw new Error(`pongs(${autoPong}): only ${pings} of ${N} pings arrived in 60 s`);
    await sleep(10);
  }
  const m1 = mem();
  const out = { kind: autoPong ? 'pong_auto' : 'pong_off', bufferedPerPing: +((s.ws.bufferedAmount - b0) / N).toFixed(2), heapPerPing: per(m0, m1, 'heapUsed', N), arrayBuffersPerPing: per(m0, m1, 'arrayBuffers', N) };
  s.done();
  return out;
}
async function inbound(size, chunks) {
  // a frame ws is still assembling, delivered in `size`-byte TCP reads (each write waits for the server to read it)
  const s = await open({ maxPayload: 64 * 1024 * 1024, maxBufferedChunks: chunks + 10 });
  let reads = 0;
  s.ws._socket.on('data', () => reads++);
  const head = Buffer.alloc(14);
  head[0] = 0x82;
  head[1] = 0x80 | 127;
  head.writeBigUInt64BE(BigInt(chunks * size * 4), 2);
  s.client.setNoDelay(true);
  s.client.write(head);
  await sleep(20);
  const m0 = mem();
  const r0 = reads;
  for (let i = 0; i < chunks; i++) {
    s.client.write(Buffer.alloc(size));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }
  await sleep(200);
  const m1 = mem();
  const n = reads - r0;
  const out = { kind: 'inbound_read', size, reads: n, heapPerRead: per(m0, m1, 'heapUsed', n), arrayBuffersPerRead: per(m0, m1, 'arrayBuffers', n) };
  s.done();
  return out;
}
/** One masked data frame with FIN clear (the first carries the binary opcode, the rest are continuations), zero mask. */
function fragmentFrame(first, size) {
  const len = size < 126 ? [size] : size < 65536 ? [126, size >> 8, size & 0xff] : [127, 0, 0, 0, 0, (size >>> 24) & 0xff, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff];
  return Buffer.concat([Buffer.from([first ? 0x02 : 0x00, 0x80 | len[0], ...len.slice(1), 0, 0, 0, 0]), Buffer.alloc(size)]);
}
async function inboundFragments(size, n, total) {
  // `n` non-final fragments of one message held on each of `k` sockets (receiver.js copies each fragment into its own
  // buffer and keeps it until the message ends), `k` chosen so the run holds about `total` fragments
  const k = Math.ceil(total / n);
  const wss = await serverWith({ maxPayload: n * size + 1, maxFragments: n });
  const pairs = [];
  for (let i = 0; i < k; i++) {
    const conn = new Promise((r) => wss.once('connection', r));
    const client = await pausedClient(wss.address().port);
    client.setNoDelay(true);
    pairs.push({ client, ws: await conn });
  }
  const held = () => pairs.reduce((a, p) => a + p.ws._receiver._fragments.length, 0);
  await sleep(500); // the previous run's sockets finish closing before the baseline
  const m0 = mem();
  const batch = Math.max(1, Math.floor((256 * 1024) / (size + 14)));
  for (const { client } of pairs) {
    for (let i = 0; i < n; i += batch) {
      const frames = [];
      for (let j = i; j < Math.min(n, i + batch); j++) frames.push(fragmentFrame(j === 0, size));
      client.write(Buffer.concat(frames));
      await new Promise((r) => setImmediate(r));
    }
  }
  const deadline = performance.now() + 60000;
  while (held() < n * k) {
    if (performance.now() > deadline) throw new Error(`inboundFragments(${size}, ${n}): only ${held()} of ${n * k} fragments held in 60 s`);
    await sleep(10);
  }
  await sleep(50);
  if (held() !== n * k || pairs.some((p) => p.ws.readyState !== 1)) throw new Error(`inboundFragments(${size}, ${n}): held ${held()} of ${n * k}`);
  const m1 = mem();
  const out = {
    kind: 'inbound_fragment', size, fragments: n, sockets: k,
    heapPerFragment: per(m0, m1, 'heapUsed', n * k), arrayBuffersPerFragment: per(m0, m1, 'arrayBuffers', n * k),
    // each copy is an unpooled Buffer whose native backing store is in neither heapUsed nor arrayBuffers; rss only reads
    // true as the first run of a fresh process (the `fragment <n>` mode), since earlier runs leave freed pages resident
    rssPerFragment: per(m0, m1, 'rss', n * k),
    heapPerSocket: Math.round((m1.heapUsed - m0.heapUsed) / k), arrayBuffersPerSocket: Math.round((m1.arrayBuffers - m0.arrayBuffers) / k),
  };
  for (const p of pairs) p.client.destroy(), p.ws.terminate();
  wss.close();
  return out;
}
(async () => {
  console.log(JSON.stringify({ node: process.version, ws: require(process.argv[2] + '/package.json').version }));
  if (process.argv[3] === 'fragment') {
    // `<ws dir> fragment <n>`: only the 1 B row at `n` fragments a socket, in this fresh process, for its rss
    console.log(JSON.stringify(await inboundFragments(1, +process.argv[4], 102400)));
    process.exit(0);
  }
  const fragments = [[1, 102400], [65536, 1024]].flatMap(([size, total]) => [64, 256, 1024].map((n) => () => inboundFragments(size, n, total)));
  for (const run of [() => outbound(true, 50), () => outbound(false, 50), () => outbound(true, 2048), () => outbound(false, 2048), () => pongs(true), () => pongs(false), () => inbound(128, 4000), ...fragments]) {
    console.log(JSON.stringify(await run()));
  }
  process.exit(0);
})();
