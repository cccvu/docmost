/**
 * CCC collab integration — NOT upstream Docmost code (#790, ADR 0036).
 *
 * The socket and per-user bounds the collab path adds on top of Hocuspocus 4.7.1 (the keepalive and stall timing live in
 * socket-keepalive.ts, the per-frame guard rules and their constants in update-guard.ts). Each is wired at one seam:
 * the ws server (adapter/collab-ws.adapter.ts), the Hocuspocus options and the per-socket checks
 * (collaboration.gateway.ts, seam #3), the per-user auth rate and connection cap (authentication.extension.ts, seam
 * #213), and the ws error log (collaboration.module.ts, seam #227).
 */
import type { ServerOptions } from 'ws';
import { PAGE_MAX_YDOC_BYTES, PAGE_MAX_YDOC_BYTES_CEILING } from '../page-write/page-size';

/**
 * The largest inbound frame: the API page-size cap's ceiling (8 MiB), ~15x the largest real page (0.52 MB). A transport
 * bound only: the update guard refuses a Step2/Update payload over PAGE_MAX_YDOC_BYTES (`frame-too-large`, before it is
 * decoded, #827), so the #810 memory model (and outbound initial sync) keeps this 8 MiB.
 */
export const COLLAB_MAX_PAYLOAD_BYTES = PAGE_MAX_YDOC_BYTES_CEILING;

/**
 * ws server options (Hocuspocus never configures ws). `maxPayload` bounds one inbound message (close 1009 past it);
 * `maxFragments` and `maxBufferedChunks` replace ws's defaults (16,384 and 262,144 since ws 8.21.1: about 60 MB of
 * heap per socket at 234 B a read). @types/ws 8.18.1 does not declare the last two; ws 8.23.4 reads both
 * (`websocket-server.js`).
 */
export const COLLAB_WS_SERVER_OPTIONS: ServerOptions & { maxFragments: number; maxBufferedChunks: number } = {
  maxPayload: COLLAB_MAX_PAYLOAD_BYTES,
  // Chromium splits a message into frames of about 64 KiB, so a maxPayload message can arrive in maxPayload / 64 KiB + 1
  // frames; the cap is at least twice maxPayload / 64 KiB (collab-ws-fragments.spec.ts, #1728)
  maxFragments: 256,
  maxBufferedChunks: 65_536, // one maxPayload message in 128-byte TCP reads
  // #810: ws's own pong answers every ping, and a client that pings without reading queues a pong per 6-byte ping
  // (about 160 B of heap each on ws 8.23.4, invisible to every bound). The bounds answer pings themselves, one pong in
  // flight (socket-pong.ts). ws 8.23's own cap (`maxPendingAutoPongs`, 60) would terminate a slow honest client instead.
  autoPong: false,
  // #810: ws's default, pinned: deflate would queue frames in ws's sender (`_bufferedBytes`) behind an async zlib stage
  // with per-socket zlib memory, which the byte accounting (socket-bytes.ts) does not model.
  perMessageDeflate: false,
};

/**
 * Bytes ONE socket may send before it is authenticated (preauth-slots.ts, counted on its TCP socket, so a partial frame
 * ws is still assembling counts too): the largest frame the server accepts at all (`maxPayload`) plus
 * COLLAB_PREAUTH_HEADROOM_BYTES. Before it is authenticated an honest provider sends its Auth frame, its SyncStep1 and
 * its awareness state, and what it holds that the socket has not sent: keystrokes made while the token verifies, edits
 * queued while it was offline, and a page's cached copy that its local store (y-indexeddb) loaded after the socket
 * opened. A SyncStep1 is the page's whole state vector, about 7 bytes for every client id that ever wrote to the page,
 * which is never pruned, so on a page written to by many sessions (every API write and every editing session adds one)
 * it can be hundreds of KiB. These are wire bytes (frame headers, the Auth frame's token, that SyncStep1), so a cap of
 * exactly one maximal frame would cut a provider whose cached copy is near `maxPayload` before it authenticated, and it
 * would resend the same bytes on every reconnect (#810 N5). The bound on the total is the next constant.
 */
