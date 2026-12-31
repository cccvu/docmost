import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COLLAB_CONNECTIONS_PER_USER,
  COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES,
  COLLAB_MAX_PAYLOAD_BYTES,
  COLLAB_OUTBOUND_BUFFER_FACTOR,
  COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES,
  COLLAB_PREAUTH_SOCKET_BYTES,
  COLLAB_PREAUTH_SOCKETS,
  COLLAB_PREAUTH_TOTAL_BYTES,
  COLLAB_SOCKET_TOTAL_BYTES,
  COLLAB_SOCKET_TOTAL_LOW_WATER_BYTES,
  COLLAB_WS_SERVER_OPTIONS,
} from './limits';

/**
 * #810 sizing: the per-frame and per-read heap overheads the byte accounting charges (limits.ts), against what ws
 * 8.23.4 really costs. Measured by socket-bytes.sizing.bench.cjs on a REAL loopback TCP socket whose client never
 * reads, on the production base image, with the fork's own ws mounted read-only:
 *
 *   docker run --rm --network none -v <docmost>/node_modules/.pnpm/ws@8.23.4/node_modules/ws:/ws:ro \
 *     -v <this dir>/socket-bytes.sizing.bench.cjs:/b.cjs:ro node:22-trixie-slim node --expose-gc /b.cjs /ws
 *
 * 2026-12-30, node:22-trixie-slim = Node 22.24.0 (production; the highest of three runs), and node:24-trixie-slim =
 * Node 24.24.0 for comparison (#1724):
 *
 *   per queued frame, 50 B payload      heap    ArrayBuffer   bufferedAmount
 *     distinct payload       node 22    397.3   58.0          52      overhead past bufferedAmount: 397 + 8 = 405
 *                            node 24    421.1   57.9          52                                    421 + 8 = 429
 *     shared (a broadcast)   node 22    309.7    7.9          52      310 + 8 = 318 (the payload is held once)
 *                            node 24    325.6    7.9          52
 *   (2048 B payloads: the same heap per frame, to 0.7 B)
 *   per ping, ws autoPong on node 22    155.2    8.0          2       a queued pong, outside every bound
 *                            node 24    163.2    9.2          2
 *   per ping, autoPong off   node 22      0.1    0.0          0
 *   per 128 B TCP read held in a frame ws is assembling:
 *                            node 22    234.4   128 (the read)        (the other runs: 233.5, 233.8)
 *                            node 24    242.5   128
 *   per non-final fragment ws holds in a message it is assembling (#1728; 2026-12-31, node 22 only):
 *     1 B payload            node 22    224.9   0.8 (the payload)     20,480 to 102,400 fragments a run
 *                                                                     (the other runs: 219.4 to 223.7 B of heap)
 *       resident (rss), each run alone in a fresh process (`fragment <n>`), 102,400 fragments:
 *         64 a socket 456.1, 256 a socket 468.7 / 485.3 / 495.8, 1024 a socket 523.8 B a fragment
 *     64 KiB payload         node 22    -       65,600 (payload + 64)  1,024 fragments a run, whose heap reading
 *                                                                     swings by up to 700 KB a run
 *
 * ws 8.23.1 (Node 22.23.5): the same costs (397.3 / 309.6 / 233.0, 155.3 B a pong). 8.23.4's receiver copies each
 * non-final fragment into its own unpooled buffer (the fragment rows) and frees consumed reads once per parse loop. A
 * copy's native backing store is in neither heapUsed nor arrayBuffers, so a fragment is taken at its resident cost:
 * 495.8 B, the highest run at 256 (heap included; the 1 B row is the worst case, since a fragment's payload is charged
 * as received bytes). It is outside both byte budgets and `maxFragments` bounds the count (limits.ts, #1728).
 * ws 8.21.0 on Node 22.23.5, for comparison: the same frame and read costs (397.3 / 309.6 / 232.8), and 206.0 B a
 * pong: ws 8.22.1 writes an empty frame in one write instead of two, so only the pong got cheaper. The pong row is
 * measured with `maxPendingAutoPongs: 0`, because ws >= 8.23 otherwise terminates a socket at 60 pending auto-pongs.
 * That stock cap does not change the decision below: autoPong stays off (the bounds keep one pong in flight, and
 * never terminate a slow honest client for its pings).
 *
 * So COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES = 512 covers a distinct frame's 405 B on production with 26% to spare (19%
 * on Node 24), and COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES = 288 a read's 234 B with 23% (19% on Node 24); 256 would
 * leave 234 B under the 10% margin below (#996). A Node or ws upgrade re-runs the bench and updates this table, the
 * assertions below and the per-read figure preauth-slots.spec.ts repeats.
 */