export const COLLAB_PREAUTH_HEADROOM_BYTES = 1024 * 1024;
export const COLLAB_PREAUTH_SOCKET_BYTES = COLLAB_MAX_PAYLOAD_BYTES + COLLAB_PREAUTH_HEADROOM_BYTES;
/**
 * Bytes ALL unauthenticated sockets together may hold (preauth-slots.ts), each TCP read charged
 * COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES on top of its bytes (#810: the heap ws holds per read of a frame it is still
 * assembling, which a partial frame sent in tiny reads would otherwise hold uncounted). Past it, the socket charged the
 * most is terminated, until the total is back under: an honest unauthenticated socket holds a few KiB to a few hundred,
 * so a client that fills the budget loses its own largest sockets first. The per-read charge is not in the per-socket
 * cap, which stays bytes only, so an honest Auth is never cut by its own count however its reads are split.
 */
export const COLLAB_PREAUTH_TOTAL_BYTES = 128 * 1024 * 1024;
/**
 * Unauthenticated collab sockets per process (preauth-slots.ts): past it the upgrade is refused 503. Together they hold
 * at most COLLAB_PREAUTH_TOTAL_BYTES of received bytes and per-read heap (their pre-auth queues and partial frames are
 * made of those bytes, and ws holds about 234 B of heap per read of a partial frame, charged 288; #810), their
 * objects (ws, Hocuspocus, timers: budgeted at 64 KiB each) and, charged nowhere, ws's copies of a partial message's
 * non-final fragments (up to `maxFragments`, about 496 B resident each past the payload on ws 8.23.4, about 225 B of
 * it heap and the rest the copy's native backing store: about 127 KB a socket; socket-bytes.sizing.spec.ts, #1728).
 * So at most 128 MiB + 512 x (64 KiB + 127 KB) = about 222 MiB, part native (the bytes, the fragment copies' backing
 * stores) and part V8 heap (the reads, the objects, the fragment copies). The task is 5120 MiB and its per-runtime caps
 * sum to 3776 MiB (docmost heap 1024, its converter's data cap 1536 + a 192 MiB idle spare, platform 512, SpiceDB 512;
 * ecs.tf, check-infra-config §27), so everything outside a cap (Buffers, ws, stacks, code) shares the remaining
 * 1344 MiB: all native, this bound takes about a sixth of it; all heap, about a fifth of docmost's 1 GiB.
 *
 * Holding the pool: at the WAF's 2000 requests per 5 minutes per address (its rate rules cover both the proxied and the
 * direct path), one address can burst the whole pool about four times a window (silent sockets hold
 * COLLAB_PREAUTH_AUTH_FRAME_MS each: roughly 20 s of refused collab opens per 5 minutes), but holds only about
 * 2000 / 300 s x 5 s = 34 silent sockets continuously, so a sustained hold takes about sixteen addresses. A refused
 * authentication frees its slot at most COLLAB_PREAUTH_CLOSE_GRACE_MS after the server starts closing the socket, not
 * after the frame (`closing` in preauth-slots.ts, called from bounded-socket.ts); only an authentication still
 * running holds one until COLLAB_PREAUTH_DEADLINE_MS. Rationale: ADR 0050.
 */
export const COLLAB_PREAUTH_SOCKETS = 512;
/**
 * Unauthenticated collab sockets ONE client address may hold (preauth-slots.ts, #810): past it that address's upgrade is
 * refused 429 with `Retry-After`, while other addresses still get the rest of the pool. The address is the platform's
 * trusted-proxy walk (client-address.ts), active once the platform has served its trust list (client-trust.ts); until
 * then there is no share.
 *
 * 128 = COLLAB_PREAUTH_SOCKETS / 4, so emptying the pool takes at least four addresses (a spec pins 512 / S >= 4). The
 * honest need is the collab sockets one NAT has in pre-auth at once, which is about one in steady state (a socket is
 * pre-auth for one token verify and its reads) and peaks in a deploy's reconnect wave: #312's 3x rule bounds a campus or
 * VPN egress at 85 (busiest measured peak 11), and 300 tabs behind one NAT are all admitted within about 3 s (128 at
 * once, the rest on the provider's 1 s-and-up retries). Re-size from `288-front-door.sh limit-conn-report`: the smallest
 * of 64 or 128 that is at least twice the legitimate per-address peak, never above 128 (past that one address could hold
 * a quarter of the pool and the share stops protecting it). The share defends against one source; many addresses
 * remain a residual (ADR 0036).
 */
export const COLLAB_PREAUTH_SOCKETS_PER_ADDRESS = 128;
/**
 * A socket that has not sent a complete Auth frame this long after it opened is terminated (preauth-slots.ts,
 * `preauth_first_auth`). An honest provider sends its Auth at once: HocuspocusProvider.onOpen awaits `sendToken()` on a
 * token page-editor.tsx already holds as a string, and a token refetch finishes before the socket is reopened, so the
 * frame arrives about one round trip after the upgrade. Five seconds covers two TCP retransmits (1 s, then 2 s) and a
 * main thread busy through a deploy's reconnect wave; a tab frozen past it is cut and reconnects once it thaws (#810 N1).
 */
export const COLLAB_PREAUTH_AUTH_FRAME_MS = 5_000;
/**
 * A socket not authenticated this long after it opened is terminated (preauth-slots.ts, `preauth_deadline`): absolute
 * from the upgrade, never extended by an Auth frame. It bounds the authentication itself (the token verify, the reads,
 * a RedisSync relay to the node that owns the document). 4.7.1's own deadline is 60–120 s.
 */
export const COLLAB_PREAUTH_DEADLINE_MS = 10_000;
/**
 * After the server closes an unauthenticated socket (a refused authentication, or any other close Hocuspocus or a bound
 * starts, such as a malformed Auth frame), one that has not finished closing by then is terminated.
 */
export const COLLAB_PREAUTH_CLOSE_GRACE_MS = 2_000;

/** Hocuspocus 4.7.1 options; the rest stay at upstream defaults (1000 queued messages, 60 s `timeout`). */
export const COLLAB_HOCUSPOCUS_OPTIONS = {
  maxPendingDocuments: 1, // Docmost opens one document per socket (page-editor.tsx); the default is 100
  maxUnauthenticatedQueueSize: COLLAB_PREAUTH_SOCKET_BYTES, // never more than the socket may send before it is authenticated
} as const;

/**
 * Distinct document names one socket may ever address (frame-admission.ts), checked before RedisSync keys a name in Redis
 * and before Hocuspocus's own `maxPendingDocuments`. Docmost opens one document per socket (page-editor.tsx makes a
 * websocket per page editor); this is that limit's value, so an honest socket never meets either. One, not more: once a
 * socket has authenticated, Hocuspocus 4.7.1 applies no deadline to a second document it never authenticates, so its
 * pre-auth queue (and the socket) would stay for good.
 */
export const COLLAB_DOCUMENTS_PER_SOCKET = COLLAB_HOCUSPOCUS_OPTIONS.maxPendingDocuments;

/**
 * Auth frames one socket may ever send (frame-admission.ts). The provider sends one per document when the socket opens
 * (HocuspocusProvider.onOpen); a token refetch reopens the socket (collab-reconnect.ts), so it never re-authenticates on
 * the same socket. Two per document of COLLAB_DOCUMENTS_PER_SOCKET is headroom. Each Auth that Hocuspocus 4.7.1 refuses
 * clears that document's state, so without this a socket could re-run `onAuthenticate` (and its token verify) forever.
 */