/** What the table above was measured on; the tripwire below goes red when either moves (#834). */
const MEASURED_WS = '8.23.4';
const MEASURED_IMAGE_NODE_MAJOR = 22;
const MEASURED_NODE22 = { frameDistinct: 397.3 + 8.0, frameShared: 309.7 + 7.9, pong: 155.2 + 8.0, read: 234.4, fragment: 495.8 };
const MEASURED_NODE24 = { frameDistinct: 421.1 + 7.9, frameShared: 325.6 + 7.9, pong: 163.2 + 9.2, read: 242.5 };
const MiB = 1024 * 1024;

describe('#810 sizing: the byte accounting overheads cover the measured heap', () => {
  it('the per-frame overhead covers a queued frame on node 22 (production) and node 24', () => {
    for (const m of [MEASURED_NODE22, MEASURED_NODE24]) {
      expect(COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES).toBeGreaterThanOrEqual(Math.max(m.frameDistinct, m.frameShared));
    }
    expect(COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES).toBeGreaterThanOrEqual(1.2 * MEASURED_NODE22.frameDistinct); // production margin
  });

  it('the per-read overhead covers a held TCP read on node 22 (production) and node 24', () => {
    for (const m of [MEASURED_NODE22, MEASURED_NODE24]) expect(COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES).toBeGreaterThanOrEqual(m.read);
    expect(COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES).toBeGreaterThanOrEqual(1.1 * MEASURED_NODE22.read);
  });

  it('one socket fed tiny frames holds a few MB of heap, not 62 MB', () => {
    const allowance = COLLAB_OUTBOUND_BUFFER_FACTOR * COLLAB_MAX_PAYLOAD_BYTES + 52; // its largest frame: 52 B
    const before = Math.floor(allowance / 52); // #790: only the bytes counted
    const now = Math.floor(allowance / (52 + COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES));
    expect(before * MEASURED_NODE22.frameDistinct).toBeGreaterThan(60 * 1e6);
    expect(now * MEASURED_NODE22.frameDistinct).toBeLessThan(6.5 * 1e6);
    // and one account's 32 such sockets stay well under docmost's 1 GiB heap (counting bytes only, they pass it)
    expect(COLLAB_CONNECTIONS_PER_USER * before * MEASURED_NODE22.frameDistinct).toBeGreaterThan(1024 * MiB);
    expect(COLLAB_CONNECTIONS_PER_USER * now * MEASURED_NODE22.frameDistinct).toBeLessThan(256 * MiB);
  });

  it('with autoPong on, one socket’s pre-auth allowance of pings would be hundreds of MB; it is off', () => {
    // one unauthenticated socket's 9 MiB of 6-byte pings, each queueing a pong behind a socket that never reads: about
    // 257 MB on ws 8.23.4 (it was 336 MB on ws 8.21, before ws 8.22.1 wrote an empty frame in one write, #996)
    expect((COLLAB_PREAUTH_SOCKET_BYTES / 6) * MEASURED_NODE22.pong).toBeGreaterThan(250 * 1e6);
    expect(COLLAB_WS_SERVER_OPTIONS.autoPong).toBe(false);
  });

  it('the budget: 128 MiB, cut down to 112 MiB (each pass buys 16 MiB)', () => {
    expect(COLLAB_SOCKET_TOTAL_BYTES).toBe(128 * MiB);
    expect(COLLAB_SOCKET_TOTAL_LOW_WATER_BYTES).toBe((COLLAB_SOCKET_TOTAL_BYTES / 8) * 7);
    expect(COLLAB_SOCKET_TOTAL_BYTES - COLLAB_SOCKET_TOTAL_LOW_WATER_BYTES).toBe(16 * MiB);
  });

  it('#1728: the pre-auth pool with its uncounted fragment copies stays within a sixth of the memory outside the runtime caps at maxFragments; at 1024 it would not', () => {
    const SOCKET_OBJECTS = 64 * 1024; // ws, Hocuspocus and timers per socket, as limits.ts budgets them
    const SIXTH_OUTSIDE_CAPS = 1344 * MiB / 6; // limits.ts: everything outside a runtime cap shares 1344 MiB of the task
    const envelope = (fragments: number) =>
      COLLAB_PREAUTH_TOTAL_BYTES + COLLAB_PREAUTH_SOCKETS * (SOCKET_OBJECTS + fragments * MEASURED_NODE22.fragment);
    expect(envelope(COLLAB_WS_SERVER_OPTIONS.maxFragments)).toBeLessThanOrEqual(SIXTH_OUTSIDE_CAPS); // about 222 MiB
    expect(envelope(1024)).toBeGreaterThan(SIXTH_OUTSIDE_CAPS); // anti-vacuity: about 408 MiB at 1024 fragments
    // one socket's copies (limits.ts: about 127 KB) and one account's 32 sockets (about 4.1 MB)
    expect(COLLAB_WS_SERVER_OPTIONS.maxFragments * MEASURED_NODE22.fragment).toBeLessThan(128 * 1e3);
    expect(COLLAB_CONNECTIONS_PER_USER * COLLAB_WS_SERVER_OPTIONS.maxFragments * MEASURED_NODE22.fragment).toBeLessThan(4.1 * 1e6);
  });

  it('tripwire: the installed ws and the production image\'s Node major are the ones the table was measured on (#834)', () => {
    const rerun =
      'Re-run socket-bytes.sizing.bench.cjs (the docker command in this file\'s header) on the new version, then update the ' +
      'table, MEASURED_NODE22/MEASURED_NODE24 (and the fragment row behind limits.ts\'s pre-auth envelope), COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES / COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES (limits.ts) ' +
      'if the margins no longer hold, and MEASURED_WS / MEASURED_IMAGE_NODE_MAJOR here.';
    const ws = (JSON.parse(readFileSync(require.resolve('ws/package.json'), 'utf8')) as { version: string }).version;
    if (ws !== MEASURED_WS) throw new Error(`ws is ${ws}, the sizing table was measured on ws ${MEASURED_WS}. ${rerun}`);
    const dockerfile = readFileSync(join(__dirname, '../../../../../Dockerfile'), 'utf8'); // docmost/Dockerfile, the image CI builds
    const from = /^FROM\s+node:(\d+)/m.exec(dockerfile);
    expect(from).not.toBeNull();
    const major = Number(from![1]);
    if (major !== MEASURED_IMAGE_NODE_MAJOR) {
      throw new Error(`docmost/Dockerfile builds on node:${major}, the sizing table was measured on Node ${MEASURED_IMAGE_NODE_MAJOR}. ${rerun}`);
    }
  });

  it('the bench is the one the table names (anti-vacuity: the script is there and measures on a real socket)', () => {
    const bench = readFileSync(join(__dirname, 'socket-bytes.sizing.bench.cjs'), 'utf8');
    expect(bench).toMatch(/net\.connect\(/);
    expect(bench).toMatch(/perMessageDeflate: false/);
    for (const kind of ['outbound_shared', 'outbound_distinct', 'pong_auto', 'pong_off', 'inbound_read', 'inbound_fragment']) expect(bench).toContain(kind);
  });
});