export const COLLAB_AUTH_FRAMES_PER_SOCKET = 2 * COLLAB_DOCUMENTS_PER_SOCKET;

/**
 * Outbound: terminate rather than send a frame that would take ws's `bufferedAmount`, plus
 * COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES for each frame still queued (this one included, #810), past this many maxPayloads
 * plus the largest frame sent so far (this one included). One maxPayload above the largest frame: an honest slow client holds
 * at most the largest frame it was sent (a SyncStep2) plus what is relayed while it drains it, and the largest relayed
 * frame is one peer frame (at most maxPayload). Past that it is behind by more than the biggest thing it could be owed.
 * A socket therefore never holds more than 8 MiB plus its largest frame (16 MiB for any frame up to maxPayload).
 */
export const COLLAB_OUTBOUND_BUFFER_FACTOR = 1;

/**
 * Heap a frame queued in ws's send buffer costs on top of the bytes `bufferedAmount` counts (#810): ws's two Writable
 * entries, the header and the payload view. Measured with ws 8.23.4 on a loopback socket the client never reads, on
 * node:22-trixie-slim (the production base image, Node 22.24.0): 397 B of heap + 8 B of ArrayBuffer for a distinct
 * payload, 310 + 8 B for one shared with other sockets (a broadcast); Node 24.24: 421 and 326 (socket-bytes.sizing.spec.ts).
 * 512 covers both with a quarter to spare. Without it a 50-byte frame counts as 52, so a socket fed tiny frames could
 * queue 8 MiB / 52 = 161k of them, about 62 MB of heap, and one account's 31 paused readers past the 1 GiB heap.
 */
export const COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES = 512;
/**
 * Heap a TCP read costs on top of its bytes while ws holds it as part of a frame it is still assembling (#810): the
 * Buffer object and ws's chunk list entry. Measured the same way (128-byte reads): 233-234 B on node:22-trixie-slim
 * (ws 8.21.0 and 8.23.1 on Node 22.23.5: 233 B), 243 B on Node 24.24; 288 covers it with 23% to spare (19% on Node 24);
 * 256 would leave the image's 234 B under a 10% margin (#996). Without it, 65,536 reads of 128 B
 * (`maxBufferedChunks`) hold about 15 MB of heap counted as 8 MiB.
 * Both byte budgets charge it: COLLAB_SOCKET_TOTAL_BYTES once a socket is authenticated (socket-bytes.ts), and
 * COLLAB_PREAUTH_TOTAL_BYTES before (preauth-slots.ts), so an unauthenticated socket sending a partial frame in 1-byte
 * reads is charged 289 B a read, not 1.
 */
export const COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES = 288;
/**
 * Bytes ALL collab sockets together may hold once counted (socket-bytes.ts, #810): every socket's queued outbound
 * frames (`bufferedAmount` plus COLLAB_OUTBOUND_FRAME_OVERHEAD_BYTES a frame, a payload shared by several sockets
 * counted once) and, once it is authenticated, its inbound partial frame (the bytes since its last message plus
 * COLLAB_INBOUND_CHUNK_OVERHEAD_BYTES a read); ws's copies of a partial message's non-final fragments are not counted
 * (up to `maxFragments` a socket, at most about 127 KB, so 4.1 MB for one account's 32 sockets; #1728). Past it every
 * socket is re-sampled and, if the total is still over, the sockets holding the most (their fair share of a shared
 * payload) are terminated until it is back to COLLAB_SOCKET_TOTAL_LOW_WATER_BYTES (`socket_total_bytes`), so the
 * clients filling it lose their own largest sockets.
 * The per-socket bounds alone let one account's 32 sockets hold 32 x (16 MiB out + an 8 MiB inbound frame) and their
 * per-frame heap, past docmost's 1 GiB heap; this caps every account together. What it counts is partly native (the
 * payloads and reads) and partly V8 heap (the per-frame and per-read overheads): all heap, it is an eighth of the 1 GiB
 * heap; all native, it and COLLAB_PREAUTH_TOTAL_BYTES are under a fifth of the 1344 MiB the task leaves outside its
 * caps. An honest socket holds what one reader of its page is owed (a SyncStep2 of at most a few MiB, its share of a
 * broadcast), so it is cut only when it holds more than the sockets of the clients filling the budget.
 */
export const COLLAB_SOCKET_TOTAL_BYTES = 128 * 1024 * 1024;
/**
 * Where a cut stops: 7/8 of the budget, so each pass (which re-samples every socket, O(sockets)) buys at least 16 MiB of
 * growth before the next one, and a holder parked just under the line cannot force one on every send.
 */
export const COLLAB_SOCKET_TOTAL_LOW_WATER_BYTES = 112 * 1024 * 1024;

/**
 * Bytes ALL of the process's exact-shadow replay logs may retain together (exact-replica-registry.ts, #840), by the
 * capacity of their buffers. Each log is capped at EXACT_REPLICA_CAPS (8 MiB), and a log normally spans one store
 * debounce, but every resident page a writer touched keeps one, so without a total they could exhaust the task's
 * native memory (#679). Before a log grows past it, the largest logs stop being trusted and their bytes go
 * (`LOG_OVER_TOTAL`); each such page re-verifies at its next frame (a reload equal to live re-arms it, otherwise it
 * heals). Native memory: with COLLAB_SOCKET_TOTAL_BYTES and COLLAB_PREAUTH_TOTAL_BYTES, under three tenths of the
 * 1344 MiB the task leaves outside its caps.
 */
export const COLLAB_REPLICA_LOG_TOTAL_BYTES = 128 * 1024 * 1024;

/**
 * #842 owner claims (relay-claims.ts): the bytes of a writer's own structs from a frame refused `unproven-owner`, kept so
 * a peer's relay of them can be compared clock for clock. One claim per (user, document), the latest replacing the
 * earlier; budgeted BEFORE it is stored, and when either bound is full it is not recorded (logged `claim: 'full'`, the
 * frame is still answered `unresolved`): no other user's claim is ever evicted, so no user can push out another's (the
 * owner's own earlier claim is replaced either way). Per user: one largest frame (PAGE_MAX_YDOC_BYTES_CEILING). Per
 * process: 64 MiB of native memory (#679), on top of the three totals above. A claim lives CLAIM_TTL_MS: longer than the
 * editor's bounded `unresolved` retries (about 15.5 s).
 *
 * Heap and time: a DECODED claim costs many times its bytes (each struct an object), so a frame decodes at most
 * CLAIM_DECODE_BYTES_PER_FRAME of claims, holds one decoded claim at a time, and decodes none for a relay its own
 * structs or the claim's range already rule out. That budget is the frame cap (PAGE_MAX_YDOC_BYTES, #854): every claim
 * comes from a frame the guard admitted under that cap, so one claim always fits, and comparing costs at most one
 * frame-cap decode, what the pre-pass already spends on the frame itself, whatever the number of claims on the page.
 * The decode is synchronous and outside the frame deadline, so it counts in the single-stall budget (doc-bounds.spec.ts).
 */
export const CLAIM_BYTES_PER_USER = PAGE_MAX_YDOC_BYTES_CEILING;
export const CLAIM_BYTES_TOTAL = 64 * 1024 * 1024;
export const CLAIM_TTL_MS = 30_000;
export const CLAIM_DECODE_BYTES_PER_FRAME = PAGE_MAX_YDOC_BYTES;

/**
 * Authenticated collab connections (one per document per socket) one user may hold in this process
 * (user-connections.ts). Docmost opens one per page editor; an editor in a hidden tab idle for five minutes
 * disconnects (page-editor.tsx), so a user's live count is the pages they had open in the last minutes, across their
 * devices. 32 is several times that. It bounds the native memory one account can hold: 32 sockets, each at most
 * COLLAB_OUTBOUND_BUFFER_FACTOR x 8 MiB plus its largest frame, and a stalled one is cut off (socket-keepalive.ts);
 * COLLAB_SOCKET_TOTAL_BYTES bounds every account together (#810).
 */
export const COLLAB_CONNECTIONS_PER_USER = 32;

/**
 * Awareness and QueryAwareness frames per socket (frame-admission.ts; the update guard refuses every QueryAwareness
 * `message-type`, #827, so only awareness frames reach a document): a burst of COLLAB_AWARENESS_BURST, then
 * COLLAB_AWARENESS_REFILL_PER_SECOND. Hocuspocus relays each awareness frame to every peer. Past it the frame is DROPPED,
 * never refused: awareness is a lossy last-state channel (every frame carries each client's whole state at a higher
 * clock, so a later frame supersedes a dropped one), and an honest provider can exceed any fixed rate: it sends one
 * frame per selection change (Docmost sets no `flushDelay`), and a mouse-drag selection changes it once per pointer
 * event, at the display's refresh rate (120 Hz and up). A refusal would end that editor's session for a cursor. A
 * dropped final frame leaves peers a stale cursor until the next change or y-protocols' 15 s renewal.
 *
 * #810: the bucket holds BYTES. A frame costs its length, at least COLLAB_AWARENESS_MIN_CHARGE_BYTES, so the bucket is
 * COLLAB_AWARENESS_BURST frames of that size (100 KiB) and refills COLLAB_AWARENESS_REFILL_PER_SECOND of them a second
 * (20 KiB/s). An honest frame is one state of about 300 B (a name, a colour, a cursor) or a removal list of about 10 B
 * per id, so it is charged the minimum and the frame counts above hold exactly. Charged per frame, one socket could relay
 * 64 own ids at AWARENESS_STATE_MAX_BYTES each, about 512 KiB a frame, 40 times a second, to every peer (about 20 MiB/s
 * each). A frame larger than the whole bucket is never admitted: the guard caps a state at 8 KiB, and the 4.7.1 server
 * never sends QueryAwareness, so no honest client answers one with every state it knows.
 *
 * `flushDelay` stays at Hocuspocus's 0 (#810): it already coalesces a document's broadcasts within one event-loop turn,
 * and a positive value only adds latency unless several changes land per window (Hocuspocus 4.7.1's own guidance,
 * `FlushOptions.flushDelay`). The per-sender byte bucket bounds what each peer is owed.
 */
export const COLLAB_AWARENESS_BURST = 200;
export const COLLAB_AWARENESS_REFILL_PER_SECOND = 40;
export const COLLAB_AWARENESS_MIN_CHARGE_BYTES = 512;
export const COLLAB_AWARENESS_BURST_BYTES = COLLAB_AWARENESS_BURST * COLLAB_AWARENESS_MIN_CHARGE_BYTES;
export const COLLAB_AWARENESS_REFILL_BYTES_PER_SECOND = COLLAB_AWARENESS_REFILL_PER_SECOND * COLLAB_AWARENESS_MIN_CHARGE_BYTES;

/** onAuthenticate runs per user id: burst 64 (a tab opens one document per socket), then one per second. */
export const COLLAB_AUTH_BURST = 64;
export const COLLAB_AUTH_REFILL_PER_SECOND = 1;

/**
 * Violation log lines (`COLLAB_SOCKET_LIMIT`) per limit per minute (socket-limit-log.ts, #810); the rest are counted and
 * written as one `log_suppressed` line per limit when the window ends. Per limit, so a stranger's junk on one limit
 * (frame_address, preauth_sockets) never crowds out another's lines (auth_rate, user_sync_budget). About 25 limits, so
 * at most about 250 lines a minute plus the summaries.
 */
export const COLLAB_SOCKET_LIMIT_LOGS_PER_MINUTE = 10;
